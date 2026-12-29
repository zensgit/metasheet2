import type { Request } from 'express'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { deriveCapabilities, resolveRequestAccess } from '../../src/multitable/access'
import {
  filterReadableSheetRowsForAccess, resolveBaseReadable, resolveBaseWritable, resolveCopyTargetWritable,
  resolveReadableSheetIds, resolveSheetCapabilitiesForAccess, resolveSheetReadableCapabilities,
} from '../../src/multitable/permission-service'
import { resolveSheetCapabilitiesForUser } from '../../src/multitable/sheet-capabilities'
import { assertSheetLive, isSheetLive, loadSheetLiveness, loadSheetLivenessBatch } from '../../src/multitable/sheet-liveness'
import { actingForSheet } from '../../src/org/object-org'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'

vi.mock('../../src/org/multi-org-mode', () => ({ isMultiOrgStrict: () => true }))

// RBAC reads through db/pg, including when the resolver receives an explicit query function.
let db: Pool
function query(sql: string, params?: unknown[]) {
  return db.query(sql, params)
}
vi.mock('../../src/db/pg', () => ({ query, pool: { query } }))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('The multitable organization tests require DATABASE_URL')

const actors = [
  { userId: 'member-a', org: 'default', admin: false, visible: ['sheet-a'] },
  { userId: 'admin-a', org: 'default', admin: true, visible: ['sheet-a'] },
  { userId: 'no-org', org: undefined, admin: false, visible: [] },
  { userId: 'member-b', org: 'org-b', admin: false, visible: ['sheet-b'] },
]

describe.skipIf(!baseUrl)('multitable resolvers with two organizations', () => {
  let scratch: MigratedScratchDatabase | undefined

  beforeAll(async () => {
    vi.stubEnv('RBAC_BYPASS', 'false')
    scratch = await createMigratedScratchDatabase(baseUrl!, 'mt_resolvers')
    db = new Pool({ connectionString: scratch.url })
    await query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('org-b', 'backfill', 'test')`)
    await query(`INSERT INTO meta_bases (id, name, org_id, owner_id) VALUES
      ('base-a', 'A', 'default', 'member-a'), ('base-b', 'B', 'org-b', 'member-b')`)
    await query(`INSERT INTO meta_sheets (id, name, base_id, deleted_at) VALUES
      ('sheet-a', 'A', 'base-a', NULL), ('sheet-b', 'B', 'base-b', NULL),
      ('deleted-b', 'Deleted', 'base-b', now()), ('unbound', 'Unbound', NULL, NULL)`)
    await query(`INSERT INTO permissions (code, name) VALUES ('multitable:base:admin', 'Base admin') ON CONFLICT DO NOTHING`)
    await query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT DO NOTHING`)
    for (const { userId, org, admin } of actors) {
      await query(`INSERT INTO users (id, email, name, password_hash, is_active, activation_status)
        VALUES ($1, $1, $1, 'x', true, 'activated')`, [userId])
      if (org) await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, org])
      if (admin) await query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [userId])
      // The same authority on both sides makes the organization the deciding factor.
      await query("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'multitable:base:admin')", [userId])
      await query(`INSERT INTO spreadsheet_permissions (sheet_id, user_id, subject_type, subject_id, perm_code)
        SELECT id, $1, 'user', $1, 'spreadsheet:write' FROM meta_sheets WHERE id IN ('sheet-a', 'sheet-b', 'unbound')`, [userId])
    }
  }, 300_000)

  afterAll(async () => {
    vi.unstubAllEnvs()
    await db?.end()
    await scratch?.drop()
  }, 60_000)

  it.each(actors)('confines grants, ownership and administration for $userId', async ({ userId, org, admin, visible }) => {
    const req = { authenticatedTenantId: org, user: { id: userId, role: admin ? 'admin' : 'user', perms: ['multitable:base:admin'] } } as Request
    const access = await resolveRequestAccess(req)
    const rows = [{ id: 'sheet-a' }, { id: 'sheet-b' }, { id: 'unbound' }]
    expect(await filterReadableSheetRowsForAccess(query, rows, access)).toEqual(visible.map(id => ({ id })))
    expect(await resolveReadableSheetIds(req, query, rows.map(row => row.id))).toEqual(new Set(visible))

    for (const suffix of ['a', 'b']) {
      const sheet = `sheet-${suffix}`
      const base = `base-${suffix}`
      const inside = visible.includes(sheet)
      const resolved = await resolveSheetReadableCapabilities(req, query, sheet)
      const forUser = await resolveSheetCapabilitiesForUser(query, sheet, userId, org)
      expect(resolved.sheetLiveness).toBe(inside ? 'live' : 'absent')
      expect(resolved.capabilities.canEditRecord).toBe(inside)
      expect(forUser.capabilities.canEditRecord).toBe(inside)
      expect(forUser.isAdminRole).toBe(inside && admin)
      if (!inside) {
        expect(resolved.capabilities).toEqual(deriveCapabilities([], false))
        expect(resolved.sheetScope).toBeUndefined()
        expect(forUser).toEqual({ capabilities: deriveCapabilities([], false), permissions: [], isAdminRole: false })
      }
      expect(await resolveBaseReadable(req, query, base)).toBe(inside)
      expect(await resolveBaseWritable(userId, query, base, access)).toBe(inside)
      expect(await resolveCopyTargetWritable(access, query, base)).toBe(inside)
      expect(await isSheetLive(query, sheet, access)).toBe(inside)
    }
  })

  it('only distinguishes a deleted sheet from a missing sheet in its own organization', async () => {
    const other = { authenticatedTenantId: 'default' }
    const own = { authenticatedTenantId: 'org-b' }
    expect(await loadSheetLiveness(query, 'deleted-b', other)).toBe('absent')
    await expect(assertSheetLive(query, 'deleted-b', other)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(assertSheetLive(query, 'deleted-b', own)).rejects.toMatchObject({ code: 'SHEET_DELETED' })
    expect(await loadSheetLivenessBatch(query, ['sheet-a', 'sheet-b', 'deleted-b', 'unbound', 'missing'], own))
      .toEqual(new Map([['sheet-a', 'absent'], ['sheet-b', 'live'], ['deleted-b', 'deleted'], ['unbound', 'absent'], ['missing', 'absent']]))
  })

  it('keeps sessionless work in the organization of the starting sheet across targets', async () => {
    const acting = await actingForSheet(query, 'sheet-a')
    const access = { userId: 'member-a', isAdminRole: false, permissions: [], ...acting }
    for (const suffix of ['a', 'b']) {
      const sheet = `sheet-${suffix}`
      const allowed = suffix === 'a'
      expect((await resolveSheetCapabilitiesForAccess(query, sheet, access)).capabilities.canRead).toBe(allowed)
      expect((await resolveSheetCapabilitiesForUser(query, sheet, access.userId, undefined, acting)).capabilities.canRead).toBe(allowed)
      expect(await resolveBaseWritable(access.userId, query, `base-${suffix}`, acting)).toBe(allowed)
    }
  })
})
