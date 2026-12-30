/**
 * MO-H3 attack probes for API tokens (independent of the developer's
 * multitable-api-token-org.db.test.ts): the whole lifecycle through the real mounted
 * routes of a full server, a whitelist that goes stale when a sheet changes
 * organization, every forged organization selector at once, and the use of a genuine
 * token against both organizations' records through the real OAPI stack.
 */
import { Pool } from 'pg'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MetaSheetServer } from '../../src/index'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (load) => ({
  ...await load<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl && process.env.EXPECT_DB === '1') throw new Error('MO-H3 token attack probes require DATABASE_URL')
const suite = process.env.EXPECT_DB === '1' ? describe : describe.skip
const main = '/api/multitable/api-tokens'
const alias = '/api/multitable/tokens'

suite('MO-H3 API token cross-organization attack', () => {
  let scratch: MigratedScratchDatabase
  let db: Pool
  let server: MetaSheetServer
  let url: string
  let auth: typeof import('../../src/auth/AuthService').authService
  const tokens = new Map<string, string>()

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(databaseUrl!, 'h3tokens')
    for (const [key, value] of Object.entries({
      DATABASE_URL: scratch.url, RBAC_BYPASS: 'false', RBAC_TOKEN_TRUST: 'false', MULTI_ORG_ENABLED: 'true',
      SKIP_PLUGINS: 'true', DISABLE_EVENT_BUS: 'true', EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED: 'true',
      ENABLE_YJS_COLLAB: 'false',
    })) vi.stubEnv(key, value)
    vi.resetModules()
    const { MetaSheetServer } = await import('../../src/index')
    auth = (await import('../../src/auth/AuthService')).authService
    db = new Pool({ connectionString: scratch.url })
    await db.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('other', 'backfill', 'test');
      INSERT INTO meta_bases (id, name, org_id) VALUES ('ba', 'A', 'default'), ('bb', 'B', 'other');
      INSERT INTO meta_sheets (id, name, base_id) VALUES ('sa', 'A', 'ba'), ('sb', 'B', 'bb');
      INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ('fa', 'sa', 'A', 'string'), ('fb', 'sb', 'B', 'string');
      INSERT INTO meta_records (id, sheet_id, data, version) VALUES ('ra', 'sa', '{"fa":"first"}', 1), ('rb', 'sb', '{"fb":"second"}', 1);
      INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT DO NOTHING`)
    const users: ReadonlyArray<[string, string, string]> = [
      ['adminA', 'default', 'admin'], ['adminB', 'other', 'admin'], ['memberB', 'other', 'user'],
      ['mover', 'default', 'user'], ['colleague', 'other', 'user'],
    ]
    for (const [id, org, role] of users) {
      const permissions = ['multitable:read', 'multitable:write']
      await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, permissions, is_active, activation_status)
        VALUES ($1, $1, $2, $1, 'x', $3, $4::jsonb, true, 'activated')`, [id, `${id}@synthetic.invalid`, role, JSON.stringify(permissions)])
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, org])
      if (role === 'admin') await db.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [id])
      const row = { id, name: id, role, email: `${id}@synthetic.invalid`, permissions, created_at: new Date(), updated_at: new Date() }
      tokens.set(id, auth.createToken({ ...row, tenantId: org }))
    }
    server = new MetaSheetServer({ port: 0, host: '127.0.0.1', manageProcessSignals: false })
    await server.start()
    const address = server.getAddress()
    if (!address || typeof address === 'string') throw new Error('Server did not listen on a port')
    url = `http://127.0.0.1:${address.port}`
  }, 300_000)

  afterEach(async () => {
    mode.strict = true
    await db.query("UPDATE meta_sheets SET base_id = 'bb' WHERE id = 'sb' AND base_id IS DISTINCT FROM 'bb'")
    await db.query("UPDATE user_home_org SET org_id = 'default' WHERE user_id = 'mover' AND org_id <> 'default'")
    await db.query("UPDATE user_orgs SET is_active = true WHERE user_id = 'mover' AND org_id = 'default' AND NOT is_active")
    await db.query("DELETE FROM user_orgs WHERE user_id = 'mover' AND org_id = 'other'")
  })

  afterAll(async () => {
    try {
      await server?.stop()
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      try { await poolManager.close() } catch { /* already closed by the server */ }
    } finally {
      await db?.end()
      await scratch?.drop()
      vi.unstubAllEnvs()
    }
  }, 60_000)

  const api = () => request(url)
  const session = (id: string) => `Bearer ${tokens.get(id)}`
  const stored = async (id: string) => (await db.query(
    'SELECT org_id, revoked, base_ids, sheet_ids FROM multitable_api_tokens WHERE id = $1', [id],
  )).rows[0]
  const create = (bearer: string, body: Record<string, unknown> = {}, query = '') =>
    api().post(`${main}${query}`).set('Authorization', bearer).send({ name: 'probe', scopes: ['records:read'], ...body })
  const useRecords = (token: string, sheetId: string) =>
    api().get(`/api/multitable/records?sheetId=${sheetId}`).set('Authorization', `Bearer ${token}`)

  it('creates a token of the verified organization and keeps its lists, through the mounted routes', async () => {
    const created = await create(session('adminB'), { baseIds: [' bb ', 'bb'], sheetIds: ['sb', ' sb '] }).expect(201)
    const { token, plaintext } = created.body.data
    expect(plaintext).toMatch(/^mst_/)
    expect(await stored(token.id)).toEqual({ org_id: 'other', revoked: false, base_ids: ['bb'], sheet_ids: ['sb'] })
  })

  it('rejects both foreign lists of the whitelist at once, like an unknown id, for an administrator too', async () => {
    const bearer = session('adminB')
    const denied = await create(bearer, { name: 'probe-foreign', baseIds: ['ba', 'ba'], sheetIds: ['sa'] }).expect(404)
    expect(denied.body.error).toEqual({ code: 'NOT_FOUND', message: 'Base not found' })
    expect((await db.query("SELECT id FROM multitable_api_tokens WHERE created_by = 'adminB' AND name = 'probe-foreign'")).rows).toEqual([])
  })

  it('ignores every organization selector of the request at once and keeps the verified one', async () => {
    const created = await create(session('adminB'), { orgId: 'default', baseIds: [], sheetIds: [] }, '?orgId=default')
      .set('x-tenant-id', 'default')
      .expect(201)
    const id = created.body.data.token.id
    expect(await stored(id)).toMatchObject({ org_id: 'other' })
  })

  it('keeps the lifecycle working after the whitelisted sheet moved to the other organization, and the rotation keeps the old organization', async () => {
    const created = await create(session('adminB'), { sheetIds: ['sb'] }).expect(201)
    const id = created.body.data.token.id
    const plaintext = created.body.data.plaintext as string

    await db.query("UPDATE meta_sheets SET base_id = 'ba' WHERE id = 'sb'")
    const listed = await api().get(alias).set('Authorization', session('adminB')).expect(200)
    expect(listed.body.data.tokens.map((token: { id: string }) => token.id)).toContain(id)

    const rotated = await api().post(`${alias}/${id}/rotate`).set('Authorization', session('adminB')).expect(200)
    const next = rotated.body.data.token.id
    expect(await stored(id)).toMatchObject({ revoked: true })
    expect(await stored(next)).toEqual({ org_id: 'other', revoked: false, base_ids: null, sheet_ids: ['sb'] })

    const colleagueList = await api().get(main).set('Authorization', session('colleague')).expect(200)
    expect(colleagueList.body.data.tokens).toEqual([])
    for (const path of [`${main}/${next}`, `${alias}/${id}`]) {
      const bearer = path.startsWith(alias) ? session('colleague') : session('adminA')
      const reply = await api().delete(path).set('Authorization', bearer)
      expect([reply.status, reply.body?.error?.code]).toEqual([path.startsWith(alias) ? 403 : 404, path.startsWith(alias) ? 'FORBIDDEN' : 'NOT_FOUND'])
    }
    expect((await stored(next)).revoked).toBe(false)

    const useAfterMove = await useRecords(rotated.body.data.plaintext, 'sb')
    expect([useAfterMove.status, useAfterMove.text]).toEqual([404, expect.stringContaining('Sheet not found')])
  })

  it('answers a genuine, forged, rotated and revoked token the same on both organizations’ records', async () => {
    // unscoped, so the request reaches the organization fence instead of the whitelist guard
    const created = await create(session('adminB')).expect(201)
    const id = created.body.data.token.id
    const plaintext = created.body.data.plaintext as string

    // cross organization: the other side's sheet
    const foreign = await useRecords(plaintext, 'sa')
    expect([foreign.status, foreign.text]).toEqual([404, expect.stringContaining('Sheet not found')])
    // own organization: fail-closed too until the use side names the token's organization (MO-H15)
    const own = await useRecords(plaintext, 'sb')
    expect([own.status, own.text]).toEqual([404, expect.stringContaining('Sheet not found')])

    // a scoped token is stopped by the whitelist first, on any foreign sheet
    const scoped = await create(session('adminB'), { sheetIds: ['sb'] }).expect(201)
    const scopedSecret = scoped.body.data.plaintext as string
    const outOfScope = await useRecords(scopedSecret, 'sa')
    expect(outOfScope.status).toBe(403)
    expect(outOfScope.body.error).toMatchObject({ code: 'OUT_OF_SCOPE' })
    const scopedOwn = await useRecords(scopedSecret, 'sb')
    expect([scopedOwn.status, scopedOwn.text]).toEqual([404, expect.stringContaining('Sheet not found')])

    const forged = await useRecords(`mst_${'0'.repeat(48)}`, 'sb')
    expect(forged.status).toBe(401)
    expect(forged.body.error).toMatchObject({ code: 'INVALID_API_TOKEN' })

    const rotated = await api().post(`${main}/${id}/rotate`).set('Authorization', session('adminB')).expect(200)
    const rotatedSecret = rotated.body.data.plaintext as string
    for (const sheetId of ['sa', 'sb']) {
      const reply = await useRecords(rotatedSecret, sheetId)
      expect([reply.status, reply.text]).toEqual([404, expect.stringContaining('Sheet not found')])
    }

    await api().delete(`${main}/${rotated.body.data.token.id}`).set('Authorization', session('adminB')).expect(204)
    const revoked = await useRecords(plaintext, 'sb')
    expect(revoked.status).toBe(401)
    expect(revoked.body.error).toMatchObject({ code: 'INVALID_API_TOKEN' })
  })

  it('hides an earlier token from a mover in both directions and answers its use as before', async () => {
    const before = await create(session('mover')).expect(201)
    const old = before.body.data.token.id
    expect(await stored(old)).toMatchObject({ org_id: 'default' })

    await db.query("UPDATE user_orgs SET is_active = false WHERE user_id = 'mover'")
    await db.query("UPDATE user_home_org SET org_id = 'other' WHERE user_id = 'mover'")
    await db.query("INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('mover', 'other', true)")
    const { rows: [user] } = await db.query("SELECT id, name, role, email, permissions FROM users WHERE id = 'mover'")
    tokens.set('mover', auth.createToken({ ...user, tenantId: 'other' }))

    const list = await api().get(main).set('Authorization', session('mover')).expect(200)
    expect(list.body.data.tokens.map((token: { id: string }) => token.id)).not.toContain(old)
    const rotate = await api().post(`${alias}/${old}/rotate`).set('Authorization', session('mover'))
    expect([rotate.status, rotate.body.error]).toEqual([404, { code: 'NOT_FOUND', message: 'Token not found' }])
    const remove = await api().delete(`${main}/${old}`).set('Authorization', session('mover'))
    expect([remove.status, remove.body.error]).toEqual([404, { code: 'NOT_FOUND', message: 'Token not found' }])
    expect((await stored(old)).revoked).toBe(false)

    const oldSecret = before.body.data.plaintext as string
    for (const sheetId of ['sa', 'sb']) {
      const reply = await useRecords(oldSecret, sheetId)
      expect([reply.status, reply.text]).toEqual([404, expect.stringContaining('Sheet not found')])
    }
  })
})
