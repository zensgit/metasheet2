import { randomUUID } from 'node:crypto'
import { Injector } from '@wendellhu/redi'
import express, { type Request } from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { jwtAuthMiddleware } from '../../src/auth/jwt-middleware'
import { ICommentService } from '../../src/di/identifiers'
import { poolManager } from '../../src/integration/db/connection-pool'
import { APPROVAL_PROJECTION_BASE_ID } from '../../src/multitable/approval-projection-constants'
import * as sheetPermissions from '../../src/multitable/permission-service'
import { deriveElearningProjectionSheetId } from '../../src/multitable/elearning-projection-constants'
import { readCommentMentionSession } from '../../src/routes/comment-mention-session'
import { commentsRouter } from '../../src/routes/comments'
import { resolveRuntimeJwtSecret } from '../../src/security/auth-runtime-config'
import * as phoneticMatcher from '../../src/services/directory-pinyin'
import { CommentService } from '../../src/services/CommentService'
import { usePinnedServer } from '../utils/pinned-server'

const prefix = `mt4b1_${randomUUID()}_`
const sheet = prefix + 'sheet'
const otherSheet = prefix + 'other-sheet'
const group = randomUUID()
const base = prefix + 'base'
const org = prefix + 'org'
const actor = prefix + 'actor'
const sid = randomUUID()
const noReadSid = randomUUID()
const literal = prefix + 'literal'
const person = prefix + 'person'
const query = 'ouyangxiaoqi'
const label = '欧阳晓琪'
const email = (id: string) => id + '@example.invalid'
const sql = (statement: string, params: unknown[] = []) => poolManager.get().query(statement, params)
const service = new CommentService({} as never, {} as never)
const flag = 'MULTITABLE_COMMENT_MENTION_PINYIN_ENABLED'
function signed(claims: Record<string, unknown>) {
  return jwt.sign({ userId: actor, sid, ...claims },
    resolveRuntimeJwtSecret(process.env.JWT_SECRET), { expiresIn: '5m' })
}

describe('comment mention pinyin through both sheet-read-gated HTTP routes (PostgreSQL required)', () => {
  const server = usePinnedServer()
  const token = signed({ tenantId: org })
  function get(term: string, alias = false, params: Record<string, string> = {}, bearer = token) {
    return request(server.url()).get(alias ? `/api/multitable/${sheet}/mention-candidates` : '/api/comments/mention-candidates')
      .auth(bearer, { type: 'bearer' }).query({ spreadsheetId: sheet, q: term, ...params })
  }
  const scope = { actorId: actor, orgId: org }
  const phonetic = { id: person, label, subtitle: email(person) }
  const literalResult = { id: literal, label: query, subtitle: email(literal) }
  const outside = ['foreign', 'missing-membership', 'inactive-membership', 'hidden', 'purged', 'inactive', 'no-grant', 'wrong-grant', 'group-only', 'other-sheet', 'disabled-role', 'pending']
  const ids = [actor, literal, person, ...outside.map((id) => prefix + id)]
  const extraIds = Array.from({ length: 1200 }, (_, i) => prefix + String(i).padStart(4, '0'))
  const late = prefix + 'zz'
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required for comment mention PostgreSQL gate')
    const injector = new Injector()
    injector.add([ICommentService, { useValue: service }])
    const app = express()
    app.use(jwtAuthMiddleware)
    app.use(commentsRouter(injector))
    server.setApp(app)
    await sql('INSERT INTO meta_bases (id,name) VALUES ($1,$1)', [base])
    await sql('INSERT INTO meta_sheets (id,base_id,name) VALUES ($1,$2,$1), ($3,$2,$3)', [sheet, base, otherSheet])
    await sql(
      `INSERT INTO users (id,email,name,password_hash,is_active)
       SELECT u,u||'@example.invalid',
         CASE WHEN u=$2 THEN 'actor' WHEN u=$3 THEN $4 ELSE $5 END,'x',u<>$6
       FROM unnest($1::text[]) u`,
      [ids, actor, literal, query, label, prefix + 'inactive'],
    )
    await sql(`UPDATE users SET permissions='["comments:read"]'::jsonb WHERE id=ANY($1)`, [[actor, prefix + 'no-grant']])
    await sql(`INSERT INTO user_sessions (id,user_id,expires_at) VALUES
      ($1,$2,now()+interval '1 hour'), ($3,$4,now()+interval '1 hour')`, [sid, actor, noReadSid, prefix + 'no-grant'])
    await sql("UPDATE users SET role='disabled' WHERE id=$1", [prefix + 'disabled-role'])
    await sql("UPDATE users SET activation_status='pending_activation' WHERE id=$1", [prefix + 'pending'])
    await sql('UPDATE users SET deleted_at=now(), name=$2 WHERE id=$1', [prefix + 'hidden', label + '回收'])
    await sql('UPDATE users SET purged_at = now() WHERE id = $1', [prefix + 'purged'])
    await sql(
      `INSERT INTO user_orgs (user_id,org_id,is_active)
       SELECT u,CASE WHEN u=$3 THEN $2||'_foreign' ELSE $2 END,u<>$4
       FROM unnest($1::text[]) u WHERE u<>$5 AND u<>$6`,
      [ids, org, prefix + 'foreign', prefix + 'inactive-membership', prefix + 'missing-membership', literal],
    )
    await sql(
      `INSERT INTO spreadsheet_permissions (sheet_id,subject_type,subject_id,perm_code)
       SELECT $1,'user',u,CASE WHEN u=$3 THEN 'unrelated:permission' ELSE 'spreadsheet:read' END
       FROM unnest($2::text[]) u WHERE u<>ALL($4::text[])`,
      [sheet, ids, prefix + 'wrong-grant', [prefix + 'no-grant', prefix + 'group-only', prefix + 'other-sheet', literal]],
    )
    await sql('INSERT INTO platform_member_groups (id,name) VALUES ($1,$2)', [group, prefix])
    await sql('INSERT INTO platform_member_group_members (group_id,user_id) VALUES ($1,$2)', [group, prefix + 'group-only'])
    await sql(`INSERT INTO spreadsheet_permissions (sheet_id,subject_type,subject_id,perm_code)
      VALUES ($1,'member-group',$2,'spreadsheet:read'), ($3,'user',$4,'spreadsheet:read')`,
      [sheet, group, otherSheet, prefix + 'other-sheet'])
    // An eligible name after >1k direct readers must be discoverable; common hits span the wire ceiling.
    await sql(
      `INSERT INTO users (id,email,name,password_hash,is_active)
       SELECT u,u||'@example.invalid',CASE WHEN u=$2 THEN '单美琪' ELSE '陈明远' END,'x',true
       FROM unnest($1::text[]) u`, [[...extraIds, late], late],
    )
    await sql('INSERT INTO user_orgs (user_id,org_id,is_active) SELECT u,$2,true FROM unnest($1::text[]) u', [[...extraIds, late], org])
    await sql(`INSERT INTO spreadsheet_permissions (sheet_id,subject_type,subject_id,perm_code)
      SELECT $1,'user',u,'multitable:write-own' FROM unnest($2::text[]) u`, [sheet, [...extraIds, late]])
  })
  beforeEach(() => {
    vi.stubEnv(flag, 'true')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('RBAC_BYPASS', 'false')
  })
  afterEach(() => vi.unstubAllEnvs())
  afterAll(async () => {
    if (!process.env.DATABASE_URL) return
    const users = [...ids, ...extraIds, late]
    await sql('DELETE FROM user_sessions WHERE id=ANY($1)', [[sid, noReadSid]])
    await sql('DELETE FROM record_permissions WHERE sheet_id=$1', [sheet])
    await sql('DELETE FROM meta_records WHERE sheet_id=$1', [sheet])
    await sql('DELETE FROM meta_sheets WHERE id=ANY($1)', [[sheet, otherSheet]])
    await sql('DELETE FROM platform_member_group_members WHERE group_id=$1', [group])
    await sql('DELETE FROM platform_member_groups WHERE id=$1', [group])
    await sql('DELETE FROM meta_bases WHERE id=$1', [base])
    await sql('DELETE FROM user_orgs WHERE user_id=ANY($1)', [users])
    await sql('DELETE FROM users WHERE id=ANY($1)', [users])
  })

  it('only adds same-org visible direct readers, after all literal hits, in each wire shape', async () => {
    const res = await get(query)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, data: { items: [literalResult, phonetic], total: 2, limit: 50,
      query, hasMore: false, requiresQuery: false, minQueryLength: 1 } })
    const alias = await get('O-Y-X-Q', true)
    expect(alias.status).toBe(200)
    expect(alias.body).toEqual({ ok: true, data: { items: [{ userId: person, displayName: label }],
      limit: 10, query: 'O-Y-X-Q', hasMore: false, requiresQuery: false, minQueryLength: 1 } })
    expect((await get(query, false, { limit: '1' })).body.data).toEqual({ items: [literalResult], total: 1, limit: 1,
      query, hasMore: true, requiresQuery: false, minQueryLength: 1 })
    expect((await get('欧阳')).body.data.items.filter((u: { id: string }) => u.id === person)).toEqual([phonetic])
  })

  it('excludes hidden names from the phonetic scan itself', async () => {
    const match = vi.spyOn(phoneticMatcher, 'matchesDirectoryPinyin')
    try {
      expect((await get(query)).body.data.items).toEqual([literalResult, phonetic])
      expect(match).toHaveBeenCalledWith(label, query, true)
      expect(match).not.toHaveBeenCalledWith(label + '回收', query, true)
    } finally {
      match.mockRestore()
    }
  })

  it('returns a candidate matching both email and pinyin only once', async () => {
    const address = prefix + 'oyxq@example.invalid'
    await sql('UPDATE users SET email=$1 WHERE id=$2', [address, person])
    try {
      expect((await get('oyxq')).body.data.items).toEqual([{ id: person, label, subtitle: address }])
    } finally {
      await sql('UPDATE users SET email=$1 WHERE id=$2', [email(person), person])
    }
  })

  it('preserves the legacy bytes for disabled flags and exact-email lookup', async () => {
    const off = { items: [literalResult], total: 1, limit: 50, query, hasMore: false, requiresQuery: false, minQueryLength: 1 }
    for (const value of [undefined, 'false', 'TRUE', ' true ']) {
      vi.stubEnv(flag, value)
      expect((await get(query)).body).toEqual({ ok: true, data: off })
    }
    vi.stubEnv(flag, 'true')
    expect((await get(query, false, { match: 'exact-email' })).body.data.items).toEqual([])
    expect((await get(' ' + email(literal).toUpperCase() + ' ', false, { match: 'exact-email' })).body.data.items).toEqual([literalResult])
    expect(await service.listMentionCandidates(sheet, { q: query })).toEqual({ items: [literalResult] })
    const proof = vi.fn(async () => scope)
    await service.listMentionCandidates(sheet, { q: query, limit: 1, resolvePhoneticScope: proof })
    await service.listMentionCandidates(sheet, { q: '欧阳', resolvePhoneticScope: proof })
    await service.listMentionCandidates(sheet, { q: query, match: 'exact-email', resolvePhoneticScope: proof })
    expect(proof).not.toHaveBeenCalled()
  })

  it('requires a signed ordinary session with the actor and explicit org, independently of hints', async () => {
    const session = (claims: Record<string, unknown>, properties: Partial<Request> = {}) => readCommentMentionSession({
      headers: { authorization: 'Bearer ' + signed(claims) }, authenticatedTenantId: org, ...properties,
    } as Request, actor, sql)
    expect(await session({ tenantId: org })).toEqual(scope)
    expect(await session({ tenantId: org, sid: 'xs.session', xa: true })).toBeUndefined()
    expect(await session({ tenantId: org, xa: true })).toBeUndefined()
    expect(await session({ tenantId: org, userId: person })).toBeUndefined()
    expect(await session({ tenantId: org }, { apiTokenId: 'fixture' })).toBeUndefined()
    expect(await session({})).toBeUndefined()
    expect(await session({ tenantId: org, sid: randomUUID() })).toBeUndefined()
    expect(await session({ tenantId: org, sid: undefined })).toBeUndefined()
    await sql("UPDATE user_sessions SET expires_at=now() - interval '1 minute' WHERE id=$1", [sid])
    try {
      expect(await session({ tenantId: org })).toBeUndefined()
    } finally {
      await sql("UPDATE user_sessions SET expires_at=now() + interval '1 hour' WHERE id=$1", [sid])
    }
    expect(await session({ tenantId: org + '_foreign' })).toBeUndefined()
    for (const bearer of [signed({}), signed({ tenantId: org + '_foreign' })]) {
      const res = await get(query, false, { orgId: org, actorId: actor }, bearer).set('x-tenant-id', org)
      expect(res.status).toBe(200)
      expect(res.body.data.items).toEqual([literalResult])
    }
    await sql('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [actor, org])
    try {
      expect((await get(query, true)).body.data.items).toEqual([{ userId: literal, displayName: query }])
      expect(await service.listMentionCandidates(sheet, { q: query, resolvePhoneticScope: async () => scope })).toEqual({ items: [literalResult] })
    } finally {
      await sql('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2', [actor, org])
    }
  })

  it('retains literal-only lookup on row-gated sheets even with client record hints and grants', async () => {
    const record = prefix + 'record'
    await sql("INSERT INTO meta_records (id,sheet_id,data,version) VALUES ($1,$2,'{}'::jsonb,1)", [record, sheet])
    await sql(`INSERT INTO record_permissions (sheet_id,record_id,subject_type,subject_id,access_level)
      VALUES ($1,$2,'user',$3,'none'), ($1,$2,'user',$4,'none')`, [sheet, record, actor, person])
    await sql('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
    try {
      for (const alias of [false, true]) {
        const res = await get('OY-XQ', alias, { rowId: prefix + 'record', targetId: prefix + 'record' })
        expect(res.status).toBe(200)
        expect(res.body.data.items).toEqual([])
      }
      expect((await get(query)).body.data.items).toEqual([literalResult])
    } finally {
      await sql('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
    }
  })

  it('requires ordinary sheet scope even if a projection carries the same positive direct grants', async () => {
    const elearningSheet = deriveElearningProjectionSheetId(org)
    const approvalSheet = prefix + 'projection'
    const created = await sql('INSERT INTO meta_bases (id,name) VALUES ($1,$1) ON CONFLICT DO NOTHING RETURNING id', [APPROVAL_PROJECTION_BASE_ID])
    try {
      await sql('INSERT INTO meta_sheets (id,base_id,name) VALUES ($1,$2,$1), ($3,$4,$3)',
        [elearningSheet, base, approvalSheet, APPROVAL_PROJECTION_BASE_ID])
      for (const sheetId of [elearningSheet, approvalSheet]) {
        await sql(`INSERT INTO spreadsheet_permissions (sheet_id,subject_type,subject_id,perm_code)
          VALUES ($1,'user',$2,'spreadsheet:read')`, [sheetId, person])
        expect(await service.listMentionCandidates(sheetId, { q: query, resolvePhoneticScope: async () => scope }))
          .toEqual({ items: [literalResult] })
      }
    } finally {
      await sql('DELETE FROM meta_sheets WHERE id=ANY($1)', [[elearningSheet, approvalSheet]])
      if (created.rows.length) await sql(`DELETE FROM meta_bases WHERE id=$1
        AND NOT EXISTS (SELECT 1 FROM meta_sheets WHERE base_id=$1)`, [APPROVAL_PROJECTION_BASE_ID])
    }
  })

  it('confirms phonetic hits with the candidate sheet-read resolver before disclosing them', async () => {
    const original = sheetPermissions.resolveSheetCapabilitiesForAccess
    const resolve = vi.spyOn(sheetPermissions, 'resolveSheetCapabilitiesForAccess').mockImplementation(async (...args) => {
      const result = await original(...args)
      if (args[2].userId !== person) return result
      return { ...result, capabilities: { ...result.capabilities, canRead: false } }
    })
    try {
      expect((await get(query)).body.data.items).toEqual([literalResult])
      expect(resolve).toHaveBeenCalledWith(expect.any(Function), sheet, {
        userId: person, permissions: [], isAdminRole: false,
      })
    } finally {
      resolve.mockRestore()
    }
  })

  it('returns the existing 500 response if the scoped lookup fails', async () => {
    const original = sheetPermissions.resolveSheetCapabilitiesForAccess
    const failure = vi.spyOn(sheetPermissions, 'resolveSheetCapabilitiesForAccess').mockImplementation(async (...args) => {
      if (args[2].userId === person) throw new Error('TEST_SCOPE_UNAVAILABLE')
      return original(...args)
    })
    try {
      const res = await get(query)
      expect(res.status).toBe(500)
      expect(res.body).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'Failed to load comment mention candidates' } })
    } finally {
      failure.mockRestore()
    }
  })

  it('preserves both caller gates before phonetic search', async () => {
    expect((await get(query, false, {}, signed({ sid: randomUUID(), tenantId: org }))).status).toBe(401)
    expect(await service.listMentionCandidates(sheet, { q: query, resolvePhoneticScope: async () => ({ actorId: prefix + 'no-grant', orgId: org }) }))
      .toEqual({ items: [literalResult] })
    const noRead = signed({ userId: prefix + 'no-grant', sid: noReadSid, tenantId: org })
    for (const alias of [false, true]) expect((await get(query, alias, {}, noRead)).status).toBe(403)
    await sql('UPDATE meta_sheets SET deleted_at=now() WHERE id=$1', [sheet])
    try {
      for (const alias of [false, true]) expect((await get(query, alias)).status).toBe(404)
    } finally {
      await sql('UPDATE meta_sheets SET deleted_at=NULL WHERE id=$1', [sheet])
    }
  })

  it('finds surname-mode late matches beyond 1,000 direct readers and applies the response probe', async () => {
    const lateResult = await get('shanmeiqi')
    expect(lateResult.body.data.items).toEqual([{ id: late, label: '单美琪', subtitle: email(late) }])
    const page = await get('chenmingyuan', true, { limit: '200' })
    expect(page.body).toEqual({ ok: true, data: {
      items: extraIds.slice(0, 50).map((id) => ({ userId: id, displayName: '陈明远' })),
      limit: 50, query: 'chenmingyuan', hasMore: true, requiresQuery: false, minQueryLength: 1,
    } })
    expect((await get('  ')).body.data).toEqual({ items: [], total: 0, limit: 50, query: '', hasMore: false, requiresQuery: true, minQueryLength: 1 })
  })
})
