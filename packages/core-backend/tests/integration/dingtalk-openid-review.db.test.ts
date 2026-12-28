import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as bcrypt from 'bcryptjs'
import express from 'express'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { run } from '../../scripts/dingtalk-login-repair-main'
import { exchangeCodeForUser } from '../../src/auth/dingtalk-oauth'
import { authService } from '../../src/auth/AuthService'
import {
  applyDingTalkRepair, previewDingTalkRepair, previewDingTalkRepairRecovery,
  rollbackDingTalkRepair, verifyDingTalkRepair,
} from '../../src/auth/dingtalk-identity-repair'
import { query } from '../../src/db/pg'
import { decryptStoredSecretValue } from '../../src/security/encrypted-secrets'
import { adminUsersRouter } from '../../src/routes/admin-users'

const provider = vi.hoisted(() => ({ config: vi.fn(), exchange: vi.fn(), profile: vi.fn() }))
vi.mock('../../src/integrations/dingtalk/client', async original => ({
  ...(await original<Record<string, unknown>>()),
  readDingTalkOauthConfig: provider.config,
  exchangeCodeForUserAccessToken: provider.exchange,
  fetchDingTalkCurrentUser: provider.profile,
}))

const path = '/api/admin/users/dingtalk-openid/review'
const feature = 'DINGTALK_OPENID_REVIEW_ENABLED'
afterEach(() => vi.unstubAllEnvs())

async function fixture(blank = false) {
  vi.stubEnv(feature, 'true')
  // The adjacent repair suite checks every encrypted journal row on this shared integration database.
  vi.stubEnv('ENCRYPTION_KEY', 'synthetic-repair-key-'.repeat(5))
  vi.stubEnv('ENCRYPTION_SALT', 'synthetic-repair-salt-'.repeat(3))
  const admin = randomUUID(), target = randomUUID(), account = randomUUID(), source = randomUUID()
  const corp = 'corp-' + target, org = 'review-' + target, email = target + '@example.invalid'
  const password = 'Synthetic-' + randomUUID()
  const unionId = 'union-' + target, openId = 'candidate-' + target + '-next'
  const old = blank ? null : 'previous-' + target + '-prev'
  await query(`INSERT INTO users(id,username,email,name,password_hash,is_active,is_admin,activation_status,local_password_set)
    VALUES($1,$1,$2,'Synthetic member',$3,true,false,'activated',true),
          ($4,$4,$5,'Synthetic admin',$3,true,true,'activated',true)`,
  [target, email, await bcrypt.hash(password, 4), admin, admin + '@example.invalid'])
  await query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'admin')", [admin])
  await query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$3,true),($2,$3,true)', [admin, target, org])
  await query(`INSERT INTO directory_integrations(id,name,provider,corp_id,org_id,config,status,sync_enabled)
    VALUES($1,$2,'dingtalk',$3,$4,'{"appKey":"synthetic-review"}','active',false)`, [source, org, corp, org])
  await query(`INSERT INTO directory_accounts(id,integration_id,corp_id,external_user_id,union_id,external_key,name)
    VALUES($1,$2,$3,$4,$5,$4,'Synthetic')`, [account, source, corp, target, unionId])
  await query(`INSERT INTO directory_account_links(directory_account_id,local_user_id,link_status,match_strategy)
    VALUES($1,$2,'linked','manual_admin')`, [account, target])
  await query(`INSERT INTO user_external_identities(provider,external_key,local_user_id,corp_id,provider_union_id,provider_open_id)
    VALUES('dingtalk',$1,$2,$3,$4,$5)`, [corp + ':' + (old ?? unionId), target, corp, unionId, old])
  await query("INSERT INTO user_external_auth_grants(provider,local_user_id,enabled) VALUES('dingtalk',$1,true)", [target])
  provider.config.mockReturnValue({ corpId: corp, clientId: 'synthetic-review', clientSecret: 'unused', redirectUri: 'https://example.invalid/callback' })
  provider.exchange.mockReset().mockResolvedValue({ accessToken: 'synthetic-test' })
  provider.profile.mockReset().mockResolvedValue({ openId, unionId })
  const app = express()
  app.use(express.json(), adminUsersRouter())
  const login = async (id: string) => {
    const result = await authService.login(id, password)
    if (!result) throw new Error('synthetic login failed')
    return result.token
  }
  const jwt = await login(admin)
  const call = (body: Record<string, unknown>, token = jwt) =>
    request(app).post(path).set('Authorization', 'Bearer ' + token).send(body)
  const capabilities = async () => {
    const response = await request(app).get('/api/admin/access-presets').set('Authorization', 'Bearer ' + jwt).expect(200)
    return response.body.data.capabilities
  }
  const row = { email, openId }
  async function review() {
    const { body, headers } = await call({ ...row, mode: 'preview' }).expect(200)
    expect(headers['cache-control']).toBe('no-store')
    expect(body).toEqual({ ok: true, data: {
      action: blank ? 'fill' : 'replace', userId: target, name: 'Synthetic member',
      previousSuffix: blank ? null : 'prev', nextSuffix: 'next', preview: expect.any(String),
    } })
    return { ...row, mode: 'confirm', userId: target, preview: body.data.preview, confirm: body.data.action }
  }
  async function confirm() {
    const { body } = await call(await review()).expect(200)
    expect(body).toEqual({ ok: true, data: { reviewCode: expect.any(String), expires: expect.any(Number) } })
    return body.data.reviewCode as string
  }
  const verify = (code: string) => verifyDingTalkRepair(target, password, 'synthetic', admin, password, code)
  const state = async () => (await query(`SELECT i.provider_open_id, g.enabled,
    (SELECT COUNT(*)::int FROM dingtalk_login_repairs WHERE user_id=$1) AS repairs
    FROM user_external_identities i JOIN user_external_auth_grants g ON g.provider=i.provider AND g.local_user_id=i.local_user_id
    WHERE i.local_user_id=$1 AND i.provider='dingtalk'`, [target])).rows
  return { admin, target, account, source, org, corp, password, old, row, unionId, login, call, review, confirm, verify, state, capabilities }
}

if (process.env.EXPECT_DB === '1') it('requires the real database', () => expect(process.env.DATABASE_URL).toBeTruthy())
describe.runIf(process.env.DATABASE_URL)('admin OpenID review', () => {
  it.each([false, true])('keeps the browser read-only and requires a matching private scan (blank=%s)', async blank => {
    const f = await fixture(blank)
    const session = await f.login(f.target)
    const token = randomUUID()
    await query(`INSERT INTO multitable_api_tokens(id,name,token_hash,token_prefix,scopes,created_by,revoked)
      VALUES($1,'synthetic OpenID token',$1,$1,'["records:read"]',$2,false)`, [token, f.target])
    const tokenState = async () => (await query(
      'SELECT revoked,revoked_at IS NOT NULL AS stamped FROM multitable_api_tokens WHERE id=$1', [token],
    )).rows
    const code = await f.confirm()
    expect(await tokenState()).toEqual([{ revoked: false, stamped: false }])
    expect(provider.exchange).not.toHaveBeenCalled()
    expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: true, repairs: 0 }])
    await expect(previewDingTalkRepair(code)).rejects.toThrow()
    provider.profile.mockResolvedValueOnce({ openId: 'different-' + f.row.openId, unionId: f.unionId })
    await expect(f.verify(code)).rejects.toThrow('REPAIR_APPROVAL_REQUIRED')
    provider.profile.mockResolvedValueOnce({ openId: f.row.openId, unionId: 'different-' + f.unionId })
    await expect(f.verify(code)).rejects.toThrow()
    expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: true, repairs: 0 }])
    const proof = await f.verify(code)
    expect(JSON.parse(decryptStoredSecretValue(proof)).purpose).toBe('dingtalk-login-repair-reviewed-v1')
    const plan = await previewDingTalkRepair(proof)
    expect(plan.identitySuffix).toBe('next')
    const result = await applyDingTalkRepair(proof, plan.digest, 'apply')
    expect(await f.state()).toEqual([{ provider_open_id: f.row.openId, enabled: true, repairs: 1 }])
    expect(await authService.verifyToken(session)).toBeNull()
    expect(await tokenState()).toEqual([{ revoked: true, stamped: true }])
    expect((await query(`SELECT action,action_details FROM audit_logs
      WHERE resource_id=$1 AND event_type='DINGTALK_LOGIN_REPAIR'`, [result.id])).rows)
      .toEqual([{ action: 'apply', action_details: { actorId: f.admin, source: 'openid_review' } }])
    expect((await exchangeCodeForUser('synthetic-fresh')).localUserId).toBe(f.target)
    await expect(applyDingTalkRepair(proof, plan.digest, 'apply')).rejects.toThrow()
    const recovery = await previewDingTalkRepairRecovery(result.id, f.admin, f.password, 'rollback')
    await rollbackDingTalkRepair(result.id, f.admin, recovery.digest, 'rollback', f.password)
    expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: true, repairs: 1 }])
    await expect(f.verify(code)).rejects.toThrow()
  })
  it('passes only the confirmed proposal through the private verify, preview and apply inputs', async () => {
    const f = await fixture()
    const reviewCode = await f.confirm()
    const dir = await mkdtemp(join(tmpdir(), 'openid-review-'))
    const file = join(dir, 'input.json'), out = join(dir, 'proof.json')
    const write = (body: object) => writeFile(file, JSON.stringify(body), { mode: 0o600 })
    const verify = () => run(['verify', file, out])
    try {
      const fields = { actorId: f.admin, userId: f.target, password: f.password, actorPassword: f.password, code: 'synthetic', reviewCode }
      await write({ ...fields, openId: f.row.openId })
      await expect(verify()).rejects.toThrow('REPAIR_INPUT_INVALID')
      await write({ ...fields, reviewCode: 'invalid' })
      await expect(verify()).rejects.toThrow('REPAIR_APPROVAL_REQUIRED')
      expect(provider.exchange).not.toHaveBeenCalled()
      await write(fields)
      expect(await verify()).toEqual({
        verified: true, expiresWithReview: true, localSessionIssued: false, businessRowsChanged: false,
      })
      expect((await lstat(out)).mode & 0o777).toBe(0o600)
      const plan = await run(['preview', out]) as { digest: string; identitySuffix: string }
      expect(plan.identitySuffix).toBe('next')
      expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: true, repairs: 0 }])
      await write({ ...JSON.parse(await readFile(out, 'utf8')), digest: plan.digest, confirm: 'apply' })
      await run(['apply', file])
      expect(await f.state()).toEqual([{ provider_open_id: f.row.openId, enabled: true, repairs: 1 }])
    } finally {
      await rm(dir, { recursive: true })
    }
  })
  it('expires the preview, review and private proof together without issuing another five minutes', async () => {
    const f = await fixture()
    const preview = await f.review()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 120_000)
    try {
      const { body } = await f.call(preview).expect(200)
      const proof = await f.verify(body.data.reviewCode)
      const plan = await previewDingTalkRepair(proof)
      expect(provider.exchange).toHaveBeenCalledTimes(1)
      clock.mockReturnValue(now + 301_000)
      await f.call(preview).expect(409)
      await expect(f.verify(body.data.reviewCode)).rejects.toThrow('REPAIR_APPROVAL_REQUIRED')
      await expect(applyDingTalkRepair(proof, plan.digest, 'apply')).rejects.toThrow('REPAIR_PROOF_INVALID')
      expect(provider.exchange).toHaveBeenCalledTimes(1)
      expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: true, repairs: 0 }])
    } finally {
      clock.mockRestore()
    }
  })
  it('matches an exported member without email only by the exact user ID', async () => {
    const f = await fixture()
    await query('UPDATE users SET email=NULL WHERE id=$1', [f.target])
    const body = { mode: 'preview', openId: f.row.openId }
    await f.call(body).expect(422, { ok: false, error: { code: 'OPENID_REVIEW_INVALID' } })
    await f.call({ ...body, userId: f.target, email: f.row.email }).expect(409)
    const { body: result } = await f.call({ ...body, userId: f.target }).expect(200)
    expect(result.data.userId).toBe(f.target)
    const { body: receipt } = await f.call({
      userId: f.target, mode: 'confirm', openId: f.row.openId, preview: result.data.preview, confirm: 'replace',
    }).expect(200)
    const proof = await f.verify(receipt.data.reviewCode)
    expect((await previewDingTalkRepair(proof)).identitySuffix).toBe('next')
    expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: true, repairs: 0 }])
  })
  it('rejects stale, mismatched, additional or multiple targets and keeps values out of errors', async () => {
    const f = await fixture()
    const confirmed = await f.review()
    for (const changed of [
      { confirm: 'fill' }, { openId: 'other-' + f.row.openId }, { userId: f.admin },
      { preview: 'invalid' }, { preview: confirmed.preview, mode: 'preview' }, { proof: 'forbidden' }, { password: 'forbidden' },
      { items: [confirmed] }, { openId: '=formula' }, { openId: 3 }, { openId: '' },
    ]) {
      const res = await f.call({ ...confirmed, ...changed })
      expect([409, 422]).toContain(res.status)
      expect(JSON.stringify(res.body)).not.toContain(f.row.openId)
      expect(res.body.ok).toBe(false)
      expect(res.body.data).toBeUndefined()
    }
    await f.call(confirmed, await f.login(f.admin)).expect(409)
    await query("UPDATE users SET name='Changed' WHERE id=$1", [f.target])
    await f.call(confirmed).expect(409)
    expect(provider.exchange).not.toHaveBeenCalled()
    expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: true, repairs: 0 }])
  })
  it('blocks ordinary users, cross-org members, another owner and missing directory witnesses', async () => {
    const f = await fixture()
    const req = { ...f.row, mode: 'preview' }
    await f.call(req, '').expect(401)
    await f.call(req, await f.login(f.target)).expect(403)
    await f.call({ ...req, openId: f.old }).expect(200, { ok: true, data: { action: 'unchanged' } })
    await query('UPDATE user_orgs SET is_active=false WHERE user_id=$1', [f.target])
    await f.call(req).expect(409)
    await query('UPDATE user_orgs SET is_active=true WHERE user_id=$1', [f.target])
    await query(`INSERT INTO user_external_identities(provider,external_key,local_user_id,corp_id,provider_open_id)
      VALUES('dingtalk',$1,$2,$3,$4)`, [f.corp + ':' + f.row.openId, f.admin, f.corp, f.row.openId])
    await f.call(req).expect(409, { ok: false, error: { code: 'OPENID_REVIEW_CONFLICT' } })
    await query("DELETE FROM user_external_identities WHERE provider='dingtalk' AND local_user_id=$1", [f.admin])
    await query("UPDATE directory_accounts SET union_id=NULL WHERE id=$1", [f.account])
    await f.call(req).expect(409)
    expect(provider.exchange).not.toHaveBeenCalled()
  })
  it('refuses self, mismatched enterprise, disabled grants and an unavailable feature', async () => {
    const f = await fixture()
    const req = { ...f.row, mode: 'preview' }
    await f.call({ ...req, email: f.admin + '@example.invalid' }).expect(409)
    await query('UPDATE directory_integrations SET corp_id=$1 WHERE id=$2', ['other-' + f.corp, f.source])
    await f.call(req).expect(409)
    await query('UPDATE directory_integrations SET corp_id=$1 WHERE id=$2', [f.corp, f.source])
    await query("UPDATE user_external_auth_grants SET enabled=false WHERE provider='dingtalk' AND local_user_id=$1", [f.target])
    await f.call(req).expect(409, { ok: false, error: { code: 'OPENID_REVIEW_NOT_READY' } })
    expect(await f.capabilities()).toEqual({ explicitNamespaceAdmission: true, dingTalkOpenIdReview: true })
    for (const value of [undefined, 'TRUE', '1', 'true ']) {
      vi.stubEnv(feature, value)
      expect(await f.capabilities()).toEqual({ explicitNamespaceAdmission: true })
      await f.call(req).expect(404, { ok: false, error: { code: 'NOT_FOUND' } })
    }
    expect(provider.exchange).not.toHaveBeenCalled()
    expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: false, repairs: 0 }])
  })
  it('rejects an active directory in a different organization and revocation of the operator role', async () => {
    const f = await fixture()
    const req = { ...f.row, mode: 'preview' }
    const second = 'other-' + f.org
    await query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [f.target, second])
    await query('UPDATE directory_integrations SET org_id=$1 WHERE id=$2', [second, f.source])
    await f.call(req).expect(409, { ok: false, error: { code: 'OPENID_REVIEW_REFUSED' } })
    await query('UPDATE directory_integrations SET org_id=$1 WHERE id=$2', [f.org, f.source])
    const code = await f.confirm()
    await query("DELETE FROM user_roles WHERE user_id=$1 AND role_id='admin'", [f.admin])
    await query("UPDATE users SET is_admin=false,role='user' WHERE id=$1", [f.admin])
    await f.call(req).expect(403)
    await expect(f.verify(code)).rejects.toThrow('REPAIR_OPERATOR_REQUIRED')
    expect(provider.exchange).not.toHaveBeenCalled()
    expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: true, repairs: 0 }])
  })
  it('rejects a changed organization after verification and a switched off feature before apply', async () => {
    const f = await fixture()
    const code = await f.confirm()
    const proof = await f.verify(code)
    const plan = await previewDingTalkRepair(proof)
    await query("UPDATE user_orgs SET is_active=false WHERE user_id=$1", [f.admin])
    await expect(applyDingTalkRepair(proof, plan.digest, 'apply')).rejects.toThrow()
    await query("UPDATE user_orgs SET is_active=true WHERE user_id=$1", [f.admin])
    vi.stubEnv(feature, 'TRUE')
    await f.call({ ...f.row, mode: 'preview' }).expect(404)
    await expect(f.verify(code)).rejects.toThrow()
    await expect(applyDingTalkRepair(proof, plan.digest, 'apply')).rejects.toThrow()
    expect(await f.state()).toEqual([{ provider_open_id: f.old, enabled: true, repairs: 0 }])
  })
})
