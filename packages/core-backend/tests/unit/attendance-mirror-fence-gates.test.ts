/**
 * AOI-13 (attendance org isolation) — the mirror read fence at the host's sheet-read gates.
 *
 * With the enforcement switch on, a sheet the registry attributes to the attendance plugin is readable only for an
 * access whose session organization equals the organization in the mirror's project id. There is NO administrator
 * exception, so every gate gets an administrator actor of its own:
 *
 *   B1  gate 1, the listing filter (`filterReadableSheetRowsForAccess`): the fence runs before the admin return.
 *   B2  gate 2, the request-keyed resolver (`resolveSheetCapabilitiesForAccess`): every capability is cleared.
 *   B3  gate 3, the readable-id resolver (`resolveReadableSheetIds`): the fence runs before the admin return and the
 *       e-learning loop cannot add a fenced id back.
 *   B4  gate 4, the user-keyed resolver (`resolveSheetCapabilitiesForUser`): it has no session, so a mirror answers
 *       "no authority" for everyone, the tenant argument is ignored, and the answer carries no admin flag.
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

import type { ResolvedRequestAccess } from '../../src/multitable/access'
import { deriveAttendanceMirrorSheetId } from '../../src/multitable/attendance-mirror-access'
import {
  filterReadableSheetRowsForAccess,
  resolveReadableSheetIds,
  resolveSheetCapabilitiesForAccess,
} from '../../src/multitable/permission-service'
import { resolveSheetCapabilitiesForUser } from '../../src/multitable/sheet-capabilities'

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
    return rows(ALL.includes(String(params[0])) || params[0] === MIRROR_B_CATALOG ? [{ deleted_at: null }] : [])
  }
  if (sql.includes(REGISTRY_TABLE)) {
    const asked = (params[0] as string[]) ?? []
    // As the database would: the plugin name filters only when the statement binds it.
    const bindsPlugin = /plugin_name = \$2/.test(sql)
    return rows(REGISTRY
      .filter((row) => asked.includes(row.sheet_id) && (!bindsPlugin || row.plugin_name === params[1]))
      .map(({ plugin_name: _pluginName, ...row }) => row))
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
    expect(await filterReadableSheetRowsForAccess(query, input, admin(ORG_A))).toBe(input)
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

describe('B3 gate 3 — the readable-id resolver fences mirrors before its admin return', () => {
  const readable = async (access: ResolvedRequestAccess, ids: string[] = ALL) =>
    [...(await resolveReadableSheetIds(undefined, query, ids, access))]

  it('keeps a mirror only for its own organization: members', async () => {
    expect(await readable(member(MEMBER_B, ORG_B))).toEqual([MIRROR_B, ...NOT_MIRRORS])
    expect(await readable(member(MEMBER_A, ORG_A))).toEqual([MIRROR_A, ...NOT_MIRRORS])
    expect(await readable(member(MEMBER_B))).toEqual(NOT_MIRRORS)
    expect(await readable(member(MEMBER_A, ORG_A), [MIRROR_B, BROKEN])).toEqual([])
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
