import { randomBytes, randomUUID } from 'node:crypto'
import express, { type Request } from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { poolManager as PoolManager } from '../../src/integration/db/connection-pool'
import { usePinnedServer } from '../utils/pinned-server'

const flag = 'MULTITABLE_ACCESS_CANDIDATE_PINYIN_ENABLED'
const ns = `access4b2-${randomUUID()}`
const signingKey = randomBytes(32).toString('hex')
const sheet = ns + '-sheet'
const org = ns + '-org'
const otherOrg = ns + '-other'
const admin = ns + '-admin'
const writer = ns + '-writer'
const adminSession = randomUUID()
const writerSession = randomUUID()
const person = ns + '-1'
const literal = ns + '-2'
const both = ns + '-3'
const unassigned = ns + '-0'
const role = ns + '-role'
const group = randomUUID()
const hiddenGroup = randomUUID()
const name = '曾芃璐'
const term = 'zengpenglu'
const permissionRoute = 'permission-candidates'
const formRoute = 'form-share-candidates'
const pinned = usePinnedServer()
let poolManager: typeof PoolManager
let afterAuthentication: ((req: Request) => void | Promise<void>) | undefined
const sql = (text: string, values: unknown[] = []) => poolManager.get().query(text, values)
const token = (userId: string, tenantId?: string, extra = {}) =>
  jwt.sign({ userId, tenantId, sid: userId === admin ? adminSession : writerSession, ...extra }, signingKey, { expiresIn: '5m' })

function lookup(route: string, term: string, limit = 20, bearer = token(admin, org)) {
  return request(pinned.url()).get(`/api/multitable/sheets/${sheet}/${route}`)
    .set('Authorization', `Bearer ${bearer}`).query({ q: term, limit })
}

const candidate = (id: string, label: string) => ({
  subjectType: 'user', subjectId: id, label, subtitle: `${id}@example.invalid`, isActive: true, accessLevel: null,
})
const binding = { dingtalkBound: false, dingtalkGrantEnabled: false, dingtalkPersonDeliveryAvailable: false }
const phoneticHit = candidate(person, name)
const literalHit = candidate(literal, 'A ' + term)
const bothHit = candidate(both, name + ' ' + term)
const groupHit = {
  subjectType: 'member-group', subjectId: group, label: ns + '-group', subtitle: term, isActive: true, accessLevel: null,
}
const roleHit = { subjectType: 'role', subjectId: role, label: term, subtitle: role, isActive: true, accessLevel: null }

describe('sheet access candidate pinyin on migrated PostgreSQL', () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error('The access candidate test requires migrated PostgreSQL')
    vi.stubEnv('JWT_SECRET', signingKey)
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('DB_SSL', 'false')
    ;({ poolManager } = await import('../../src/integration/db/connection-pool'))
    const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
    const { univerMetaRouter } = await import('../../src/routes/univer-meta')
    const app = express()
    app.use(jwtAuthMiddleware)
    app.use(async (req, _res, next) => {
      if (afterAuthentication) await afterAuthentication(req)
      next()
    })
    app.use('/api/multitable', univerMetaRouter())
    pinned.setApp(app)

    await sql('INSERT INTO meta_bases (id,name) VALUES ($1,$1)', [ns])
    await sql('INSERT INTO meta_sheets (id,base_id,name) VALUES ($1,$2,$1)', [sheet, ns])
    const accounts = [
      [admin, 'Access admin'], [writer, 'Form writer'], [person, name],
      [literal, literalHit.label], [both, bothHit.label], [unassigned, name],
      ...['foreign', 'inactive', 'deleted', 'purged', 'expired'].map(suffix => [ns + '-' + suffix, name]),
    ]
    for (const [id, label] of accounts) {
      await sql(`INSERT INTO users (id,email,name,password_hash,role,permissions,is_active,activation_status,local_password_set)
        VALUES ($1,$2,$3,'unused','member',$4::jsonb,$5,'activated',true)`, [
        id, `${id}@example.invalid`, label, JSON.stringify(id === unassigned ? [] : ['multitable:read']), id !== ns + '-inactive',
      ])
      await sql('INSERT INTO user_orgs (user_id,org_id,is_active) VALUES ($1,$2,$3)', [
        id, id === ns + '-foreign' || id === literal ? otherOrg : org, id !== ns + '-expired',
      ])
    }
    await sql(
      `INSERT INTO user_sessions (id, user_id, expires_at)
       VALUES ($1, $2, now() + interval '1 hour'), ($3, $4, now() + interval '1 hour')`,
      [adminSession, admin, writerSession, writer],
    )
    await sql('UPDATE users SET deleted_at=now() WHERE id=$1', [ns + '-deleted'])
    await sql('UPDATE users SET deleted_at=now(),purged_at=now() WHERE id=$1', [ns + '-purged'])
    for (const [userId, permission] of [[admin, 'spreadsheet:admin'], [writer, 'spreadsheet:write']]) {
      await sql("INSERT INTO spreadsheet_permissions (sheet_id,subject_type,subject_id,perm_code) VALUES ($1,'user',$2,$3)",
        [sheet, userId, permission])
    }
    // Keep a sheet-local grant on the global-roster negative.
    await sql("INSERT INTO spreadsheet_permissions (sheet_id,subject_type,subject_id,perm_code) VALUES ($1,'user',$2,'spreadsheet:read')",
      [sheet, unassigned])
    await sql('INSERT INTO roles (id,name) VALUES ($1,$2),($3,$4)', [role, term, ns + '-hidden-role', name])
    await sql("INSERT INTO role_permissions (role_id,permission_code) VALUES ($1,'multitable:read'),($2,'multitable:read')", [role, ns + '-hidden-role'])
    await sql('INSERT INTO platform_member_groups (id,name,description) VALUES ($1,$2,$3),($4,$5,NULL)', [group, groupHit.label, term, hiddenGroup, name + ' ' + ns])
    await sql("INSERT INTO user_external_auth_grants (local_user_id,provider,enabled) VALUES ($1,'dingtalk',true)", [person])
  })

  beforeEach(() => {
    vi.stubEnv(flag, 'true')
    afterAuthentication = undefined
  })

  afterAll(async () => {
    try {
      if (poolManager) {
        await sql('DELETE FROM user_sessions WHERE id=ANY($1)', [[adminSession, writerSession]])
        await sql('DELETE FROM spreadsheet_permissions WHERE sheet_id=$1', [sheet])
        await sql('DELETE FROM meta_sheets WHERE id=$1', [sheet])
        await sql('DELETE FROM meta_bases WHERE id=$1', [ns])
        await sql('DELETE FROM platform_member_groups WHERE id=ANY($1::uuid[])', [[group, hiddenGroup]])
        await sql('DELETE FROM roles WHERE id=ANY($1::text[])', [[role, ns + '-hidden-role']])
        await sql('DELETE FROM user_orgs WHERE org_id=ANY($1::text[])', [[org, otherOrg]])
        await sql("DELETE FROM users WHERE left(id, length($1)) = $1", [ns])
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps only literal hits for a legacy token or a session that expires after authentication', async () => {
    for (const route of [permissionRoute, formRoute]) {
      const legacy = await lookup(route, 'zpl', 20, token(admin, org, { sid: undefined })).expect(200)
      expect(legacy.body.data.items).toEqual([])
    }
    afterAuthentication = async () => {
      await sql("UPDATE user_sessions SET expires_at=now() - interval '1 minute' WHERE id=$1", [adminSession])
    }
    try {
      const expired = await lookup(permissionRoute, 'zpl').expect(200)
      expect(expired.body.data.items).toEqual([])
    } finally {
      await sql("UPDATE user_sessions SET expires_at=now() + interval '1 hour' WHERE id=$1", [adminSession])
      afterAuthentication = undefined
    }
  })

  it('merges both sources in canonical order, deduplicates, and retains literal matches outside the session org', async () => {
    const answer = await lookup(permissionRoute, term).expect(200)
    expect(answer.body).toEqual({ ok: true, data: {
      items: [literalHit, phoneticHit, bothHit, groupHit, roleHit], total: 5, limit: 20, query: term,
    } })
    expect((await lookup(permissionRoute, 'Z P L').expect(200)).body.data.items).toEqual([phoneticHit, bothHit])
  })

  it('probes one extra eligible row and enriches only the form page', async () => {
    expect((await lookup(formRoute, term, 2).expect(200)).body).toEqual({ ok: true, data: {
      items: [{ ...literalHit, ...binding }, { ...phoneticHit, ...binding, dingtalkGrantEnabled: true }],
      total: 2, limit: 2, query: term, hasMore: true, requiresQuery: false, minQueryLength: 1,
    } })
    expect((await lookup(formRoute, '  ').expect(200)).body.data).toEqual({
      items: [], total: 0, limit: 20, query: '', hasMore: false, requiresQuery: true, minQueryLength: 1,
    })
  })

  it('retains the literal response byte-for-byte when disabled or misspelled', async () => {
    delete process.env[flag]
    const baseline = await lookup(permissionRoute, term).expect(200)
    expect(baseline.body.data.items).toEqual([literalHit, bothHit, groupHit, roleHit])
    const form = await lookup(formRoute, term).expect(200)
    for (const value of ['false', 'TRUE', ' true ', '1']) {
      vi.stubEnv(flag, value)
      expect((await lookup(permissionRoute, term).expect(200)).text).toBe(baseline.text)
      expect((await lookup(formRoute, term).expect(200)).text).toBe(form.text)
    }
  })

  it('keeps a full writer on literal form results and denies access administration', async () => {
    const writerSession = token(writer, org)
    expect((await lookup(permissionRoute, 'Z P L', 20, writerSession).expect(403)).body.error.code).toBe('FORBIDDEN')
    expect((await lookup(formRoute, 'Z P L', 20, writerSession).expect(200)).body.data.items).toEqual([])
    expect((await lookup(formRoute, term, 1, writerSession).expect(200)).body.data.items).toEqual([{ ...literalHit, ...binding }])
  })

  it('requires the signed tenant and active actor membership even if headers or selectors specify an org', async () => {
    for (const route of [permissionRoute, formRoute]) {
      for (const bearer of [token(admin), token(admin, otherOrg)]) {
        const response = await lookup(route, 'Z P L', 20, bearer).set('x-tenant-id', org).query({ tenantId: org, orgId: org }).expect(200)
        expect(response.body.data.items).toEqual([])
      }
    }
    // Membership revocation after JWT verification and before the search transaction.
    afterAuthentication = async () => { await sql('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [admin, org]) }
    try {
      expect((await lookup(formRoute, 'Z P L').expect(200)).body.data.items).toEqual([])
    } finally {
      afterAuthentication = undefined
      await sql('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2', [admin, org])
    }
  })

  it('keeps both liveness gates ahead of phonetic search', async () => {
    await sql('UPDATE meta_sheets SET deleted_at=now() WHERE id=$1', [sheet])
    try {
      for (const route of [permissionRoute, formRoute]) {
        expect((await lookup(route, 'Z P L').expect(404)).body.error.code).toBe('SHEET_DELETED')
      }
    } finally {
      await sql('UPDATE meta_sheets SET deleted_at=NULL WHERE id=$1', [sheet])
    }
  })

  it('requires an ordinary session even when a restricted request carries an authenticated tenant', async () => {
    // Start from a verified JWT, then attach the respective middleware's restricted identity marker.
    for (const mark of [
      (req: Request) => { req.apiTokenScopes = [] },
      (req: Request) => { req.user = { ...req.user, apiToken: true } },
      (req: Request) => { req.user = { ...req.user, strictSessionOrgId: org } },
    ]) {
      afterAuthentication = mark
      expect((await lookup(formRoute, 'Z P L').expect(200)).body.data.items).toEqual([])
    }
  })

  it('keeps development claim-trust authorization on literal search', async () => {
    vi.stubEnv('RBAC_TOKEN_TRUST', 'true')
    try {
      const trusted = token(admin, org, { roles: ['admin'] })
      expect((await lookup(formRoute, 'Z P L', 20, trusted).expect(200)).body.data.items).toEqual([])
    } finally {
      vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    }
  })

  it('finds eligible names after 1,000 authorized nonmatches', async () => {
    const prefix = ns + '-buffer-'
    await sql(`WITH population AS (
      INSERT INTO users (id,name,password_hash,role,permissions,is_active,activation_status,local_password_set)
      SELECT $1||n, 'A甲'||n, 'unused', 'member', '["multitable:read"]'::jsonb, true, 'activated', true FROM generate_series(1,1025) n
      RETURNING id)
      INSERT INTO user_orgs (user_id,org_id,is_active) SELECT id,$2,true FROM population`, [prefix, org])
    const answer = await lookup(permissionRoute, 'Z P L', 1).expect(200)
    expect(answer.body.data).toEqual({ items: [phoneticHit], total: 1, limit: 1, query: 'Z P L' })
  })
})
