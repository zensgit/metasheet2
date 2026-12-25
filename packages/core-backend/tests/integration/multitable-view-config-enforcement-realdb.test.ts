/**
 * View configuration enforcement — REAL DB, real router (owner decision 2026-12-24).
 * Model note: docs/development/multitable-d3d2-scope-lock-20260525.md (dated note under §0).
 *
 * Before: `deriveViewPermissions` annotated `canConfigure=false` for a 'read' grant on a view, but every route
 * below checked only the sheet-level `canManageViews`, so a read grantee could rewrite the view's shared filter,
 * delete the view, or grant itself write. Now one helper (`canConfigureSharedViewForAccess`) decides:
 *   - a view WITHOUT grants: `canManageViews` (unchanged);
 *   - a view WITH grants: `canManageViews` AND a write/admin grant — except a platform administrator and an actor
 *     who manages the sheet's access, who always pass (so a view cannot be locked for everyone).
 *
 * Actors (all but V hold sheet-level view management, so every 403 below is the NEW per-view gate):
 *   R  global read+write, 'read' on the view          → 403
 *   W  global read+write, 'write' on the view         → allowed (unchanged; delete and grants included)
 *   A  global read+write, 'admin' on the view         → allowed
 *   G  global read+write, 'write' via a member group  → allowed
 *   N  global read+write, no grant on the view        → 403
 *   S  no global code, `spreadsheet:admin` on sheet   → allowed (manages the sheet's access)
 *   P  platform admin, no grant                       → allowed
 *   V  global read only, 'write' on the view          → 403 (the sheet-level floor is not widened)
 *
 * Every refused write is also checked for zero effect in the database. Runs only with DATABASE_URL, in the
 * `Run multitable real-DB integration` step of plugin-tests.yml.
 */
import express, { type Express } from 'express'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import { univerMetaRouter } from '../../src/routes/univer-meta'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)

const TS = Date.now()
const BASE_ID = `base_vce_${TS}`
const SHEET_ID = `sheet_vce_${TS}`
const FLD = `fld_vce_${TS}`
const VIEW_GRANTED = `view_vce_granted_${TS}`
const VIEW_OPEN = `view_vce_open_${TS}`
const VIEW_SPARE = `view_vce_spare_${TS}`
const GROUP_ID = `ce000000-0000-4000-8000-${String(TS).slice(-12).padStart(12, '0')}`

type Actor = 'R' | 'W' | 'A' | 'G' | 'N' | 'S' | 'P' | 'V'
const uid = (actor: Actor) => `u_vce_${actor.toLowerCase()}_${TS}`
const MANAGE = ['multitable:read', 'multitable:write']
const USER: Record<Actor, { id: string; roles: string[]; perms: string[] }> = {
  R: { id: uid('R'), roles: ['member'], perms: MANAGE },
  W: { id: uid('W'), roles: ['member'], perms: MANAGE },
  A: { id: uid('A'), roles: ['member'], perms: MANAGE },
  G: { id: uid('G'), roles: ['member'], perms: MANAGE },
  N: { id: uid('N'), roles: ['member'], perms: MANAGE },
  S: { id: uid('S'), roles: ['member'], perms: [] },
  P: { id: uid('P'), roles: ['admin'], perms: [] },
  V: { id: uid('V'), roles: ['member'], perms: ['multitable:read'] },
}
const ALLOWED: Actor[] = ['W', 'A', 'G', 'S', 'P']
const REFUSED: Actor[] = ['R', 'N', 'V']
const FORBIDDEN_BODY = { ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } }
const STORED_FILTER = { conjunction: 'and', conditions: [{ fieldId: FLD, operator: 'is', value: 'stored' }] }

let currentActor: Actor = 'P'
let app: Express
const as = (actor: Actor) => { currentActor = actor; return request(app) }

async function seedViews(): Promise<void> {
  await q('DELETE FROM meta_view_permissions WHERE view_id = ANY($1::text[])', [[VIEW_GRANTED, VIEW_OPEN, VIEW_SPARE]])
  await q('DELETE FROM meta_views WHERE sheet_id = $1', [SHEET_ID])
  for (const [id, type] of [[VIEW_GRANTED, 'form'], [VIEW_OPEN, 'grid'], [VIEW_SPARE, 'grid']] as const) {
    await q(
      'INSERT INTO meta_views (id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$6::jsonb,$7::jsonb,$6::jsonb)',
      [id, SHEET_ID, 'stored name', type, JSON.stringify(STORED_FILTER), '{}', '[]'],
    )
  }
  const grant = (subjectType: string, subjectId: string, permission: string) =>
    q('INSERT INTO meta_view_permissions (view_id, subject_type, subject_id, permission) VALUES ($1,$2,$3,$4)', [VIEW_GRANTED, subjectType, subjectId, permission])
  await grant('user', USER.R.id, 'read')
  await grant('user', USER.W.id, 'write')
  await grant('user', USER.A.id, 'admin')
  await grant('user', USER.V.id, 'write')
  await grant('member-group', GROUP_ID, 'write')
}

async function storedView(viewId: string): Promise<{ name: string; filter: unknown; config: Record<string, unknown> } | null> {
  const row = (await q('SELECT name, filter_info, config FROM meta_views WHERE id = $1', [viewId])).rows[0] as
    { name: string; filter_info: unknown; config: Record<string, unknown> } | undefined
  return row ? { name: row.name, filter: row.filter_info, config: row.config ?? {} } : null
}
const grantOf = async (viewId: string, userId: string): Promise<string | null> =>
  ((await q("SELECT permission FROM meta_view_permissions WHERE view_id = $1 AND subject_type = 'user' AND subject_id = $2", [viewId, userId])).rows[0] as { permission?: string } | undefined)?.permission ?? null

describeIfDatabase('multitable view configuration enforcement (owner decision 2026-12-24, real DB)', () => {
  beforeAll(async () => {
    app = express()
    app.use(express.json())
    app.use((req, _res, next) => { ;(req as any).user = USER[currentActor]; next() })
    app.use('/api/multitable', univerMetaRouter())

    for (const actor of Object.keys(USER) as Actor[]) {
      await q('INSERT INTO users (id, email, name, password_hash) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING', [USER[actor].id, `${USER[actor].id}@t.local`, `VCE ${actor}`, 'x'])
    }
    await q('INSERT INTO platform_member_groups (id, name) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [GROUP_ID, 'VCE Group'])
    await q('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [GROUP_ID, USER.G.id])
    await q('INSERT INTO meta_bases (id, name) VALUES ($1,$2)', [BASE_ID, 'VCE Base'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [SHEET_ID, BASE_ID, 'VCE Sheet'])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD, SHEET_ID, 'Name', 'string', '{}', 1])
    await q('INSERT INTO spreadsheet_permissions (sheet_id, subject_type, subject_id, perm_code) VALUES ($1,$2,$3,$4)', [SHEET_ID, 'user', USER.S.id, 'spreadsheet:admin'])
  })

  beforeEach(seedViews)

  afterAll(async () => {
    await q('DELETE FROM meta_view_permissions WHERE view_id = ANY($1::text[])', [[VIEW_GRANTED, VIEW_OPEN, VIEW_SPARE]]).catch(() => {})
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM spreadsheet_permissions WHERE sheet_id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM meta_views WHERE sheet_id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM meta_fields WHERE sheet_id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE_ID]).catch(() => {})
    await q('DELETE FROM platform_member_group_members WHERE group_id = $1', [GROUP_ID]).catch(() => {})
    await q('DELETE FROM platform_member_groups WHERE id = $1', [GROUP_ID]).catch(() => {})
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [(Object.keys(USER) as Actor[]).map((actor) => USER[actor].id)]).catch(() => {})
  })

  test('sentinel: DATABASE_URL set (real DB run, not skipped)', () => {
    expect(process.env.DATABASE_URL).toBeTruthy()
  })

  describe('PATCH /views/:viewId', () => {
    for (const actor of REFUSED) {
      test(`${actor}: 403, stored view unchanged`, async () => {
        const res = await as(actor).patch(`/api/multitable/views/${VIEW_GRANTED}`).send({ name: 'changed', filterInfo: {}, sortInfo: { rules: [{ fieldId: FLD, desc: true }] } })
        expect(res.status).toBe(403)
        expect(res.body).toEqual(FORBIDDEN_BODY)
        expect(await storedView(VIEW_GRANTED)).toEqual({ name: 'stored name', filter: STORED_FILTER, config: {} })
      })
    }
    for (const actor of ALLOWED) {
      test(`${actor}: 200, saved`, async () => {
        const res = await as(actor).patch(`/api/multitable/views/${VIEW_GRANTED}`).send({ name: `by ${actor}` })
        expect(res.status).toBe(200)
        expect((await storedView(VIEW_GRANTED))?.name).toBe(`by ${actor}`)
      })
    }
    test('a view without grants is unchanged: R and N (sheet-level view managers) save, V is refused as before', async () => {
      expect((await as('R').patch(`/api/multitable/views/${VIEW_OPEN}`).send({ name: 'by R' })).status).toBe(200)
      expect((await as('N').patch(`/api/multitable/views/${VIEW_OPEN}`).send({ name: 'by N' })).status).toBe(200)
      expect((await as('V').patch(`/api/multitable/views/${VIEW_OPEN}`).send({ name: 'by V' })).status).toBe(403)
      expect((await storedView(VIEW_OPEN))?.name).toBe('by N')
    })
  })

  describe('DELETE /views/:viewId', () => {
    for (const actor of REFUSED) {
      test(`${actor}: 403, view kept`, async () => {
        const res = await as(actor).delete(`/api/multitable/views/${VIEW_GRANTED}`)
        expect(res.status).toBe(403)
        expect(res.body).toEqual(FORBIDDEN_BODY)
        expect(await storedView(VIEW_GRANTED)).not.toBeNull()
      })
    }
    for (const actor of ALLOWED) {
      test(`${actor}: 200, view deleted`, async () => {
        expect((await as(actor).delete(`/api/multitable/views/${VIEW_GRANTED}`)).status).toBe(200)
        expect(await storedView(VIEW_GRANTED)).toBeNull()
      })
    }
    test('a view without grants is unchanged: N deletes it', async () => {
      expect((await as('N').delete(`/api/multitable/views/${VIEW_OPEN}`)).status).toBe(200)
      expect(await storedView(VIEW_OPEN)).toBeNull()
    })
  })

  describe('PUT /views/:viewId/permissions/:subjectType/:subjectId', () => {
    test('R cannot grant itself write (the reported escalation)', async () => {
      const res = await as('R').put(`/api/multitable/views/${VIEW_GRANTED}/permissions/user/${USER.R.id}`).send({ permission: 'write' })
      expect(res.status).toBe(403)
      expect(res.body).toEqual(FORBIDDEN_BODY)
      expect(await grantOf(VIEW_GRANTED, USER.R.id)).toBe('read')
    })
    for (const actor of ['N', 'V'] as Actor[]) {
      test(`${actor}: 403, no grant written`, async () => {
        const res = await as(actor).put(`/api/multitable/views/${VIEW_GRANTED}/permissions/user/${USER.N.id}`).send({ permission: 'admin' })
        expect(res.status).toBe(403)
        expect(await grantOf(VIEW_GRANTED, USER.N.id)).toBeNull()
      })
    }
    for (const actor of ALLOWED) {
      test(`${actor}: 200, grant written`, async () => {
        const res = await as(actor).put(`/api/multitable/views/${VIEW_GRANTED}/permissions/user/${USER.N.id}`).send({ permission: 'read' })
        expect(res.status).toBe(200)
        expect(await grantOf(VIEW_GRANTED, USER.N.id)).toBe('read')
      })
    }
    test('a view without grants is unchanged: N writes its first grant; after that N itself is held to it', async () => {
      expect((await as('N').put(`/api/multitable/views/${VIEW_OPEN}/permissions/user/${USER.R.id}`).send({ permission: 'read' })).status).toBe(200)
      expect((await as('N').patch(`/api/multitable/views/${VIEW_OPEN}`).send({ name: 'by N' })).status).toBe(403)
      // …and the two administrators can still reach the view, so it is never locked for everyone.
      expect((await as('S').patch(`/api/multitable/views/${VIEW_OPEN}`).send({ name: 'by S' })).status).toBe(200)
      expect((await as('P').put(`/api/multitable/views/${VIEW_OPEN}/permissions/user/${USER.R.id}`).send({ permission: 'none' })).status).toBe(200)
      expect((await as('N').patch(`/api/multitable/views/${VIEW_OPEN}`).send({ name: 'by N again' })).status).toBe(200)
    })
  })

  describe('form share settings (stored in the view config)', () => {
    for (const actor of REFUSED) {
      test(`${actor}: PATCH form-share and regenerate are 403, config unchanged`, async () => {
        const patch = await as(actor).patch(`/api/multitable/sheets/${SHEET_ID}/views/${VIEW_GRANTED}/form-share`).send({ enabled: true })
        const regenerate = await as(actor).post(`/api/multitable/sheets/${SHEET_ID}/views/${VIEW_GRANTED}/form-share/regenerate`).send({})
        expect([patch.status, regenerate.status]).toEqual([403, 403])
        expect(patch.body).toEqual(FORBIDDEN_BODY)
        expect((await storedView(VIEW_GRANTED))?.config).toEqual({})
      })
    }
    for (const actor of ['W', 'S', 'P'] as Actor[]) {
      test(`${actor}: PATCH form-share and regenerate are 200`, async () => {
        expect((await as(actor).patch(`/api/multitable/sheets/${SHEET_ID}/views/${VIEW_GRANTED}/form-share`).send({ enabled: true })).status).toBe(200)
        const token = ((await storedView(VIEW_GRANTED))?.config.publicForm as { publicToken?: string } | undefined)?.publicToken
        expect(token).toBeTruthy()
        expect((await as(actor).post(`/api/multitable/sheets/${SHEET_ID}/views/${VIEW_GRANTED}/form-share/regenerate`).send({})).status).toBe(200)
        expect(((await storedView(VIEW_GRANTED))?.config.publicForm as { publicToken?: string }).publicToken).not.toBe(token)
      })
    }
  })

  describe('config history restore of a view revision', () => {
    async function recordedRevisionId(): Promise<string> {
      expect((await as('P').patch(`/api/multitable/views/${VIEW_GRANTED}`).send({ name: 'renamed by admin' })).status).toBe(200)
      const row = (await q(
        "SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = 'view' AND entity_id = $2 AND action = 'update' ORDER BY created_at DESC, id DESC LIMIT 1",
        [SHEET_ID, VIEW_GRANTED],
      )).rows[0] as { id: string }
      return String(row.id)
    }
    for (const actor of REFUSED) {
      test(`${actor}: preview and execute are 403, view not reverted`, async () => {
        const revisionId = await recordedRevisionId()
        const preview = await as(actor).post(`/api/multitable/sheets/${SHEET_ID}/config-restore-preview`).send({ revisionId })
        const execute = await as(actor).post(`/api/multitable/sheets/${SHEET_ID}/config-restore-execute`).send({ revisionId, previewToken: 'not-a-token' })
        expect([preview.status, execute.status]).toEqual([403, 403])
        expect(preview.body).toEqual(FORBIDDEN_BODY)
        expect((await storedView(VIEW_GRANTED))?.name).toBe('renamed by admin')
      })
    }
    for (const actor of ['W', 'S'] as Actor[]) {
      test(`${actor}: preview then execute reverts the view`, async () => {
        const revisionId = await recordedRevisionId()
        const preview = await as(actor).post(`/api/multitable/sheets/${SHEET_ID}/config-restore-preview`).send({ revisionId })
        expect(preview.status).toBe(200)
        const execute = await as(actor).post(`/api/multitable/sheets/${SHEET_ID}/config-restore-execute`).send({ revisionId, previewToken: preview.body.data.previewToken })
        expect(execute.status).toBe(200)
        expect((await storedView(VIEW_GRANTED))?.name).toBe('stored name')
      })
    }
    test('a revision of another view (no grants) is unchanged: N previews it', async () => {
      expect((await as('P').patch(`/api/multitable/views/${VIEW_OPEN}`).send({ name: 'renamed' })).status).toBe(200)
      const revisionId = String(((await q(
        "SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = 'view' AND entity_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1",
        [SHEET_ID, VIEW_OPEN],
      )).rows[0] as { id: string }).id)
      expect((await as('N').post(`/api/multitable/sheets/${SHEET_ID}/config-restore-preview`).send({ revisionId })).status).toBe(200)
    })
  })

  describe('the annotation agrees with the decision; canAccess and reading are unchanged', () => {
    const annotation = async (actor: Actor) => {
      const res = await as(actor).get(`/api/multitable/view?sheetId=${SHEET_ID}&viewId=${VIEW_GRANTED}`)
      return { status: res.status, ...(res.body?.data?.meta?.permissions?.viewPermissions?.[VIEW_GRANTED] ?? {}) }
    }
    test('GET /view', async () => {
      expect(await annotation('R')).toEqual({ status: 200, canAccess: true, canConfigure: false, canDelete: false })
      // A write grantee: annotated canDelete=false, yet DELETE is allowed for it as before (not tightened here).
      expect(await annotation('W')).toEqual({ status: 200, canAccess: true, canConfigure: true, canDelete: false })
      expect(await annotation('A')).toEqual({ status: 200, canAccess: true, canConfigure: true, canDelete: true })
      expect(await annotation('N')).toEqual({ status: 200, canAccess: false, canConfigure: false, canDelete: false })
      // The two administrators without a grant of their own: configure/delete follow the server, canAccess as before.
      expect(await annotation('S')).toEqual({ status: 200, canAccess: false, canConfigure: true, canDelete: true })
      expect(await annotation('P')).toEqual({ status: 200, canAccess: false, canConfigure: true, canDelete: true })
    })
    test('GET /context lists the same annotation for every view', async () => {
      const res = await as('R').get(`/api/multitable/context?sheetId=${SHEET_ID}`)
      expect(res.status).toBe(200)
      expect(res.body.data.viewPermissions[VIEW_GRANTED]).toEqual({ canAccess: true, canConfigure: false, canDelete: false })
      expect(res.body.data.viewPermissions[VIEW_OPEN]).toEqual({ canAccess: true, canConfigure: true, canDelete: true })
      const admin = await as('P').get(`/api/multitable/context?sheetId=${SHEET_ID}`)
      expect(admin.body.data.viewPermissions[VIEW_GRANTED]).toEqual({ canAccess: false, canConfigure: true, canDelete: true })
    })
    test('creating a view is unchanged: R creates one on the same sheet', async () => {
      const res = await as('R').post('/api/multitable/views').send({ sheetId: SHEET_ID, name: 'made by R', type: 'grid' })
      expect(res.status).toBe(201)
    })
  })
})
