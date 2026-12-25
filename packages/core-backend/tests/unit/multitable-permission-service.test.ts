import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/rbac/service', () => ({
  isAdmin: vi.fn(),
  listUserPermissions: vi.fn(),
}))

import { deriveCapabilities, type MultitableCapabilities, type ResolvedRequestAccess } from '../../src/multitable/access'
import { deriveElearningProjectionSheetId } from '../../src/multitable/elearning-projection-constants'
import { MULTITABLE_MANAGE_SCHEMA_PERMISSION } from '../../src/multitable/manage-schema-permission'
import {
  resolveDatabaseRecoverySheetAuthority,
  resolveRecoverySheetAuthority,
} from '../../src/multitable/recovery-authorization-stability'
import { MULTITABLE_SUBMIT_APPROVAL_PERMISSION } from '../../src/multitable/submit-approval-permission'
import { isAdmin, listUserPermissions } from '../../src/rbac/service'
import {
  applyContextSheetReadGrant,
  applyContextSheetRecordWriteGrant,
  applyContextSheetSchemaWriteGrant,
  applySheetPermissionScope,
  buildRowActionOverrides,
  canConfigureSharedViewForAccess,
  canReadWithSheetGrant,
  deriveCapabilityOrigin,
  deriveDefaultRowActions,
  deriveRecordRowActions,
  deriveRowActions,
  deriveSheetAccessLevel,
  ensureRecordWriteAllowed,
  filterReadableSheetRowsForAccess,
  hasRecordPermissionAssignments,
  isSheetPermissionSubjectType,
  listSheetPermissionCandidates,
  loadFieldPermissionScopeMap,
  loadRecordCreatorMap,
  loadRecordPermissionScopeMap,
  loadSheetMemberUserIdSet,
  loadSheetPermissionScopeMap,
  loadViewPermissionScopeMap,
  requiresOwnWriteRowPolicy,
  resolveReadableSheetIds,
  resolveSheetCapabilities,
  resolveSheetCapabilitiesForAccess,
  SHEET_ADMIN_PERMISSION_CODES,
  SHEET_OWN_WRITE_PERMISSION_CODES,
  SHEET_READ_PERMISSION_CODES,
  SHEET_WRITE_PERMISSION_CODES,
  summarizeSheetPermissionCodes,
  type QueryFn,
  type SheetPermissionScope,
} from '../../src/multitable/permission-service'

const adminScope: SheetPermissionScope = {
  hasAssignments: true,
  canRead: true,
  canWrite: true,
  canWriteOwn: true,
  canAdmin: true,
}

const viewerScope: SheetPermissionScope = {
  hasAssignments: true,
  canRead: true,
  canWrite: false,
  canWriteOwn: false,
  canAdmin: false,
}

const writeOwnScope: SheetPermissionScope = {
  hasAssignments: true,
  canRead: true,
  canWrite: false,
  canWriteOwn: true,
  canAdmin: false,
}

const editorScope: SheetPermissionScope = {
  hasAssignments: true,
  canRead: true,
  canWrite: true,
  canWriteOwn: false,
  canAdmin: false,
}

function makeQuery(handlers: Array<(sql: string, params?: unknown[]) => any>): {
  query: QueryFn
  calls: Array<{ sql: string; params?: unknown[] }>
} {
  const calls: Array<{ sql: string; params?: unknown[] }> = []
  let cursor = 0
  const query: QueryFn = async (sql, params) => {
    calls.push({ sql, params })
    const handler = handlers[cursor++] ?? (() => ({ rows: [] }))
    return handler(sql, params)
  }
  return { query, calls }
}

describe('permission-service: predicates', () => {
  it('typeguards sheet permission subject types', () => {
    expect(isSheetPermissionSubjectType('user')).toBe(true)
    expect(isSheetPermissionSubjectType('role')).toBe(true)
    expect(isSheetPermissionSubjectType('member-group')).toBe(true)
    expect(isSheetPermissionSubjectType('guest')).toBe(false)
    expect(isSheetPermissionSubjectType(42)).toBe(false)
  })

  it('derives sheet access level from the strongest code present', () => {
    expect(deriveSheetAccessLevel(['multitable:admin'])).toBe('admin')
    expect(deriveSheetAccessLevel(['multitable:write'])).toBe('write')
    expect(deriveSheetAccessLevel(['multitable:write-own', 'multitable:read'])).toBe('write-own')
    expect(deriveSheetAccessLevel(['multitable:read'])).toBe('read')
    expect(deriveSheetAccessLevel([])).toBeNull()
    expect(deriveSheetAccessLevel(['unknown'])).toBeNull()
  })

  it('summarises sheet permission codes as a scope', () => {
    expect(summarizeSheetPermissionCodes([])).toEqual({
      hasAssignments: false,
      canRead: false,
      canWrite: false,
      canWriteOwn: false,
      canAdmin: false,
    })
    expect(summarizeSheetPermissionCodes(['multitable:write-own'])).toEqual({
      hasAssignments: true,
      canRead: true,
      canWrite: false,
      canWriteOwn: true,
      canAdmin: false,
    })
    expect(summarizeSheetPermissionCodes(['multitable:admin'])).toEqual({
      hasAssignments: true,
      canRead: true,
      canWrite: true,
      canWriteOwn: false,
      canAdmin: true,
    })
  })
})

describe('permission-service: capability composition', () => {
  const base = deriveCapabilities(['multitable:write'], false)

  it('returns admin capabilities unchanged when admin role is set', () => {
    expect(applySheetPermissionScope(base, undefined, true)).toEqual(base)
    expect(applySheetPermissionScope(base, viewerScope, true)).toEqual(base)
  })

  it('applies sheet grant scope to a non-admin with read assignment', () => {
    const capped = applySheetPermissionScope(base, viewerScope, false)
    expect(capped.canRead).toBe(true)
    expect(capped.canCreateRecord).toBe(false)
    expect(capped.canEditRecord).toBe(false)
    expect(capped.canDeleteRecord).toBe(false)
    expect(capped.canManageFields).toBe(false)
    expect(capped.canManageSheetAccess).toBe(false)
    expect(capped.canExport).toBe(true)
  })

  it('grants record write via scope even when base capability is missing', () => {
    const readerBase = deriveCapabilities(['multitable:read'], false)
    const expanded = applyContextSheetRecordWriteGrant(readerBase, editorScope, false)
    expect(expanded.canCreateRecord).toBe(true)
    expect(expanded.canEditRecord).toBe(true)
    expect(expanded.canManageFields).toBe(false)
  })

  it('grants schema write and sheet-access via admin scope', () => {
    const readerBase = deriveCapabilities(['multitable:read'], false)
    const expanded = applyContextSheetSchemaWriteGrant(readerBase, adminScope, false)
    expect(expanded.canManageFields).toBe(true)
    expect(expanded.canManageViews).toBe(true)
    expect(expanded.canManageSheetAccess).toBe(true)
  })

  it('grants canSendNotification via a sheet-scoped FULL-write grant (no global multitable:write needed)', () => {
    // The button route resolves caps via resolveSheetCapabilities → applyContextSheetSchemaWriteGrant.
    // A user with only global read but a sheet FULL-write grant must keep send_notification (option a).
    const readerBase = deriveCapabilities(['multitable:read'], false)
    expect(applyContextSheetSchemaWriteGrant(readerBase, editorScope, false).canSendNotification).toBe(true)
    expect(applySheetPermissionScope(base, editorScope, false).canSendNotification).toBe(true)
  })

  it('does NOT grant canSendNotification to a sheet-scoped WRITE-OWN user (notify is full-write only)', () => {
    const readerBase = deriveCapabilities(['multitable:read'], false)
    // write-own through BOTH the context-grant path and the scope path → no notify.
    expect(applyContextSheetSchemaWriteGrant(readerBase, writeOwnScope, false).canSendNotification).toBe(false)
    expect(applySheetPermissionScope(base, writeOwnScope, false).canSendNotification).toBe(false)
    // ...but the write-own user CAN still edit records — the capability we deliberately do NOT conflate with notify.
    expect(applyContextSheetRecordWriteGrant(readerBase, writeOwnScope, false).canEditRecord).toBe(true)
  })

  it('applyContextSheetReadGrant forces canRead only when scope grants read but base does not', () => {
    const noneBase = deriveCapabilities([], false)
    const expanded = applyContextSheetReadGrant(noneBase, viewerScope, false)
    expect(expanded.canRead).toBe(true)
  })

  it('canReadWithSheetGrant respects admin, base, and sheet scope', () => {
    expect(canReadWithSheetGrant(base, undefined, true)).toBe(true)
    expect(canReadWithSheetGrant(base, viewerScope, false)).toBe(true)
    const noneBase = deriveCapabilities([], false)
    expect(canReadWithSheetGrant(noneBase, undefined, false)).toBe(false)
    expect(canReadWithSheetGrant(noneBase, viewerScope, false)).toBe(true)
  })

  it('derives capability origin labels', () => {
    const readerBase = deriveCapabilities(['multitable:read'], false)
    const expanded = applyContextSheetSchemaWriteGrant(readerBase, adminScope, false)
    expect(deriveCapabilityOrigin(base, base, undefined, true)).toEqual({
      source: 'admin',
      hasSheetAssignments: false,
    })
    expect(deriveCapabilityOrigin(base, base, undefined, false)).toEqual({
      source: 'global-rbac',
      hasSheetAssignments: false,
    })
    expect(deriveCapabilityOrigin(readerBase, expanded, adminScope, false)).toEqual({
      source: 'sheet-grant',
      hasSheetAssignments: true,
    })
    expect(deriveCapabilityOrigin(base, applySheetPermissionScope(base, viewerScope, false), viewerScope, false))
      .toEqual({ source: 'sheet-scope', hasSheetAssignments: true })
  })
})

describe('permission-service: row-actions and write-allowed', () => {
  const access = { userId: 'user_1', permissions: ['multitable:write'], isAdminRole: false }
  const adminAccess = { userId: 'user_1', permissions: [], isAdminRole: true }
  const editorCaps = deriveCapabilities(['multitable:write'], false)

  it('derives row actions from capabilities directly', () => {
    expect(deriveRowActions(editorCaps)).toEqual({
      canEdit: true,
      canDelete: true,
      canComment: false,
    })
  })

  it('requiresOwnWriteRowPolicy only when write-own without full write on non-admin', () => {
    expect(requiresOwnWriteRowPolicy(writeOwnScope, false)).toBe(true)
    expect(requiresOwnWriteRowPolicy(writeOwnScope, true)).toBe(false)
    expect(requiresOwnWriteRowPolicy(editorScope, false)).toBe(false)
    expect(requiresOwnWriteRowPolicy(undefined, false)).toBe(false)
  })

  it('deriveDefaultRowActions zeroes out edit/delete under write-own policy', () => {
    expect(deriveDefaultRowActions(editorCaps, writeOwnScope, false)).toEqual({
      canEdit: false,
      canDelete: false,
      canComment: false,
    })
    expect(deriveDefaultRowActions(editorCaps, editorScope, false)).toEqual({
      canEdit: true,
      canDelete: true,
      canComment: false,
    })
  })

  it('deriveRecordRowActions allows edit only when creator matches the access user', () => {
    const own = deriveRecordRowActions(editorCaps, writeOwnScope, access, 'user_1')
    const foreign = deriveRecordRowActions(editorCaps, writeOwnScope, access, 'user_2')
    expect(own).toEqual({ canEdit: true, canDelete: true, canComment: false })
    expect(foreign).toEqual({ canEdit: false, canDelete: false, canComment: false })
  })

  it('buildRowActionOverrides returns only deltas for write-own rows', () => {
    const creatorMap = new Map<string, string | null>([
      ['rec_own', 'user_1'],
      ['rec_other', 'user_2'],
    ])
    const overrides = buildRowActionOverrides(
      [{ id: 'rec_own' }, { id: 'rec_other' }],
      creatorMap,
      editorCaps,
      writeOwnScope,
      access,
    )
    expect(overrides).toEqual({
      rec_own: { canEdit: true, canDelete: true, canComment: false },
    })
  })

  it('buildRowActionOverrides is undefined when own-write not required', () => {
    const creatorMap = new Map<string, string | null>([['rec_1', 'user_1']])
    expect(
      buildRowActionOverrides([{ id: 'rec_1' }], creatorMap, editorCaps, editorScope, access),
    ).toBeUndefined()
    expect(
      buildRowActionOverrides([{ id: 'rec_1' }], creatorMap, editorCaps, writeOwnScope, adminAccess),
    ).toBeUndefined()
  })

  it('ensureRecordWriteAllowed falls back to record-scope map when default row actions deny', () => {
    const readerCaps = deriveCapabilities(['multitable:read'], false)
    const readerAccess = { userId: 'user_2', permissions: ['multitable:read'], isAdminRole: false }
    const recordScopeMap = new Map([
      ['rec_owned', { recordId: 'rec_owned', accessLevel: 'admin' as const }],
    ])
    expect(
      ensureRecordWriteAllowed(
        readerCaps,
        undefined,
        readerAccess,
        'someone_else',
        'edit',
        recordScopeMap,
        'rec_owned',
      ),
    ).toBe(false)

    const writerAccess = { userId: 'user_2', permissions: ['multitable:write'], isAdminRole: false }
    const writerCaps = deriveCapabilities(['multitable:write'], false)
    expect(
      ensureRecordWriteAllowed(
        writerCaps,
        writeOwnScope,
        writerAccess,
        'someone_else',
        'edit',
        recordScopeMap,
        'rec_owned',
      ),
    ).toBe(true)
  })

  it('ensureRecordWriteAllowed honors default row actions without a scope map', () => {
    expect(
      ensureRecordWriteAllowed(editorCaps, editorScope, access, 'user_1', 'edit'),
    ).toBe(true)
    expect(
      ensureRecordWriteAllowed(editorCaps, writeOwnScope, access, 'user_2', 'edit'),
    ).toBe(false)
    expect(
      ensureRecordWriteAllowed(editorCaps, writeOwnScope, access, 'user_2', 'edit', new Map(), 'rec_other'),
    ).toBe(false)
    expect(
      ensureRecordWriteAllowed(
        editorCaps,
        writeOwnScope,
        access,
        'user_2',
        'edit',
        new Map([['some_other_record', { recordId: 'some_other_record', accessLevel: 'admin' as const }]]),
        'rec_other',
      ),
    ).toBe(false)
  })
})

describe('permission-service: DB loaders', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('loadSheetPermissionScopeMap prefers direct user codes, then member-group, then role', async () => {
    const { query, calls } = makeQuery([
      () => ({
        rows: [
          { sheet_id: 'sheet_1', perm_code: 'multitable:write-own', subject_type: 'role' },
          { sheet_id: 'sheet_1', perm_code: 'multitable:read', subject_type: 'member-group' },
          { sheet_id: 'sheet_2', perm_code: 'multitable:read', subject_type: 'role' },
        ],
      }),
    ])

    const scopes = await loadSheetPermissionScopeMap(query, ['sheet_1', 'sheet_2'], 'user_1')
    expect(scopes.get('sheet_1')).toEqual(summarizeSheetPermissionCodes(['multitable:read']))
    expect(scopes.get('sheet_2')).toEqual(summarizeSheetPermissionCodes(['multitable:read']))
    expect(calls).toHaveLength(1)
  })

  it('loadSheetPermissionScopeMap returns empty when tables are missing', async () => {
    const { query } = makeQuery([
      () => {
        const err = new Error('relation "spreadsheet_permissions" does not exist')
        ;(err as any).code = '42P01'
        throw err
      },
    ])
    await expect(loadSheetPermissionScopeMap(query, ['sheet_1'], 'user_1')).resolves.toEqual(
      new Map(),
    )
  })

  it('loadViewPermissionScopeMap surfaces per-view access granularity', async () => {
    const { query } = makeQuery([
      () => ({
        rows: [
          { view_id: 'view_1', permissions: ['read', 'write'] },
          { view_id: 'view_2', permissions: ['admin'] },
          { view_id: 'view_3', permissions: [] },
        ],
      }),
    ])
    const scopes = await loadViewPermissionScopeMap(query, ['view_1', 'view_2', 'view_3'], 'user_1')
    expect(scopes.get('view_1')).toEqual({
      hasAssignments: true,
      canRead: true,
      canWrite: true,
      canAdmin: false,
    })
    expect(scopes.get('view_2')).toEqual({
      hasAssignments: true,
      canRead: true,
      canWrite: true,
      canAdmin: true,
    })
    expect(scopes.get('view_3')).toEqual({
      hasAssignments: true,
      canRead: false,
      canWrite: false,
      canAdmin: false,
    })
  })

  // Owner decision 2026-12-24 — the server half of canConfigureSharedView (permission-derivation.ts).
  it('canConfigureSharedViewForAccess: refuses below the sheet gate and admits the two administrators without a statement', async () => {
    const { query, calls } = makeQuery([])
    const member = { userId: 'user_1', isAdminRole: false }
    expect(await canConfigureSharedViewForAccess(query, 'view_1', member, { canManageViews: false, canManageSheetAccess: true })).toBe(false)
    expect(await canConfigureSharedViewForAccess(query, 'view_1', { userId: 'user_1', isAdminRole: true }, { canManageViews: true, canManageSheetAccess: false })).toBe(true)
    expect(await canConfigureSharedViewForAccess(query, 'view_1', member, { canManageViews: true, canManageSheetAccess: true })).toBe(true)
    expect(calls).toHaveLength(0)
  })

  it('canConfigureSharedViewForAccess: a member follows its own grant on a view that has grants', async () => {
    const caps = { canManageViews: true, canManageSheetAccess: false }
    const member = { userId: 'user_1', isAdminRole: false }
    const decide = async (rows: Array<{ view_id: string; permissions: string[] }>) =>
      canConfigureSharedViewForAccess(makeQuery([() => ({ rows })]).query, 'view_1', member, caps)
    expect(await decide([])).toBe(true) // no grants on the view
    expect(await decide([{ view_id: 'view_1', permissions: ['read'] }])).toBe(false)
    expect(await decide([{ view_id: 'view_1', permissions: [] }])).toBe(false) // grants exist, none for this member
    expect(await decide([{ view_id: 'view_1', permissions: ['write'] }])).toBe(true)
    expect(await decide([{ view_id: 'view_1', permissions: ['admin'] }])).toBe(true)
  })

  it('canConfigureSharedViewForAccess: without an actor id it fails closed on a view that has grants', async () => {
    const caps = { canManageViews: true, canManageSheetAccess: false }
    const anonymous = { userId: '', isAdminRole: false }
    expect(await canConfigureSharedViewForAccess(makeQuery([() => ({ rows: [{ '?column?': 1 }] })]).query, 'view_1', anonymous, caps)).toBe(false)
    expect(await canConfigureSharedViewForAccess(makeQuery([() => ({ rows: [] })]).query, 'view_1', anonymous, caps)).toBe(true)
  })

  it('loadFieldPermissionScopeMap applies most-restrictive merge', async () => {
    const { query } = makeQuery([
      () => ({
        rows: [
          { field_id: 'fld_1', visible: true, read_only: false },
          { field_id: 'fld_1', visible: false, read_only: false },
          { field_id: 'fld_2', visible: true, read_only: true },
        ],
      }),
    ])
    const scopes = await loadFieldPermissionScopeMap(query, 'sheet_1', 'user_1')
    expect(scopes.get('fld_1')).toEqual({ visible: false, readOnly: false })
    expect(scopes.get('fld_2')).toEqual({ visible: true, readOnly: true })
  })

  it('loadRecordPermissionScopeMap keeps the most-permissive access level', async () => {
    const { query } = makeQuery([
      () => ({
        rows: [
          { record_id: 'rec_1', access_level: 'read' },
          { record_id: 'rec_1', access_level: 'admin' },
          { record_id: 'rec_2', access_level: 'write' },
        ],
      }),
    ])
    const scopes = await loadRecordPermissionScopeMap(query, 'sheet_1', ['rec_1', 'rec_2'], 'user_1')
    expect(scopes.get('rec_1')).toEqual({ recordId: 'rec_1', accessLevel: 'admin' })
    expect(scopes.get('rec_2')).toEqual({ recordId: 'rec_2', accessLevel: 'write' })
  })

  it('hasRecordPermissionAssignments tolerates missing table', async () => {
    const { query } = makeQuery([
      () => ({ rows: [{ exists: 1 }] }),
      () => {
        const err = new Error('relation "record_permissions" does not exist')
        ;(err as any).code = '42P01'
        throw err
      },
    ])
    await expect(hasRecordPermissionAssignments(query, 'sheet_1')).resolves.toBe(true)
    await expect(hasRecordPermissionAssignments(query, 'sheet_2')).resolves.toBe(false)
  })

  it('loadRecordCreatorMap ignores missing created_by column', async () => {
    const { query } = makeQuery([
      () => {
        throw new Error('column "created_by" does not exist')
      },
    ])
    await expect(loadRecordCreatorMap(query, 'sheet_1', ['rec_1'])).resolves.toEqual(new Map())
  })
})

describe('permission-service: request-keyed resolvers', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('filterReadableSheetRowsForAccess returns all rows for admin without querying', async () => {
    const { query, calls } = makeQuery([])
    const rows = [{ id: 'sheet_1' }, { id: 'sheet_2' }]
    const access = { userId: 'admin_user', permissions: [], isAdminRole: true }
    await expect(filterReadableSheetRowsForAccess(query, rows, access)).resolves.toEqual(rows)
    expect(calls).toHaveLength(0)
  })

  it('filterReadableSheetRowsForAccess drops rows the user cannot read', async () => {
    const { query } = makeQuery([
      () => ({
        rows: [
          { sheet_id: 'sheet_2', perm_code: 'multitable:read', subject_type: 'user' },
        ],
      }),
    ])
    const rows = [{ id: 'sheet_1' }, { id: 'sheet_2' }]
    const access = { userId: 'user_1', permissions: [], isAdminRole: false }
    const result = await filterReadableSheetRowsForAccess(query, rows, access)
    expect(result).toEqual([{ id: 'sheet_2' }])
  })

  it('resolveReadableSheetIds uses tenant/admin fast-path and scope grants', async () => {
    vi.mocked(listUserPermissions).mockResolvedValue([])
    vi.mocked(isAdmin).mockResolvedValue(false)
    const { query } = makeQuery([
      () => ({
        rows: [
          { sheet_id: 'sheet_2', perm_code: 'multitable:read', subject_type: 'user' },
        ],
      }),
    ])
    const req = { user: { id: 'user_1', roles: ['user'] } } as any
    const readable = await resolveReadableSheetIds(req, query, ['sheet_1', 'sheet_2'])
    expect(Array.from(readable)).toEqual(['sheet_2'])
  })

  it('resolveReadableSheetIds accepts explicit worker authority without request claims', async () => {
    const { query } = makeQuery([
      () => ({ rows: [{ sheet_id: 'sheet_2', perm_code: 'multitable:read', subject_type: 'user' }] }),
    ])
    const access = { userId: 'worker', permissions: [], isAdminRole: false }
    const readable = await resolveReadableSheetIds(undefined, query, ['sheet_1', 'sheet_2'], access)
    expect([...readable]).toEqual(['sheet_2'])
    await expect(resolveReadableSheetIds(undefined, query, ['sheet_1'])).rejects.toThrow('RECOVERY_READ_AUTHORITY_UNAVAILABLE')
  })

  it('resolveReadableSheetIds trims before deduplication', async () => {
    vi.mocked(listUserPermissions).mockResolvedValue([])
    vi.mocked(isAdmin).mockResolvedValue(false)
    const { query, calls } = makeQuery([
      () => ({
        rows: [
          { sheet_id: 'sheet_2', perm_code: 'multitable:read', subject_type: 'user' },
        ],
      }),
    ])
    const req = { user: { id: 'user_1', roles: ['user'] } } as any
    const readable = await resolveReadableSheetIds(req, query, [' sheet_2 ', 'sheet_2', '  '])
    expect(Array.from(readable)).toEqual(['sheet_2'])
    expect(calls[0].params?.[1]).toEqual(['sheet_2'])
  })

  it('listSheetPermissionCandidates batches role and user permission eligibility lookups', async () => {
    vi.mocked(listUserPermissions).mockResolvedValue(['multitable:read'])
    vi.mocked(isAdmin).mockResolvedValue(false)
    const { query, calls } = makeQuery([
      () => ({
        rows: [
          {
            subject_type: 'user',
            subject_id: 'user_reader',
            user_name: 'Reader',
            user_email: 'reader@example.test',
            user_is_active: true,
            permission_codes: [],
          },
          {
            subject_type: 'role',
            subject_id: 'role_editor',
            role_name: 'Editor',
            user_is_active: true,
            permission_codes: [],
          },
        ],
      }),
      () => ({
        rows: [
          { role_id: 'role_editor', permission_code: 'multitable:write' },
        ],
      }),
      () => ({
        rows: [
          { user_id: 'user_reader', permission_code: 'multitable:read' },
        ],
      }),
      () => ({ rows: [] }),
      () => ({ rows: [] }),
    ])

    const candidates = await listSheetPermissionCandidates(query, 'sheet_1', { limit: 20 })

    expect(candidates.map((candidate) => candidate.subjectId)).toEqual(['user_reader', 'role_editor'])
    expect(calls).toHaveLength(5)
    expect(calls[1].params?.[0]).toEqual(['role_editor'])
    expect(calls[2].params?.[0]).toEqual(['user_reader'])
    expect(listUserPermissions).not.toHaveBeenCalled()
    expect(isAdmin).not.toHaveBeenCalled()
  })

  // 客户反馈 2026-10-21 (b): a user present in the user list could not be found in the automation
  // DingTalk recipient picker (form-share candidates). Root causes pinned below.
  describe('listSheetPermissionCandidates recipient search (customer feedback 2026-10-21 b)', () => {
    type Row = Record<string, unknown>
    const userRow = (id: string, extra: Row = {}): Row => ({
      subject_type: 'user',
      subject_id: id,
      user_name: null,
      user_email: null,
      user_username: null,
      user_is_active: true,
      permission_codes: [],
      ...extra,
    })
    /**
     * SQL-aware fake: answers the roster query per OFFSET page and the eligibility lookups from a set of
     * eligible ids. `pages[n]` is the rows returned for the n-th page (OFFSET n * pageSize).
     */
    function rosterQuery(pages: Row[][], eligibleIds: string[]) {
      const rosterCalls: Array<{ sql: string; params: unknown[] }> = []
      const query: QueryFn = async (sql, params = []) => {
        if (/WITH user_candidates AS/.test(sql)) {
          rosterCalls.push({ sql, params })
          const pageSize = Number(params[3])
          const offset = Number(params[4])
          return { rows: pages[Math.floor(offset / pageSize)] ?? [] }
        }
        if (/FROM user_permissions up/.test(sql)) {
          const ids = (params[0] as string[]) ?? []
          return { rows: ids.filter((id) => eligibleIds.includes(id)).map((id) => ({ user_id: id, permission_code: 'multitable:read' })) }
        }
        return { rows: [] }
      }
      return { query, rosterCalls }
    }

    it('matches on username as well as display name, email and id', async () => {
      const { query, rosterCalls } = rosterQuery([[userRow('u_login', { user_username: 'login-only-account' })]], ['u_login'])
      const items = await listSheetPermissionCandidates(query, 'sheet_1', { q: 'login-only', limit: 9 })
      expect(rosterCalls[0].sql).toContain("COALESCE(u.username, '') ILIKE $3")
      expect(rosterCalls[0].sql).toContain("COALESCE(u.name, '') ILIKE $3")
      expect(rosterCalls[0].sql).toContain('u.email ILIKE $3')
      expect(rosterCalls[0].params.slice(1, 3)).toEqual(['login-only', '%login-only%'])
      // a user with no display name is labelled by the login name, not the opaque id
      expect(items).toEqual([expect.objectContaining({ subjectId: 'u_login', label: 'login-only-account' })])
    })

    it('display name and email still win over the login name for the label', async () => {
      const { query } = rosterQuery([[
        userRow('u_named', { user_name: 'Fake Named', user_email: 'named@example.test', user_username: 'named-login' }),
        userRow('u_mail', { user_email: 'mail@example.test', user_username: 'mail-login' }),
      ]], ['u_named', 'u_mail'])
      const items = await listSheetPermissionCandidates(query, 'sheet_1', { q: 'login', limit: 9 })
      expect(items.map((item) => item.label)).toEqual(['Fake Named', 'mail@example.test'])
    })

    it('ineligible matches no longer use up the window: an eligible match past the first page is returned', async () => {
      const ineligible = Array.from({ length: 200 }, (_v, i) => userRow(`u_noaccess_${String(i).padStart(3, '0')}`, { user_name: `Fake Person ${i}` }))
      const { query, rosterCalls } = rosterQuery(
        [ineligible, [userRow('u_target', { user_name: 'Fake Person target' })]],
        ['u_target'],
      )
      const items = await listSheetPermissionCandidates(query, 'sheet_1', { q: 'Fake Person', limit: 9 })
      expect(items.map((item) => item.subjectId)).toEqual(['u_target'])
      expect(rosterCalls.map((call) => [call.params[3], call.params[4]])).toEqual([[200, 0], [200, 200]])
    })

    it('the page scan is bounded (at most 1000 rows) and never returns more than the limit', async () => {
      const fullPage = (page: number) => Array.from({ length: 200 }, (_v, i) => userRow(`u_p${page}_${i}`))
      const { query, rosterCalls } = rosterQuery([0, 1, 2, 3, 4, 5, 6].map(fullPage), [])
      const none = await listSheetPermissionCandidates(query, 'sheet_1', { q: 'x', limit: 9 })
      expect(none).toEqual([])
      expect(rosterCalls).toHaveLength(5)

      const many = rosterQuery([fullPage(0)], fullPage(0).map((row) => String(row.subject_id)))
      const capped = await listSheetPermissionCandidates(many.query, 'sheet_1', { q: 'x', limit: 9 })
      expect(capped).toHaveLength(9)
      expect(many.rosterCalls).toHaveLength(1)
    })

    it('loadSheetMemberUserIdSet still reads its 10000-row roster as ONE page', async () => {
      const { query, rosterCalls } = rosterQuery([[userRow('u_member', { user_name: 'Member' })]], ['u_member'])
      const members = await loadSheetMemberUserIdSet(query, 'sheet_1')
      expect(members).toEqual(new Set(['u_member']))
      expect(rosterCalls.map((call) => [call.params[3], call.params[4]])).toEqual([[10000, 0]])
    })

    it('inactive matches are still returned flagged inactive (the pickers disable them), never as active', async () => {
      const { query } = rosterQuery([[userRow('u_off', { user_name: 'Fake Off', user_is_active: false })]], ['u_off'])
      const items = await listSheetPermissionCandidates(query, 'sheet_1', { q: 'Fake', limit: 9 })
      expect(items).toEqual([expect.objectContaining({ subjectId: 'u_off', isActive: false })])
    })
  })

  it('loadSheetMemberUserIdSet returns the active eligible USER ids (the picker = validator set)', async () => {
    // Native person (人员): the member boundary reuses listSheetPermissionCandidates and keeps ONLY
    // the active `user` subjects — so the person picker and the person write-time validator share
    // EXACTLY one set. An inactive user + a role/member-group subject are excluded.
    const { query } = makeQuery([
      () => ({
        rows: [
          { subject_type: 'user', subject_id: 'u_active', user_name: 'Active', user_email: 'a@x.test', user_is_active: true, permission_codes: [] },
          { subject_type: 'user', subject_id: 'u_inactive', user_name: 'Inactive', user_email: 'i@x.test', user_is_active: false, permission_codes: [] },
          { subject_type: 'role', subject_id: 'role_editor', role_name: 'Editor', user_is_active: true, permission_codes: [] },
          { subject_type: 'member-group', subject_id: 'grp_1', group_name: 'Group', user_is_active: true, permission_codes: [] },
        ],
      }),
      // role permission lookup
      () => ({ rows: [{ role_id: 'role_editor', permission_code: 'multitable:write' }] }),
      // user eligibility (user_permissions / roles)
      () => ({ rows: [
        { user_id: 'u_active', permission_code: 'multitable:read' },
        { user_id: 'u_inactive', permission_code: 'multitable:read' },
      ] }),
      // admin role lookup
      () => ({ rows: [] }),
      // legacy users.permissions lookup
      () => ({ rows: [] }),
    ])

    const members = await loadSheetMemberUserIdSet(query, 'sheet_1')

    expect(members.has('u_active')).toBe(true)
    expect(members.has('u_inactive')).toBe(false) // inactive excluded
    expect(members.has('role_editor')).toBe(false) // non-user subject excluded
    expect(members.has('grp_1')).toBe(false) // member-group subject excluded
    expect(members.size).toBe(1)
  })

  it('resolveSheetCapabilities labels origin as sheet-grant when scope expands base', async () => {
    vi.mocked(listUserPermissions).mockResolvedValue(['multitable:read'])
    vi.mocked(isAdmin).mockResolvedValue(false)
    const { query } = makeQuery([
      // The resolver now establishes SHEET LIVENESS first (soft delete): a deleted sheet must not be
      // invisible to a path that only ever asked "may this actor?". This sheet is live.
      () => ({ rows: [{ deleted_at: null }] }),
      () => ({
        rows: [
          { sheet_id: 'sheet_1', perm_code: 'multitable:admin', subject_type: 'user' },
        ],
      }),
    ])
    const req = { user: { id: 'user_1', roles: ['user'] } } as any
    const res = await resolveSheetCapabilities(req, query, 'sheet_1')
    expect(res.sheetLiveness).toBe('live')
    expect(res.capabilities.canManageFields).toBe(true)
    expect(res.capabilities.canManageSheetAccess).toBe(true)
    expect(res.capabilityOrigin.source).toBe('sheet-grant')
    expect(res.sheetScope?.canAdmin).toBe(true)
  })

  it('resolves the e-learning aggregate sheet as same-org admin read-only', async () => {
    const orgId = 'org-elearning-stats'
    const sheetId = deriveElearningProjectionSheetId(orgId)
    const query = vi.fn(async (sql: string) => {
      if (sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') {
        return { rows: [{ deleted_at: null }] }
      }
      if (sql.includes("to_jsonb(sheet) ->> 'system_kind'")) {
        return { rows: [{ id: sheetId }] }
      }
      if (sql.includes('FROM elearning_stats_multitable_sheets')) {
        return { rows: [{ org_id: orgId, sheet_id: sheetId }] }
      }
      return { rows: [] }
    }) as QueryFn
    const req = {
      authenticatedTenantId: orgId,
      user: { id: 'elearning-admin', perms: ['elearning:admin'], roles: ['user'] },
    } as any
    const result = await resolveSheetCapabilities(req, query, sheetId)
    expect(result.sheetLiveness).toBe('live')
    expect(result.capabilities).toMatchObject({
      canRead: true,
      canExport: true,
      canManageViews: true,
      canCreateRecord: false,
      canEditRecord: false,
      canDeleteRecord: false,
      canManageFields: false,
      canManageSheetAccess: false,
      canComment: false,
      canManageAutomation: false,
      canSendNotification: false,
    })

    const crossOrg = await resolveSheetCapabilities(
      { ...req, authenticatedTenantId: 'org-other' } as any,
      query,
      sheetId,
    )
    expect(crossOrg.capabilities.canRead).toBe(false)
    expect(crossOrg.capabilities.canManageViews).toBe(false)
  })
})

// ── The full-read premise (Refs #6139) ─────────────────────────────────────────────────────────────────────────
// `hasFullTableReadAccess` (routes/univer-meta.ts) refuses when `capabilities.canRead` is false. Fourteen of its 22
// callers gate on `canManageSheetAccess` first and never on `canRead`, so they are unaffected ONLY because the
// resolvers never yield `canManageSheetAccess` with `canRead` false. These cases pin that premise over the REAL
// resolver functions (mocked query, no database); if it ever breaks, those callers would start refusing people.
type PremiseSheetKind =
  | 'plain'
  | 'approval-projection-nonparticipant'
  | 'approval-projection-participant'
  | 'elearning-projection-mapped'
  | 'elearning-projection-unmapped'

const PREMISE_ORG = 'org-premise'
const PREMISE_PLAIN_SHEET = 'sheet_premise'
const PREMISE_ELEARNING_SHEET = deriveElearningProjectionSheetId(PREMISE_ORG)

function premiseSheetId(kind: PremiseSheetKind): string {
  return kind.startsWith('elearning') ? PREMISE_ELEARNING_SHEET : PREMISE_PLAIN_SHEET
}

/**
 * One mocked query that answers every statement `resolveSheetCapabilitiesForAccess` issues (liveness, the sheet
 * permission rows, the approval-projection membership and participant lookups, the e-learning mapping and
 * system-kind lookups) plus the two `loadDatabaseFreshRecoveryAccess` reads. Anything else answers no rows.
 */
function premiseQuery(opts: {
  kind: PremiseSheetKind
  sheetCodes?: readonly string[]
  /** e-learning mapping row's org (defaults to the org the sheet id derives from). */
  mappedOrg?: string
  /** e-learning mapping present but the meta_sheets row is not the projection system kind. */
  notSystemKind?: boolean
  dbUser?: { role: string; permissions: readonly string[] }
}): QueryFn {
  const sheetId = premiseSheetId(opts.kind)
  return (async (sql: string) => {
    if (sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') return { rows: [{ deleted_at: null }] }
    if (sql.includes('FROM spreadsheet_permissions')) {
      return { rows: (opts.sheetCodes ?? []).map((code) => ({ sheet_id: sheetId, perm_code: code, subject_type: 'user' })) }
    }
    if (sql.includes('JOIN meta_records r')) {
      return { rows: opts.kind === 'approval-projection-participant' ? [{ id: sheetId }] : [] }
    }
    if (sql.includes('SELECT id FROM meta_sheets WHERE id = ANY($1::text[]) AND base_id = $2')) {
      return { rows: opts.kind.startsWith('approval-projection') ? [{ id: sheetId }] : [] }
    }
    if (sql.includes('FROM elearning_stats_multitable_sheets')) {
      return { rows: opts.kind === 'elearning-projection-mapped' ? [{ sheet_id: sheetId, org_id: opts.mappedOrg ?? PREMISE_ORG }] : [] }
    }
    if (sql.includes("to_jsonb(sheet) ->> 'system_kind'")) {
      return { rows: opts.kind === 'elearning-projection-mapped' && !opts.notSystemKind ? [{ id: sheetId }] : [] }
    }
    if (sql.includes('FROM users') && sql.includes('rbac_admin')) {
      return { rows: opts.dbUser ? [{ role: opts.dbUser.role, permissions: [...opts.dbUser.permissions], is_active: true, rbac_admin: false }] : [] }
    }
    if (sql.includes('FROM user_permissions')) return { rows: [] } // the DB-fresh codes ride on users.permissions
    return { rows: [] }
  }) as QueryFn
}

function premiseAccess(permissions: readonly string[], isAdminRole: boolean): ResolvedRequestAccess {
  return { userId: 'u_premise', permissions: [...permissions], isAdminRole, authenticatedTenantId: PREMISE_ORG }
}

async function resolvePremise(
  kind: PremiseSheetKind,
  permissions: readonly string[],
  isAdminRole: boolean,
  sheetCodes: readonly string[] = [],
  extra: { mappedOrg?: string; notSystemKind?: boolean } = {},
): Promise<MultitableCapabilities> {
  const query = premiseQuery({ kind, sheetCodes, ...extra })
  return (await resolveSheetCapabilitiesForAccess(query, premiseSheetId(kind), premiseAccess(permissions, isAdminRole))).capabilities
}

/**
 * Every permission code the capability and sheet-scope derivations read (multitable/access.ts deriveCapabilities,
 * manage-schema-permission.ts, submit-approval-permission.ts, the SHEET_* code sets in permission-service.ts, the
 * e-learning authority codes) plus the wildcards `hasPermission` honours. 27 codes.
 */
const PREMISE_CODES: readonly string[] = [...new Set([
  ...SHEET_READ_PERMISSION_CODES,
  ...SHEET_WRITE_PERMISSION_CODES,
  ...SHEET_OWN_WRITE_PERMISSION_CODES,
  ...SHEET_ADMIN_PERMISSION_CODES,
  'multitable:share',
  MULTITABLE_MANAGE_SCHEMA_PERMISSION,
  MULTITABLE_SUBMIT_APPROVAL_PERMISSION,
  'comments:read', 'comments:write',
  'workflow:all', 'workflow:write', 'workflow:create', 'workflow:execute',
  'elearning:admin', 'elearning:*',
  'multitable:*', 'comments:*', 'workflow:*', '*:*',
])].sort()

const PREMISE_KINDS: readonly PremiseSheetKind[] = [
  'plain',
  'approval-projection-nonparticipant',
  'approval-projection-participant',
  'elearning-projection-mapped',
  'elearning-projection-unmapped',
]

function subsetsUpTo<T>(items: readonly T[], maxSize: number): T[][] {
  const out: T[][] = [[]]
  const walk = (start: number, current: T[]) => {
    for (let i = start; i < items.length; i += 1) {
      const next = [...current, items[i]!]
      out.push(next)
      if (next.length < maxSize) walk(i + 1, next)
    }
  }
  walk(0, [])
  return out
}

/** Each code of a subset goes to the global permissions, to the sheet assignment, or to both (3^k placements). */
function placements(codes: readonly string[]): Array<{ global: string[]; sheet: string[] }> {
  let out: Array<{ global: string[]; sheet: string[] }> = [{ global: [], sheet: [] }]
  for (const code of codes) {
    out = out.flatMap((p) => [
      { global: [...p.global, code], sheet: p.sheet },
      { global: p.global, sheet: [...p.sheet, code] },
      { global: [...p.global, code], sheet: [...p.sheet, code] },
    ])
  }
  return out
}

describe('permission-service: canManageSheetAccess never comes without canRead (the full-read premise, Refs #6139)', () => {
  beforeEach(() => {
    vi.mocked(listUserPermissions).mockReset()
    vi.mocked(isAdmin).mockReset()
    vi.mocked(listUserPermissions).mockResolvedValue([])
    vi.mocked(isAdmin).mockResolvedValue(false)
  })

  it('(a) multitable:share alone, no sheet assignment, not admin -> canManageSheetAccess false (the share code needs read)', async () => {
    const caps = await resolvePremise('plain', ['multitable:share'], false)
    expect(caps.canRead).toBe(false)
    expect(caps.canManageSheetAccess).toBe(false)
    // …and with read added, the same code does grant it (so the case above is refused for the right reason).
    const withRead = await resolvePremise('plain', ['multitable:share', 'multitable:read'], false)
    expect(withRead).toMatchObject({ canRead: true, canManageSheetAccess: true })
  })

  it.each(['multitable:admin', 'spreadsheet:admin'])(
    '(b) no global multitable code, sheet assignment %s, not admin -> canRead true AND canManageSheetAccess true',
    async (code) => {
      const caps = await resolvePremise('plain', [], false, [code])
      expect(caps.canRead).toBe(true)
      expect(caps.canManageSheetAccess).toBe(true)
    },
  )

  it('(c) admin on an e-learning projection sheet it may not access -> canRead false AND canManageSheetAccess false', async () => {
    // For an admin the role itself counts as e-learning authority (hasElearningProjectionAdminAuthority), so "without
    // authority" means the projection access check fails: the sheet is unmapped, mapped to another org, or its row is
    // not the projection system kind. The mapped-and-valid control reads, and still never manages sheet access.
    for (const [label, caps] of [
      ['unmapped', await resolvePremise('elearning-projection-unmapped', [], true)],
      ['mapped to another org', await resolvePremise('elearning-projection-mapped', [], true, [], { mappedOrg: 'org-other' })],
      ['not the system kind', await resolvePremise('elearning-projection-mapped', [], true, [], { notSystemKind: true })],
    ] as const) {
      expect({ label, canRead: caps.canRead, canManageSheetAccess: caps.canManageSheetAccess })
        .toEqual({ label, canRead: false, canManageSheetAccess: false })
    }
    const control = await resolvePremise('elearning-projection-mapped', [], true)
    expect(control).toMatchObject({ canRead: true, canManageSheetAccess: false })
  })

  it('(c) non-admin, non-participant on an approval projection sheet, holding share + read + a sheet admin grant -> both false', async () => {
    const caps = await resolvePremise('approval-projection-nonparticipant', ['multitable:read', 'multitable:share'], false, ['multitable:admin'])
    expect(caps.canRead).toBe(false)
    expect(caps.canManageSheetAccess).toBe(false)
    // A participant keeps the read plane only.
    const participant = await resolvePremise('approval-projection-participant', ['multitable:read', 'multitable:share'], false, ['multitable:admin'])
    expect(participant).toMatchObject({ canRead: true, canManageSheetAccess: false })
  })

  it('(d) the recovery authority resolvers never yield canManageSheetAccess without canRead for the same inputs', async () => {
    const cases: Array<{ label: string; kind: PremiseSheetKind; dbPerms: string[]; admin: boolean; sheetCodes: string[]; claimPerms?: string[]; claimAdmin?: boolean }> = [
      { label: '(a) share only', kind: 'plain', dbPerms: ['multitable:share'], admin: false, sheetCodes: [] },
      { label: '(a) share + read', kind: 'plain', dbPerms: ['multitable:share', 'multitable:read'], admin: false, sheetCodes: [] },
      { label: '(b) multitable:admin grant', kind: 'plain', dbPerms: [], admin: false, sheetCodes: ['multitable:admin'] },
      { label: '(b) spreadsheet:admin grant', kind: 'plain', dbPerms: [], admin: false, sheetCodes: ['spreadsheet:admin'] },
      { label: '(c) admin, unmapped e-learning sheet', kind: 'elearning-projection-unmapped', dbPerms: [], admin: true, sheetCodes: [] },
      { label: '(c) approval non-participant', kind: 'approval-projection-nonparticipant', dbPerms: ['multitable:read', 'multitable:share'], admin: false, sheetCodes: ['multitable:admin'] },
      // Request claims and DB-fresh authority disagree: the intersection must still keep the pairing.
      { label: 'claim share+read, DB share only', kind: 'plain', dbPerms: ['multitable:share'], admin: false, sheetCodes: [], claimPerms: ['multitable:share', 'multitable:read'] },
      { label: 'claim share only, DB share+read', kind: 'plain', dbPerms: ['multitable:share', 'multitable:read'], admin: false, sheetCodes: [], claimPerms: ['multitable:share'] },
      { label: 'claim admin, DB share only', kind: 'plain', dbPerms: ['multitable:share'], admin: false, sheetCodes: [], claimAdmin: true },
      { label: 'claim share only, DB admin', kind: 'plain', dbPerms: [], admin: true, sheetCodes: [], claimPerms: ['multitable:share'] },
    ]
    for (const c of cases) {
      const query = premiseQuery({ kind: c.kind, sheetCodes: c.sheetCodes, dbUser: { role: c.admin ? 'admin' : 'user', permissions: c.dbPerms } })
      const sheetId = premiseSheetId(c.kind)
      const db = (await resolveDatabaseRecoverySheetAuthority(query, sheetId, 'u_premise')).capabilities
      const claimAdmin = c.claimAdmin ?? c.admin
      const req = {
        authenticatedTenantId: PREMISE_ORG,
        user: { id: 'u_premise', role: claimAdmin ? 'admin' : 'user', roles: claimAdmin ? ['admin'] : ['user'], perms: c.claimPerms ?? c.dbPerms },
      } as any
      const intersected = (await resolveRecoverySheetAuthority(req, query, sheetId)).capabilities
      for (const [which, caps] of [['database', db], ['intersected', intersected]] as const) {
        expect({ label: c.label, which, violation: caps.canManageSheetAccess && !caps.canRead })
          .toEqual({ label: c.label, which, violation: false })
      }
    }
  })

  // 27 codes -> 3,304 subsets of size <= 3 -> 82,216 placements (each code global, sheet-assigned, or both)
  // x 2 (admin or not) x 5 sheet kinds = 822,160 resolver runs. canManageFields is deliberately NOT in the
  // checked set: it is the capability whose missing read pairing was the defect this premise sits beside.
  it('property: 822,160 combinations (every subset of <= 3 of 27 codes x global/sheet/both placement x admin x 5 sheet kinds) never yield canManageSheetAccess without canRead', async () => {
    expect(PREMISE_CODES).toHaveLength(27)
    const subsets = subsetsUpTo(PREMISE_CODES, 3)
    expect(subsets).toHaveLength(3304)
    const violations: string[] = []
    const managingByKind = new Map<PremiseSheetKind, number>()
    let checked = 0
    for (const subset of subsets) {
      for (const { global, sheet } of placements(subset)) {
        for (const isAdminRole of [false, true]) {
          for (const kind of PREMISE_KINDS) {
            const caps = await resolvePremise(kind, global, isAdminRole, sheet)
            checked += 1
            if (caps.canManageSheetAccess) managingByKind.set(kind, (managingByKind.get(kind) ?? 0) + 1)
            if (caps.canManageSheetAccess && !caps.canRead && violations.length < 10) {
              violations.push(`${kind} admin=${isAdminRole} global=[${global.join(',')}] sheet=[${sheet.join(',')}]`)
            }
          }
        }
      }
    }
    expect(violations).toEqual([])
    expect(checked).toBe(822_160)
    // Not vacuous: the positive side is reached (sheet grants, the share code with read, admins), and the
    // projection sheets only ever grant it to an admin on the approval projection.
    expect(managingByKind.get('plain') ?? 0).toBeGreaterThan(100_000)
    expect(managingByKind.get('approval-projection-nonparticipant') ?? 0).toBeGreaterThan(0)
    expect(managingByKind.get('elearning-projection-mapped') ?? 0).toBe(0)
    expect(managingByKind.get('elearning-projection-unmapped') ?? 0).toBe(0)
  }, 600_000)
})

describe('permission candidates hide recycled accounts', () => {
  it('requires deleted_at and purged_at to be null', async () => {
    const { query, calls } = makeQuery([() => ({ rows: [] })])
    await listSheetPermissionCandidates(query, 'sheet_1', { q: 'lin', limit: 5 })
    expect(calls[0]?.sql).toContain('u.deleted_at IS NULL')
    expect(calls[0]?.sql).toContain('u.purged_at IS NULL')
  })
})
