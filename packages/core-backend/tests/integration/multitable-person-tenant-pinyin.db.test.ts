import { randomUUID } from 'node:crypto'
import express, { type Request } from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { jwtAuthMiddleware } from '../../src/auth/jwt-middleware'
import { poolManager } from '../../src/integration/db/connection-pool'
import { readTenantPersonDirectory } from '../../src/multitable/tenant-person-directory'
import { PERSON_DIRECTORY_MAX_ITEMS, univerMetaRouter } from '../../src/routes/univer-meta'
import { resolveRuntimeJwtSecret } from '../../src/security/auth-runtime-config'
import { usePinnedServer } from '../utils/pinned-server'

const prefix = `pmg_tenant_${randomUUID()}_`
const uid = (suffix: string) => prefix + suffix
const actor = uid('actor')
const sid = randomUUID()
const org = uid('org')
const sheet = uid('sheet')
const base = uid('base')
const field = uid('owner')
const denied = uid('denied')
const person = uid('target')
const literal = uid('literal')
// Literal directory reads span the deployment. Append a per-run alphabetic tag so this suite
// cannot collide with another PostgreSQL suite's users while still exercising pinyin and initials.
const tag = randomUUID().slice(0, 8).replace(/\d/g, digit => 'ghijklmnop'[Number(digit)])
const full = 'zhangsan' + tag
const initials = ('zs' + tag).toUpperCase()
const common = 'lh' + tag
const commonLabel = '100 李华' + tag
const label = '900 张三' + tag
const duplicates = Array.from({ length: PERSON_DIRECTORY_MAX_ITEMS + 1 }, (_, i) => uid(String(i).padStart(2, '0')))
const refusals = ['foreign', 'no-org', 'inactive-member', 'inactive-user', 'no-grant', 'deleted', 'purged'].map(uid)
const everyone = [actor, person, literal, ...duplicates, ...refusals]
const q = (sql: string, params: unknown[] = []) => poolManager.get().query(sql, params)
const result = (userId: string, name: string) => ({ userId, name, email: userId + '@example.invalid' })
const actual = result(person, label)
const original = result(literal, '200 ' + full)
const flag = 'MULTITABLE_PERSON_TENANT_PINYIN_ENABLED'
const signed = (claims: Record<string, unknown>) => jwt.sign({ userId: actor, ...claims },
  resolveRuntimeJwtSecret(process.env.JWT_SECRET), { expiresIn: '5m' })

describe('unrestricted native Person phonetic search in the authenticated tenant (PostgreSQL)', () => {
  const server = usePinnedServer()
  function get(term: string, opts: { field?: string; match?: string; token?: string; tenantHeader?: string } = {}) {
    const req = request(server.url()).get(`/api/multitable/sheets/${sheet}/person-fields/${opts.field ?? field}/directory`)
      .auth(opts.token ?? signed({ sid, tenantId: org }), { type: 'bearer' }).query({ q: term, match: opts.match })
    return opts.tenantHeader ? req.set('x-tenant-id', opts.tenantHeader) : req
  }
  const page = (query: string, items: typeof actual[], hasMore = false, requiresQuery = false) => ({
    ok: true, data: { items, total: items.length, limit: PERSON_DIRECTORY_MAX_ITEMS, query, hasMore, requiresQuery, minQueryLength: 1 },
  })

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error('PostgreSQL is required for tenant-scoped Person search')
    const app = express()
    app.use(jwtAuthMiddleware)
    app.use('/api/multitable', univerMetaRouter())
    server.setApp(app)
    await q('INSERT INTO meta_bases (id,name) VALUES ($1,$1)', [base])
    await q('INSERT INTO meta_sheets (id,base_id,name) VALUES ($1,$2,$1)', [sheet, base])
    await q(`INSERT INTO meta_fields (id,sheet_id,name,type,property,"order") VALUES
      ($1,$3,$1,'person','{}',1), ($2,$3,$2,'person','{}',2)`, [field, denied, sheet])
    await q(`INSERT INTO users (id,email,name,password_hash,role,is_active)
      SELECT id,id||'@example.invalid',name,'x','user',id <> $3
      FROM unnest($1::text[],$2::text[]) AS people(id,name)`, [everyone, everyone.map(id =>
        id === actor ? 'Actor' : id === literal ? original.name : duplicates.includes(id) ? commonLabel : label), uid('inactive-user')])
    await q('UPDATE users SET deleted_at = now() WHERE id=$1', [uid('deleted')])
    await q('UPDATE users SET purged_at = now() WHERE id=$1', [uid('purged')])
    await q(`INSERT INTO user_permissions (user_id,permission_code)
      SELECT id,'multitable:read' FROM unnest($1::text[]) AS id WHERE id <> $2`, [everyone, uid('no-grant')])
    await q(`INSERT INTO user_permissions (user_id,permission_code) VALUES ($1,'multitable:write')`, [actor])
    await q(`INSERT INTO user_orgs (user_id,org_id,is_active)
      SELECT id, CASE WHEN id = ANY($3::text[]) THEN $2 || '_foreign' ELSE $2 END, id <> $4
      FROM unnest($1::text[]) AS id WHERE id <> $5`, [everyone, org, [literal, uid('foreign')], uid('inactive-member'), uid('no-org')])
    await q(`INSERT INTO user_sessions (id,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')`, [sid, actor])
    await q(`INSERT INTO field_permissions (sheet_id,field_id,subject_type,subject_id,read_only)
      VALUES ($1,$2,'user',$3,true)`, [sheet, denied, actor])
  })

  beforeEach(() => {
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv(flag, 'true')
  })
  afterEach(() => vi.unstubAllEnvs())
  afterAll(async () => {
    if (!process.env.DATABASE_URL) return
    await q('DELETE FROM field_permissions WHERE sheet_id=$1', [sheet])
    await q('DELETE FROM meta_fields WHERE sheet_id=$1', [sheet])
    await q('DELETE FROM meta_sheets WHERE id=$1', [sheet])
    await q('DELETE FROM meta_bases WHERE id=$1', [base])
    await q('DELETE FROM user_sessions WHERE user_id=$1', [actor])
    await q('DELETE FROM user_orgs WHERE user_id=ANY($1)', [everyone])
    await q('DELETE FROM user_permissions WHERE user_id=ANY($1)', [everyone])
    await q('DELETE FROM users WHERE id=ANY($1)', [everyone])
  })

  it('matches only assignable IDs in the signed tenant and keeps literal matches from the original directory', async () => {
    expect((await get(full)).body).toEqual(page(full, [original, actual]))
    expect((await get(initials)).body).toEqual(page(initials, [actual]))
    // The namesake exists in the original literal directory and would leak through a name-only join.
    expect((await get(label, { match: 'exact' })).body.data.items.map((item: typeof actual) => item.userId)).toContain(uid('foreign'))
    expect((await get(common)).body).toEqual(page(common, duplicates.slice(0, -1).map(id => result(id, commonLabel)), true))
  })

  it('keeps the original response for read-only fields, exact import, blanks and unsupported search terms', async () => {
    expect((await get(full, { field: denied })).body).toEqual(page(full, [original]))
    expect((await get(full, { match: 'exact' })).body).toEqual(page(full, []))
    expect((await get('')).body).toEqual(page('', [], false, true))
    expect((await get(tag + '%')).body).toEqual(page(tag + '%', []))
  })

  it('requires an explicit tenant claim and a registered ordinary session even with caller-supplied tenant headers', async () => {
    expect((await get(full, { token: signed({ sid }), tenantHeader: org })).body).toEqual(page(full, [original]))
    expect((await get(full, { token: signed({ tenantId: org }) })).body).toEqual(page(full, [original]))
    expect((await get(full, { token: signed({ sid, tenantId: org + '_foreign' }), tenantHeader: org })).body).toEqual(page(full, [original]))
    expect((await get(full, { token: signed({ sid: randomUUID(), tenantId: org }) })).status).toBe(401)
  })

  it('requires an ordinary bearer belonging to the actor and tenant resolved by the route', async () => {
    const tenantPage = (claims: Record<string, unknown>, overrides: Partial<Request> = {}) => {
      const req = { headers: { authorization: 'Bearer ' + signed({ sid, tenantId: org, ...claims }) }, authenticatedTenantId: org, ...overrides } as Request
      return readTenantPersonDirectory(req, poolManager.get(), sheet, field, actor, full, PERSON_DIRECTORY_MAX_ITEMS + 1)
    }
    expect(await tenantPage({})).toEqual([original, actual])
    expect(await tenantPage({}, { apiTokenId: 'synthetic' })).toBeNull()
    expect(await tenantPage({ xa: true })).toBeNull()
    expect(await tenantPage({ xa: true, sid: 'xs.' + sid })).toBeNull()
    expect(await tenantPage({ userId: person })).toBeNull()
    expect(await tenantPage({ tenantId: org + '_foreign' })).toBeNull()
  })

  it('checks current actor and membership state even with an authenticated tenant in the request', async () => {
    vi.stubEnv('RBAC_TOKEN_TRUST', 'true')
    const options = { token: signed({ sid, tenantId: org, perms: ['multitable:write'] }) }
    await q('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [actor, org])
    try {
      expect((await get(full, options)).body).toEqual(page(full, [original]))
    } finally {
      await q('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2', [actor, org])
    }
    await q("UPDATE users SET activation_status='pending_activation' WHERE id=$1", [actor])
    try {
      expect((await get(full, options)).body).toEqual(page(full, [original]))
    } finally {
      await q("UPDATE users SET activation_status='activated' WHERE id=$1", [actor])
    }
  })

  it('independently checks the signed session owner, expiry, revocation and user watermark', async () => {
    // The development trusted-claims middleware can authenticate without consulting the session DB.
    // Exercise the directory's own live-session requirement under that ordinary request path.
    vi.stubEnv('RBAC_TOKEN_TRUST', 'true')
    const sessionIds = Array.from({ length: 3 }, () => randomUUID())
    const options = (sessionId: string) => ({ token: signed({ sid: sessionId, tenantId: org, perms: ['multitable:write'] }) })
    await q(`INSERT INTO user_sessions (id,user_id,expires_at,revoked_at) VALUES
      ($1,$4,now()+interval '1 hour',NULL), ($2,$5,now()-interval '1 minute',NULL), ($3,$5,now()+interval '1 hour',now())`,
      [...sessionIds, person, actor])
    try {
      expect((await get(full, options(sid))).body).toEqual(page(full, [original, actual]))
      for (const sessionId of sessionIds) expect((await get(full, options(sessionId))).body).toEqual(page(full, [original]))
      await q('INSERT INTO user_session_revocations (user_id,revoked_after) VALUES ($1,now())', [actor])
      expect((await get(full, options(sid))).body).toEqual(page(full, [original]))
    } finally {
      await q('DELETE FROM user_session_revocations WHERE user_id=$1', [actor])
      await q('DELETE FROM user_sessions WHERE id=ANY($1)', [sessionIds])
    }
  })

  it.each([undefined, 'false', 'TRUE', 'true '])('ignores nonliteral flag %s even when group-restricted pinyin is active', async (value) => {
    vi.stubEnv(flag, value ?? '')
    if (value === undefined) delete process.env[flag]
    vi.stubEnv('MULTITABLE_PERSON_DIRECTORY_PINYIN_ENABLED', 'true')
    expect((await get(full)).body).toEqual(page(full, [original]))
  })
})
