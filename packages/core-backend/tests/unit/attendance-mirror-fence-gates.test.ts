/**
 * AOI-13 (attendance org isolation) — the mirror read fence at the host's sheet-read gates.
 *
 * With the enforcement switch on, a sheet the registry attributes to the attendance plugin is readable only for an
 * access whose session organization equals the organization in the mirror's project id. There is NO administrator
 * exception, so every gate gets an administrator actor of its own:
 *
 *   B1  gate 1, the listing filter (`filterReadableSheetRowsForAccess`): the fence runs before the admin return.
 *   B2  gate 2, the request-keyed resolver (`resolveSheetCapabilitiesForAccess`): every capability is cleared.
 *       The session organization it compares is the verified claim on the request and nothing else a request
 *       carries: the access snapshot (`resolveRequestAccess`) takes no organization from a header, the query, the
 *       body or the user object.
 *   B3  gate 3, the readable-id resolver (`resolveReadableSheetIds`): the fence runs before the admin return and the
 *       e-learning loop cannot add a fenced id back.
 *   B4  gate 4, the user-keyed resolver (`resolveSheetCapabilitiesForUser`): it has no session, so a mirror answers
 *       "no authority" for everyone, the tenant argument is ignored, and the answer carries no admin flag.
 *   B6  gate 6, the transaction-bound resolver (`resolveSheetCapabilitiesForUserOnQuery`): the same answer as gate
 *       4, with the stage transcript unchanged; the dual target gate and the record-link read probe behind it
 *       refuse an administrator without an edit of their own. The fence is keyed on the trimmed sheet id, the id
 *       every earlier stage of that resolver uses, so a padded id is the same mirror.
 *   B7  gates 1 and 3 with main's assignment-result storage filter (#7313), which runs first: a storage id leaves
 *       for everyone, is never sent to the registry, and cannot come back through the mirror fence or the
 *       admin return, with the switch on or off.
 *
 * (Gate 5, the comment inbox scope, is covered in comment-inbox-sheet-scope.test.ts.)
 *
 * Each group also runs with the switch off, as the control that the refusals come from the fence, and asserts that
 * sheets which are not mirrors are untouched: a client-id sheet, a derived-shape sheet without a registry row and a
 * derived-shape sheet registered under another plugin name.
 *
 * Recording mock query that answers the registry statement the way the database would (the plugin name filters
 * only when the statement binds it); `rbac/service` is mocked. No database.
 */
import type { Request } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const rbacState = vi.hoisted(() => ({ admin: {} as Record<string, boolean>, perms: {} as Record<string, string[]> }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: vi.fn(async (userId: string) => rbacState.admin[userId] === true),
  userHasPermission: vi.fn(async () => false),
  listUserPermissions: vi.fn(async (userId: string) => rbacState.perms[userId] ?? []),
  invalidateUserPerms: vi.fn(),
  getPermCacheStatus: vi.fn(),
}))

// The e-learning loader only ever answers for its own id shape, which no mirror id has. To show that gate 3 hands
// it the FENCED id set (so nothing can add a fenced id back), one case substitutes the loader.
const elearning = vi.hoisted(() => ({
  orgMap: null as null | ((sheetIds: readonly string[]) => Map<string, string | null>),
  access: null as null | boolean,
}))
vi.mock('../../src/multitable/elearning-projection-access', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/multitable/elearning-projection-access')>()
  return {
    ...actual,
    loadElearningProjectionSheetOrgMap: vi.fn(async (query: never, sheetIds: readonly string[]) =>
      (elearning.orgMap ? elearning.orgMap(sheetIds) : actual.loadElearningProjectionSheetOrgMap(query, sheetIds))),
    canAccessElearningProjectionSheet: vi.fn((access: never, sheetId: string, orgId: string | null) =>
      (elearning.access ?? actual.canAccessElearningProjectionSheet(access, sheetId, orgId))),
  }
})

import { resolveRequestAccess, type ResolvedRequestAccess } from '../../src/multitable/access'
import { deriveAttendanceMirrorSheetId } from '../../src/multitable/attendance-mirror-access'
import {
  filterReadableSheetRowsForAccess,
  resolveReadableSheetIds,
  resolveSheetCapabilities,
  resolveSheetCapabilitiesForAccess,
} from '../../src/multitable/permission-service'
import { resolveSheetCapabilitiesForUser } from '../../src/multitable/sheet-capabilities'
import { probeRecordLinkReadableForUser } from '../../src/services/approval-record-link-read-projection'
import {
  RECORD_LINK_TARGET_AUTH_STAGES,
  resolveRecordLinkTargetAuthOnQuery,
  resolveSheetCapabilitiesForUserOnQuery,
} from '../../src/services/approval-record-link-txn-auth'

const SWITCH = 'ATTENDANCE_SESSION_ORG_ENFORCE_V1'
const MIRROR_PLUGIN = 'plugin-attendance'
const OTHER_PLUGIN_NAME = 'plugin-integration-core'
const REGISTRY_TABLE = 'plugin_multitable_object_registry'
const ORG_A = 'org-aoi13-a'
const ORG_B = 'org-aoi13-b'
const RECORDS = 'attendance_report_records'
const CATALOG = 'attendance_report_field_catalog'

const MIRROR_A = deriveAttendanceMirrorSheetId(`${ORG_A}:attendance`, RECORDS)
const MIRROR_B = deriveAttendanceMirrorSheetId(`${ORG_B}:attendance`, RECORDS)
const MIRROR_B_CATALOG = deriveAttendanceMirrorSheetId(`${ORG_B}:attendance`, CATALOG)
/** A plugin row whose project and object derive ANOTHER id: unreadable for everyone. */
const BROKEN = 'sheet_bbbbbbbbbbbbbbbbbbbbbbbb'
/** Derived shape, no registry row at all. */
const UNREGISTERED = 'sheet_cccccccccccccccccccccccc'
/** Derived shape, registered under another plugin name. */
const OTHER_PLUGIN = 'sheet_dddddddddddddddddddddddd'
const PLAIN = 'sht_aoi13_plain'
const NOT_MIRRORS = [UNREGISTERED, OTHER_PLUGIN, PLAIN]
const ALL = [MIRROR_A, MIRROR_B, BROKEN, ...NOT_MIRRORS]
const DERIVED_SHAPE = [MIRROR_A, MIRROR_B, BROKEN, UNREGISTERED, OTHER_PLUGIN]
const KNOWN_SHEETS = [...ALL, MIRROR_B_CATALOG]
const BASE = 'base_aoi13_gates'
const RECORD = 'rec_aoi13_gates'

const REGISTRY = [
  { sheet_id: MIRROR_A, project_id: `${ORG_A}:attendance`, object_id: RECORDS, plugin_name: MIRROR_PLUGIN },
  { sheet_id: MIRROR_B, project_id: `${ORG_B}:attendance`, object_id: RECORDS, plugin_name: MIRROR_PLUGIN },
  { sheet_id: MIRROR_B_CATALOG, project_id: `${ORG_B}:attendance`, object_id: CATALOG, plugin_name: MIRROR_PLUGIN },
  { sheet_id: BROKEN, project_id: `${ORG_B}-elsewhere:attendance`, object_id: RECORDS, plugin_name: MIRROR_PLUGIN },
  { sheet_id: OTHER_PLUGIN, project_id: 'project-of-another-plugin', object_id: 'another_object', plugin_name: OTHER_PLUGIN_NAME },
]

const MEMBER_PERMS = ['multitable:read', 'multitable:write', 'multitable:share']
const MEMBER_A = 'u_aoi13_member_a'
const MEMBER_B = 'u_aoi13_member_b'
const ADMIN = 'u_aoi13_admin'
const member = (userId: string, orgId?: string): ResolvedRequestAccess => ({
  userId,
  permissions: [...MEMBER_PERMS],
  isAdminRole: false,
  ...(orgId ? { authenticatedTenantId: orgId } : {}),
})
const admin = (orgId?: string): ResolvedRequestAccess => ({
  userId: ADMIN,
  permissions: [],
  isAdminRole: true,
  ...(orgId ? { authenticatedTenantId: orgId } : {}),
})

type Statement = { sql: string; params: unknown[] }
let statements: Statement[] = []
const rows = (list: unknown[]) => ({ rows: list, rowCount: list.length })
const collapse = (sql: string) => sql.replace(/\s+/g, ' ').trim()

async function query(sqlText: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
  const sql = collapse(sqlText)
  statements.push({ sql, params })
  if (sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') {
    return rows(KNOWN_SHEETS.includes(String(params[0])) ? [{ deleted_at: null }] : [])
  }
  if (sql.includes(REGISTRY_TABLE)) {
    const asked = (params[0] as string[]) ?? []
    // As the database would: the plugin name filters only when the statement binds it.
    const bindsPlugin = /plugin_name = \$2/.test(sql)
    return rows(REGISTRY
      .filter((row) => asked.includes(row.sheet_id) && (!bindsPlugin || row.plugin_name === params[1]))
      .map(({ plugin_name: _pluginName, ...row }) => row))
  }
  // The transaction-bound resolver (gate 6) reads the admin role, the codes and the target rows through the
  // query it was given.
  if (sql === 'SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = $2 LIMIT 1') {
    return rows(rbacState.admin[String(params[0])] === true && params[1] === 'admin' ? [{ present: 1 }] : [])
  }
  if (sql.startsWith('SELECT DISTINCT permission_code AS code FROM (')) {
    return rows((rbacState.perms[String(params[0])] ?? []).map((code) => ({ code })))
  }
  if (sql === 'SELECT id, base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
    return rows(KNOWN_SHEETS.includes(String(params[0])) ? [{ id: params[0], base_id: BASE }] : [])
  }
  if (sql === 'SELECT id FROM meta_sheets WHERE id = $1 AND base_id = $2 AND deleted_at IS NULL') {
    return rows(KNOWN_SHEETS.includes(String(params[0])) && params[1] === BASE ? [{ id: params[0] }] : [])
  }
  if (sql === 'SELECT owner_id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL') {
    return rows(params[0] === BASE ? [{ owner_id: null }] : [])
  }
  if (sql === 'SELECT id FROM meta_records WHERE id = $1 AND sheet_id = $2') {
    return rows(params[0] === RECORD && KNOWN_SHEETS.includes(String(params[1])) ? [{ id: RECORD }] : [])
  }
  return rows([])
}

const mirrorReads = () => statements.filter((statement) => statement.sql.includes(REGISTRY_TABLE) && statement.params[1] === MIRROR_PLUGIN)

const priorSwitch = process.env[SWITCH]
function setSwitch(value: string | undefined): void {
  if (value === undefined) delete process.env[SWITCH]
  else process.env[SWITCH] = value
}

beforeEach(() => {
  statements = []
  elearning.orgMap = null
  elearning.access = null
  rbacState.admin = { [ADMIN]: true }
  rbacState.perms = { [MEMBER_A]: [...MEMBER_PERMS], [MEMBER_B]: [...MEMBER_PERMS], [ADMIN]: [] }
  setSwitch('true')
})
afterEach(() => {
  setSwitch(priorSwitch)
})

const capabilityKeys = (capabilities: object) => Object.keys(capabilities).filter((key) => key.startsWith('can'))
function expectNoCapability(capabilities: Record<string, unknown>, label: string): void {
  expect(capabilityKeys(capabilities).length, label).toBeGreaterThanOrEqual(12)
  for (const key of capabilityKeys(capabilities)) expect(capabilities[key], `${label} ${key}`).toBe(false)
  for (const key of ['canRead', 'canEditRecord', 'canExport', 'canManageSheetAccess']) expect(capabilities[key], `${label} ${key}`).toBe(false)
}

describe('B1 gate 1 — the listing filter fences mirrors before its admin return', () => {
  const listed = async (access: ResolvedRequestAccess, ids: string[] = ALL) =>
    (await filterReadableSheetRowsForAccess(query, ids.map((id) => ({ id })), access)).map((row) => row.id)

  it('keeps a mirror only for its own organization: members', async () => {
    expect(await listed(member(MEMBER_B, ORG_B))).toEqual([MIRROR_B, ...NOT_MIRRORS])
    expect(await listed(member(MEMBER_A, ORG_A))).toEqual([MIRROR_A, ...NOT_MIRRORS])
    // No session organization: no mirror at all. A malformed row: nobody.
    expect(await listed(member(MEMBER_B))).toEqual(NOT_MIRRORS)
  })

  it('has no administrator exception: an admin of another organization loses the mirror', async () => {
    expect(await listed(admin(ORG_A))).toEqual([MIRROR_A, ...NOT_MIRRORS])
    expect(await listed(admin(ORG_B))).toEqual([MIRROR_B, ...NOT_MIRRORS])
    expect(await listed(admin())).toEqual(NOT_MIRRORS)
    expect(await listed(admin(ORG_A), [MIRROR_B])).toEqual([])
    expect(await listed(admin(ORG_B), [BROKEN])).toEqual([])
  })

  it('asks the registry once per call, about the derived-shape ids only, and stops when nothing is left', async () => {
    await listed(admin(ORG_A))
    expect(mirrorReads()).toHaveLength(1)
    expect(mirrorReads()[0].params[0]).toEqual([...DERIVED_SHAPE].sort())
    // An admin costs the registry read and nothing else.
    expect(statements).toHaveLength(1)
    statements = []
    expect(await listed(member(MEMBER_A, ORG_A), [MIRROR_B, BROKEN])).toEqual([])
    expect(statements).toHaveLength(1)
    statements = []
    const input = [{ id: PLAIN }]
    // By value: main's assignment-result storage filter (#7313) runs first and returns a filtered copy.
    expect(await filterReadableSheetRowsForAccess(query, input, admin(ORG_A))).toStrictEqual(input)
    expect(statements).toHaveLength(0)
  })

  it('control: with the switch off every row is listed as before, for everyone', async () => {
    setSwitch(undefined)
    expect(await listed(member(MEMBER_A, ORG_A))).toEqual(ALL)
    expect(await listed(member(MEMBER_B))).toEqual(ALL)
    expect(await listed(admin(ORG_A))).toEqual(ALL)
    expect(mirrorReads()).toHaveLength(0)
  })
})

describe('B2 gate 2 — the request-keyed resolver clears every capability on a mirror of another organization', () => {
  const resolve = (access: ResolvedRequestAccess, sheetId: string) => resolveSheetCapabilitiesForAccess(query, sheetId, access)
  async function offState(access: ResolvedRequestAccess, sheetId: string) {
    setSwitch(undefined)
    const result = await resolve(access, sheetId)
    setSwitch('true')
    statements = []
    return result
  }

  it('the owning organization keeps exactly what it resolved without the fence', async () => {
    for (const access of [member(MEMBER_B, ORG_B), admin(ORG_B)]) {
      const unfenced = await offState(access, MIRROR_B)
      expect(unfenced.capabilities.canRead).toBe(true)
      expect(unfenced.capabilities.canEditRecord).toBe(true)
      expect(await resolve(access, MIRROR_B)).toEqual(unfenced)
      expect(mirrorReads()).toHaveLength(1)
      expect(mirrorReads()[0].params[0]).toEqual([MIRROR_B])
    }
  })

  it('another organization, no session organization and a malformed row lose every capability', async () => {
    const refused: Array<[string, ResolvedRequestAccess, string]> = [
      ['member of another organization', member(MEMBER_A, ORG_A), MIRROR_B],
      ['member without a session organization', member(MEMBER_B), MIRROR_B],
      ['member, malformed row', member(MEMBER_B, ORG_B), BROKEN],
      ['member, the other object of the mirror', member(MEMBER_A, ORG_A), MIRROR_B_CATALOG],
    ]
    for (const [label, access, sheetId] of refused) {
      const unfenced = await offState(access, sheetId)
      expect(unfenced.capabilities.canRead, label).toBe(true)
      const fenced = await resolve(access, sheetId)
      expectNoCapability(fenced.capabilities as unknown as Record<string, unknown>, label)
      // Same shape, no marker: each caller answers as for any sheet the actor cannot read.
      expect(Object.keys(fenced).sort(), label).toEqual(Object.keys(unfenced).sort())
      expect(fenced.access, label).toBe(access)
      expect(fenced.sheetLiveness, label).toBe('live')
    }
  })

  it('has no administrator exception', async () => {
    const refused: Array<[string, ResolvedRequestAccess, string]> = [
      ['admin of another organization', admin(ORG_A), MIRROR_B],
      ['admin without a session organization', admin(), MIRROR_B],
      ['admin of the named organization, malformed row', admin(ORG_B), BROKEN],
    ]
    for (const [label, access, sheetId] of refused) {
      const unfenced = await offState(access, sheetId)
      for (const key of capabilityKeys(unfenced.capabilities)) expect(unfenced.capabilities[key as keyof typeof unfenced.capabilities], `${label} unfenced ${key}`).toBe(true)
      const fenced = await resolve(access, sheetId)
      expectNoCapability(fenced.capabilities as unknown as Record<string, unknown>, label)
      expect(fenced.access.isAdminRole, label).toBe(true)
    }
  })

  it('sheets that are not mirrors are untouched; a client-id sheet costs no statement', async () => {
    for (const access of [member(MEMBER_A, ORG_A), member(MEMBER_A), admin(ORG_A)]) {
      for (const sheetId of NOT_MIRRORS) {
        const unfenced = await offState(access, sheetId)
        expect(await resolve(access, sheetId), sheetId).toEqual(unfenced)
        expect(mirrorReads(), sheetId).toHaveLength(sheetId === PLAIN ? 0 : 1)
      }
    }
  })
})

describe('B2 gate 2 — the session organization is the verified claim, never something the request merely carries', () => {
  /** Everything a client can write on a request, all of it naming the owning organization. */
  const NAMING = {
    headers: { 'x-tenant-id': ORG_B, 'x-org-id': ORG_B },
    query: { tenantId: ORG_B, orgId: ORG_B },
    body: { tenantId: ORG_B, orgId: ORG_B },
  }
  // The session middleware copies a header tenant onto the user object, so the name is there as well. The
  // verified claim is the one request property the client cannot write.
  const request = (user: Record<string, unknown> | undefined, claim?: unknown): Request => ({
    ...NAMING,
    ...(user ? { user: { ...user, tenantId: ORG_B, orgId: ORG_B } } : {}),
    ...(claim === undefined ? {} : { authenticatedTenantId: claim }),
  }) as unknown as Request

  type Snapshot = Pick<ResolvedRequestAccess, 'userId' | 'permissions' | 'isAdminRole'>
  /** One session per return path of the access snapshot. */
  const SESSIONS: Array<[string, Record<string, unknown> | undefined, Snapshot]> = [
    ['no user', undefined, { userId: '', permissions: [], isAdminRole: false }],
    ['member, codes on the session', { id: MEMBER_B, perms: [...MEMBER_PERMS] }, { userId: MEMBER_B, permissions: MEMBER_PERMS, isAdminRole: false }],
    ['member, codes from the store', { id: MEMBER_B }, { userId: MEMBER_B, permissions: MEMBER_PERMS, isAdminRole: false }],
    ['administrator by session role', { id: ADMIN, role: 'admin' }, { userId: ADMIN, permissions: [], isAdminRole: true }],
    ['administrator from the store', { id: ADMIN }, { userId: ADMIN, permissions: [], isAdminRole: true }],
  ]

  it('the access snapshot takes no organization from a header, the query, the body or the user object', async () => {
    for (const [label, user, expected] of SESSIONS) {
      const unclaimed = await resolveRequestAccess(request(user))
      expect(unclaimed, label).toEqual(expected)
      expect(Object.keys(unclaimed), label).not.toContain('authenticatedTenantId')
      // A claim that is blank or not a string is no claim, and what the request names still does not stand in.
      for (const claim of ['', '   ', 42, null, [ORG_B]]) {
        const access = await resolveRequestAccess(request(user, claim))
        expect(Object.keys(access), `${label} ${JSON.stringify(claim)}`).not.toContain('authenticatedTenantId')
      }
      // Control: the claim, and only the claim, is the session organization — here another organization than
      // the one the request names — and it is taken trimmed.
      expect(await resolveRequestAccess(request(user, ORG_A)), label).toEqual({ ...expected, authenticatedTenantId: ORG_A })
      expect((await resolveRequestAccess(request(user, ` ${ORG_A} `))).authenticatedTenantId, label).toBe(ORG_A)
    }
  })

  it('behind the request entry, a request that only names the owning organization is refused the mirror', async () => {
    for (const [label, user] of SESSIONS) {
      if (!user) continue
      setSwitch(undefined)
      const unfenced = await resolveSheetCapabilities(request(user), query, MIRROR_B)
      expect(unfenced.capabilities.canRead, label).toBe(true)
      setSwitch('true')
      statements = []

      const named = await resolveSheetCapabilities(request(user), query, MIRROR_B)
      expectNoCapability(named.capabilities as unknown as Record<string, unknown>, label)
      expect(named.access, label).not.toHaveProperty('authenticatedTenantId')
      expect(mirrorReads(), label).toHaveLength(1)
      // Control: the same request with the verified claim of the owning organization resolves as it does
      // without the fence; with the claim of another organization it is refused, whatever it names.
      const claimed = await resolveSheetCapabilities(request(user, ORG_B), query, MIRROR_B)
      expect(claimed.capabilities, label).toEqual(unfenced.capabilities)
      const foreign = await resolveSheetCapabilities(request(user, ORG_A), query, MIRROR_B)
      expectNoCapability(foreign.capabilities as unknown as Record<string, unknown>, `${label}, claim of another organization`)
    }
  })
})

describe('B3 gate 3 — the readable-id resolver fences mirrors before its admin return', () => {
  const readable = async (access: ResolvedRequestAccess, ids: string[] = ALL) =>
    [...(await resolveReadableSheetIds(undefined, query, ids, access))]

  it('keeps a mirror only for its own organization: members', async () => {
    expect(await readable(member(MEMBER_B, ORG_B))).toEqual([MIRROR_B, ...NOT_MIRRORS])
    expect(await readable(member(MEMBER_A, ORG_A))).toEqual([MIRROR_A, ...NOT_MIRRORS])
    expect(await readable(member(MEMBER_B))).toEqual(NOT_MIRRORS)
    statements = []
    expect(await readable(member(MEMBER_A, ORG_A), [MIRROR_B, BROKEN])).toEqual([])
    // Everything fenced: the registry read is the only statement, nothing is asked about an empty id list.
    expect(statements).toHaveLength(1)
    expect(mirrorReads()).toHaveLength(1)
  })

  it('has no administrator exception: the admin result lacks the mirror of another organization', async () => {
    expect(await readable(admin(ORG_A))).toEqual([MIRROR_A, ...NOT_MIRRORS])
    expect(await readable(admin(ORG_B))).toEqual([MIRROR_B, ...NOT_MIRRORS])
    expect(await readable(admin())).toEqual(NOT_MIRRORS)
    statements = []
    expect(await readable(admin(ORG_A), [MIRROR_B])).toEqual([])
    // One batched registry read; an admin costs nothing else.
    expect(statements).toHaveLength(1)
    expect(mirrorReads()).toHaveLength(1)
  })

  it('the e-learning loop works on the fenced set: an entry for a fenced id cannot add it back', async () => {
    // Substituted loader: it would map EVERY id it is asked about, and the access check says yes.
    const asked: string[][] = []
    elearning.orgMap = (sheetIds) => {
      asked.push([...sheetIds])
      return new Map(sheetIds.map((sheetId) => [sheetId, ORG_A]))
    }
    elearning.access = true
    const result = await readable(member(MEMBER_A, ORG_A), [MIRROR_B, BROKEN, PLAIN])
    expect(result).toEqual([PLAIN])
    expect(asked).toEqual([[PLAIN]])
  })

  it('control: with the switch off the id set is resolved as before, for everyone', async () => {
    setSwitch(undefined)
    expect(await readable(member(MEMBER_A, ORG_A))).toEqual(ALL)
    expect(await readable(admin(ORG_A))).toEqual(ALL)
    expect(mirrorReads()).toHaveLength(0)
  })
})

describe('B4 gate 4 — the user-keyed resolver has no session: a mirror answers "no authority" for everyone', () => {
  const NO_AUTHORITY_KEYS = ['capabilities', 'isAdminRole', 'permissions']

  it('the owning organization\'s own member gets no authority, with or without the tenant argument', async () => {
    setSwitch(undefined)
    const unfenced = await resolveSheetCapabilitiesForUser(query, MIRROR_B, MEMBER_B)
    expect(unfenced.capabilities.canRead).toBe(true)
    expect(unfenced.capabilities.canEditRecord).toBe(true)
    expect(unfenced.permissions).toEqual(MEMBER_PERMS)
    setSwitch('true')
    statements = []

    const fenced = await resolveSheetCapabilitiesForUser(query, MIRROR_B, MEMBER_B)
    expectNoCapability(fenced.capabilities as unknown as Record<string, unknown>, 'member')
    expect(fenced.isAdminRole).toBe(false)
    expect(fenced.permissions).toEqual([])
    expect(Object.keys(fenced).sort()).toEqual(NO_AUTHORITY_KEYS)
    expect(mirrorReads()).toHaveLength(1)
    expect(mirrorReads()[0].params[0]).toEqual([MIRROR_B])

    // The fourth argument is not the session: supplying the owning organization changes nothing.
    expect(await resolveSheetCapabilitiesForUser(query, MIRROR_B, MEMBER_B, ORG_B)).toEqual(fenced)
    expect(await resolveSheetCapabilitiesForUser(query, MIRROR_B, MEMBER_B, ORG_A)).toEqual(fenced)
  })

  it('has no administrator exception, and reports no admin flag for a mirror', async () => {
    setSwitch(undefined)
    const unfenced = await resolveSheetCapabilitiesForUser(query, MIRROR_B, ADMIN)
    expect(unfenced.isAdminRole).toBe(true)
    for (const key of capabilityKeys(unfenced.capabilities)) expect(unfenced.capabilities[key as keyof typeof unfenced.capabilities], key).toBe(true)
    setSwitch('true')

    for (const tenantArgument of [undefined, ORG_B]) {
      const fenced = await resolveSheetCapabilitiesForUser(query, MIRROR_B, ADMIN, tenantArgument)
      expectNoCapability(fenced.capabilities as unknown as Record<string, unknown>, `admin ${tenantArgument}`)
      expect(fenced.isAdminRole).toBe(false)
      expect(fenced.permissions).toEqual([])
      expect(Object.keys(fenced).sort()).toEqual(NO_AUTHORITY_KEYS)
    }
  })

  it('a malformed plugin row is fenced as well', async () => {
    for (const userId of [MEMBER_B, ADMIN]) {
      const fenced = await resolveSheetCapabilitiesForUser(query, BROKEN, userId, ORG_B)
      expectNoCapability(fenced.capabilities as unknown as Record<string, unknown>, userId)
      expect(fenced.isAdminRole).toBe(false)
      expect(fenced.permissions).toEqual([])
    }
  })

  it('sheets that are not mirrors are untouched; a client-id sheet costs no statement', async () => {
    for (const userId of [MEMBER_A, ADMIN]) {
      for (const sheetId of NOT_MIRRORS) {
        setSwitch(undefined)
        const unfenced = await resolveSheetCapabilitiesForUser(query, sheetId, userId)
        setSwitch('true')
        statements = []
        const fenced = await resolveSheetCapabilitiesForUser(query, sheetId, userId)
        expect(fenced, sheetId).toEqual(unfenced)
        expect(fenced.capabilities.canRead, sheetId).toBe(true)
        expect(fenced.isAdminRole, sheetId).toBe(userId === ADMIN)
        expect(mirrorReads(), sheetId).toHaveLength(sheetId === PLAIN ? 0 : 1)
      }
    }
  })
})

describe('B6 gate 6 — the transaction-bound resolver has no session either: a mirror answers "no authority" for everyone', () => {
  const NO_AUTHORITY_KEYS = ['capabilities', 'isAdminRole', 'permissions']
  const SHEET_STAGES = ['admin_role', 'permission_codes', 'sheet_scope', 'sheet_cap_eval']

  beforeEach(() => {
    // The dual target gate also asks for base read, which is a code of its own.
    for (const userId of [MEMBER_A, MEMBER_B]) rbacState.perms[userId] = [...MEMBER_PERMS, 'multitable:base:read']
  })

  async function onQuery(sheetId: string, userId: string, precomputed?: { isAdminRole: boolean; permissions: string[] }) {
    const transcript: string[] = []
    const resolved = await resolveSheetCapabilitiesForUserOnQuery(query, sheetId, userId, transcript, precomputed)
    return { resolved, transcript }
  }

  it('the owning organization\'s own member and an administrator get no authority; the stages are unchanged', async () => {
    for (const userId of [MEMBER_B, ADMIN]) {
      setSwitch(undefined)
      const unfenced = await onQuery(MIRROR_B, userId)
      expect(unfenced.resolved.capabilities.canRead, userId).toBe(true)
      expect(unfenced.resolved.capabilities.canEditRecord, userId).toBe(true)
      expect(unfenced.resolved.isAdminRole, userId).toBe(userId === ADMIN)
      expect(unfenced.transcript).toEqual(SHEET_STAGES)
      setSwitch('true')
      statements = []

      const fenced = await onQuery(MIRROR_B, userId)
      expectNoCapability(fenced.resolved.capabilities as unknown as Record<string, unknown>, userId)
      expect(fenced.resolved.isAdminRole, userId).toBe(false)
      expect(fenced.resolved.permissions, userId).toEqual([])
      expect(Object.keys(fenced.resolved).sort(), userId).toEqual(NO_AUTHORITY_KEYS)
      // No new stage, no skipped stage.
      expect(fenced.transcript, userId).toEqual(SHEET_STAGES)
      expect(mirrorReads(), userId).toHaveLength(1)
      expect(mirrorReads()[0].params[0], userId).toEqual([MIRROR_B])
    }
  })

  it('keys the fence on the trimmed sheet id, as every earlier stage of the resolver does: a padded id is the same mirror', async () => {
    for (const padded of [` ${MIRROR_B}`, `${MIRROR_B} `, `\t${MIRROR_B}\n`]) {
      for (const userId of [MEMBER_B, ADMIN]) {
        const label = `${JSON.stringify(padded)} ${userId}`
        // Control: without the fence the resolver answers for the padded id exactly as for the sheet itself, so
        // a fence that looked up the id as given would leave this spelling of the mirror open.
        setSwitch(undefined)
        const unfenced = await onQuery(padded, userId)
        expect(unfenced.resolved, label).toEqual((await onQuery(MIRROR_B, userId)).resolved)
        expect(unfenced.resolved.capabilities.canRead, label).toBe(true)
        expect(unfenced.resolved.capabilities.canEditRecord, label).toBe(true)
        setSwitch('true')
        statements = []

        const fenced = await onQuery(padded, userId)
        expectNoCapability(fenced.resolved.capabilities as unknown as Record<string, unknown>, label)
        expect(fenced.resolved.isAdminRole, label).toBe(false)
        expect(fenced.resolved.permissions, label).toEqual([])
        expect(Object.keys(fenced.resolved).sort(), label).toEqual(NO_AUTHORITY_KEYS)
        expect(fenced.transcript, label).toEqual(SHEET_STAGES)
        // The registry is asked once, about the trimmed id.
        expect(mirrorReads(), label).toHaveLength(1)
        expect(mirrorReads()[0].params[0], label).toEqual([MIRROR_B])
      }
    }
    // The dual target gate trims the id before it calls the resolver; the padded id is refused there as well.
    const target = await resolveRecordLinkTargetAuthOnQuery(query, { userId: ADMIN, baseId: BASE, sheetId: ` ${MIRROR_B} ` })
    expect(target).toMatchObject({ ok: false, membershipOk: true, baseReadable: true, sheetReadable: false, isAdminRole: false })
  })

  it('facts handed in by the dual gate do not open a mirror, and a malformed plugin row is fenced as well', async () => {
    const handedIn = await onQuery(MIRROR_B, ADMIN, { isAdminRole: true, permissions: ['multitable:admin'] })
    expectNoCapability(handedIn.resolved.capabilities as unknown as Record<string, unknown>, 'handed in')
    expect(handedIn.resolved.isAdminRole).toBe(false)
    expect(handedIn.resolved.permissions).toEqual([])
    for (const userId of [MEMBER_B, ADMIN]) {
      const broken = await onQuery(BROKEN, userId)
      expectNoCapability(broken.resolved.capabilities as unknown as Record<string, unknown>, userId)
      expect(broken.resolved.isAdminRole, userId).toBe(false)
    }
  })

  it('the dual target gate refuses an administrator on a mirror, with its stage list unchanged', async () => {
    const target = { userId: ADMIN, baseId: BASE, sheetId: MIRROR_B }
    setSwitch(undefined)
    const unfenced = await resolveRecordLinkTargetAuthOnQuery(query, target)
    expect(unfenced).toMatchObject({ ok: true, membershipOk: true, baseReadable: true, sheetReadable: true, isAdminRole: true })
    expect(unfenced.stages).toEqual([...RECORD_LINK_TARGET_AUTH_STAGES])
    setSwitch('true')

    const fenced = await resolveRecordLinkTargetAuthOnQuery(query, target)
    expect(fenced).toMatchObject({ ok: false, membershipOk: true, baseReadable: true, sheetReadable: false, isAdminRole: false })
    expect(fenced.capabilities.canRead).toBe(false)
    expect(fenced.stages).toEqual([...RECORD_LINK_TARGET_AUTH_STAGES])

    // The owning organization's member is refused the same way: this path has no session to compare.
    const memberTarget = { userId: MEMBER_B, baseId: BASE, sheetId: MIRROR_B }
    setSwitch(undefined)
    expect((await resolveRecordLinkTargetAuthOnQuery(query, memberTarget)).ok).toBe(true)
    setSwitch('true')
    expect(await resolveRecordLinkTargetAuthOnQuery(query, memberTarget)).toMatchObject({ ok: false, sheetReadable: false })
  })

  it('the record-link read probe behind the adapter refuses an administrator on a mirror', async () => {
    const probe = (sheetId: string) => probeRecordLinkReadableForUser(query, { userId: ADMIN, baseId: BASE, sheetId, recordId: RECORD })
    setSwitch(undefined)
    expect(await probe(MIRROR_B)).toBe(true)
    setSwitch('true')
    expect(await probe(MIRROR_B)).toBe(false)
    expect(await probe(BROKEN)).toBe(false)
    // Not a mirror: the administrator still passes under enforcement.
    for (const sheetId of NOT_MIRRORS) expect(await probe(sheetId), sheetId).toBe(true)
  })

  it('sheets that are not mirrors are untouched; a client-id sheet costs no statement', async () => {
    for (const userId of [MEMBER_A, ADMIN]) {
      for (const sheetId of NOT_MIRRORS) {
        setSwitch(undefined)
        const unfenced = await onQuery(sheetId, userId)
        setSwitch('true')
        statements = []
        const fenced = await onQuery(sheetId, userId)
        expect(fenced, sheetId).toEqual(unfenced)
        expect(fenced.resolved.capabilities.canRead, sheetId).toBe(true)
        expect(mirrorReads(), sheetId).toHaveLength(sheetId === PLAIN ? 0 : 1)
        expect((await resolveRecordLinkTargetAuthOnQuery(query, { userId, baseId: BASE, sheetId })).ok, sheetId).toBe(true)
      }
    }
  })
})

describe('B7 gates 1 and 3 — composed with the assignment-result storage filter, which runs first', () => {
  // The storage id shape (assignment-results-identity-protection.ts) and the mirror id shape are disjoint, so the
  // two filters never decide the same id. What these cases pin is the ORDER: the mirror fence reads the rows the
  // storage filter left, so neither the fence nor the admin return after it can hand a storage id back.
  const STORAGE = `sht_el_res_${'a'.repeat(32)}`
  const MIXED = [STORAGE, MIRROR_A, MIRROR_B, PLAIN]
  const listed = async (access: ResolvedRequestAccess, ids: string[]) =>
    (await filterReadableSheetRowsForAccess(query, ids.map((id) => ({ id })), access)).map((row) => row.id)
  const readable = async (access: ResolvedRequestAccess, ids: string[]) =>
    [...(await resolveReadableSheetIds(undefined, query, ids, access))].sort()

  it('gate 1: the storage row and the other organization\'s mirror leave, for an admin and for a member', async () => {
    expect(await listed(admin(ORG_A), MIXED)).toEqual([MIRROR_A, PLAIN])
    // An admin costs the registry read and nothing else; the read is about the mirror ids only.
    expect(statements).toHaveLength(1)
    expect(mirrorReads()[0].params[0]).toEqual([MIRROR_A, MIRROR_B].sort())
    statements = []
    expect(await listed(member(MEMBER_A, ORG_A), MIXED)).toEqual([MIRROR_A, PLAIN])
    expect(mirrorReads()).toHaveLength(1)
    expect(mirrorReads()[0].params[0]).toEqual([MIRROR_A, MIRROR_B].sort())
  })

  it('gate 1: a storage-only listing is empty and issues no statement', async () => {
    expect(await listed(admin(ORG_A), [STORAGE])).toEqual([])
    expect(await listed(member(MEMBER_A, ORG_A), [STORAGE])).toEqual([])
    expect(statements).toHaveLength(0)
  })

  it('gate 3: a storage id, padded or not, and the other organization\'s mirror leave, for an admin and for a member', async () => {
    const ids = [`  ${STORAGE} `, ...MIXED]
    expect(await readable(admin(ORG_A), ids)).toEqual([MIRROR_A, PLAIN].sort())
    expect(mirrorReads()).toHaveLength(1)
    expect(mirrorReads()[0].params[0]).toEqual([MIRROR_A, MIRROR_B].sort())
    statements = []
    expect(await readable(member(MEMBER_A, ORG_A), ids)).toEqual([MIRROR_A, PLAIN].sort())
    expect(mirrorReads()[0].params[0]).toEqual([MIRROR_A, MIRROR_B].sort())
  })

  it('control: with the switch off the storage id still leaves and every mirror stays, with no registry read', async () => {
    setSwitch(undefined)
    expect(await listed(admin(ORG_A), MIXED)).toEqual([MIRROR_A, MIRROR_B, PLAIN])
    expect(statements).toHaveLength(0)
    expect(await listed(member(MEMBER_A, ORG_A), MIXED)).toEqual([MIRROR_A, MIRROR_B, PLAIN])
    expect(await readable(admin(ORG_A), [`  ${STORAGE} `, ...MIXED])).toEqual([MIRROR_A, MIRROR_B, PLAIN].sort())
    expect(mirrorReads()).toHaveLength(0)
  })
})
