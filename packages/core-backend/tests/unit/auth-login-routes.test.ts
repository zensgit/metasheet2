import { randomUUID } from 'node:crypto'
import type { Request, Response } from 'express'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { expectedExclusiveDeclaration, isUserAccessTimeoutStatement } from '../helpers/user-access-declaration'
import { UserAccessDeadlineError } from '../../src/auth/user-access-lock'
import { USER_ACCESS_OUTCOME_UNKNOWN_CODE, UserAccessOutcomeUnknownError } from '../../src/auth/user-access-transaction'

const authServiceMocks = vi.hoisted(() => ({
  login: vi.fn(),
  register: vi.fn(),
  refreshToken: vi.fn(),
  switchOrdinarySessionOrg: vi.fn(),
  verifyToken: vi.fn(),
  sessionExpiresAt: vi.fn((iat: number) => iat + 86400),
  createToken: vi.fn(),
  readTokenPayload: vi.fn(),
  resolveSessionTenantId: vi.fn(),
  listActiveMembershipOrgIds: vi.fn(),
}))

const inviteTokenMocks = vi.hoisted(() => ({
  verifyInviteToken: vi.fn(),
}))

const pgMocks = vi.hoisted(() => ({
  query: vi.fn(),
}))

const readWebSelection = vi.hoisted(() => vi.fn(async (): Promise<null | {
  id: string; revision: string; config: { corpId: string; clientId: string; clientSecret: string; redirectUri: string }
}> => null))
vi.mock('../../src/auth/directory-web-login', async (original) => ({
  ...await original<typeof import('../../src/auth/directory-web-login')>(), readDirectoryWebLogin: readWebSelection,
}))

const ordinarySource = vi.hoisted(() => ({
  connectionId: null, orgId: null, corpId: null, configuredCorp: null, appKey: 'test-app', explicit: false, strict: false,
}))
const issuerClient = vi.hoisted(() => ({
  afterWork: vi.fn(),
  query: vi.fn(async (sql: string) => {
    if (sql.trimStart().startsWith('SELECT') && sql.includes('floor(extract(epoch')) return { rows: [{ issued_at: 1800000000 }] }
    if (sql.includes('FROM users')) return { rows: [{ id: 'test-user' }] }
    if (sql.startsWith('SET TRANSACTION')) return { rows: [] }
    // The forced password change declares the user, then writes the password, on this client.
    if (/^SELECT pg_advisory_xact_lock(_shared)?\(\$1::int4, \$2::int4\)$/.test(sql)) return { rows: [] }
    // The declaration bounds its wait before the locks and the timeouts of the transaction after them.
    if (/^SELECT (?:setting AS previous,\s+)?set_config\((?:'lock_timeout'|name),/.test(sql)) return { rows: [{ previous: '0' }] }
    if (sql.includes('must_change_password = FALSE')) return { rows: [] }
    // The session watermark of the forced password change is written on the same transaction.
    if (sql.includes('INSERT INTO user_session_revocations')) return { rows: [{ revoked_after: '2026-03-13T00:10:00.000Z', updated_at: '2026-03-13T00:10:00.000Z', updated_by: 'user-1', reason: 'password-change-required-cleared', watermark_us: passwordChangeWatermark.timestampUs, row_version: passwordChangeWatermark.rowVersion }] }
    throw new Error('Unexpected issuer query')
  }),
}))
vi.mock('../../src/auth/dingtalk-login-source', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/auth/dingtalk-login-source')>(),
  resolveDingTalkLoginSource: vi.fn(async () => ordinarySource),
  checkOrdinaryDingTalkSource: vi.fn(async () => undefined),
}))

const bcryptMocks = vi.hoisted(() => ({
  hash: vi.fn(),
  compare: vi.fn(),
}))

const sessionMocks = vi.hoisted(() => ({
  revokeUserSessions: vi.fn(),
  passwordChangeSessionIssuedAt: vi.fn(),
}))

const passwordChangeTime = Date.parse('2026-03-13T00:10:00.000Z')
const passwordChangeWatermark = { timestampUs: String(passwordChangeTime * 1000 + 123456), rowVersion: '42' }
const passwordChangeIssuedAt = Math.floor(passwordChangeTime / 1000) + 1

const activationMocks = vi.hoisted(() => ({
  activatePendingUser: vi.fn(),
}))

const auditMocks = vi.hoisted(() => ({
  auditLog: vi.fn(),
}))

const sessionRegistryMocks = vi.hoisted(() => ({
  createUserSession: vi.fn(),
  listUserSessions: vi.fn(),
  getUserSession: vi.fn(),
  revokeUserSession: vi.fn(),
  touchUserSession: vi.fn(),
}))

const dingtalkOauthMocks = vi.hoisted(() => ({
  isDingTalkConfigured: vi.fn(),
  getDingTalkRuntimeStatus: vi.fn(),
  generateState: vi.fn(),
  buildAuthUrl: vi.fn(),
  validateState: vi.fn(),
  exchangeCodeForUser: vi.fn(),
  exchangeEnterpriseAuthCodeForUser: vi.fn(),
  exchangeCodeForDingTalkProfile: vi.fn(),
  readDingTalkLoginContext: vi.fn(),
  bindDingTalkIdentityToUser: vi.fn(),
  unbindSelfManagedDingTalkIdentity: vi.fn(),
  DingTalkLoginPolicyError: class DingTalkLoginPolicyError extends Error {
    statusCode: number
    code: string

    constructor(message: string, options: { statusCode?: number; code?: string } = {}) {
      super(message)
      this.name = 'DingTalkLoginPolicyError'
      this.statusCode = options.statusCode ?? 403
      this.code = options.code ?? 'policy_denied'
    }
  },
}))

const rbacMocks = vi.hoisted(() => ({
  listUserPermissions: vi.fn(),
  isAdmin: vi.fn(),
}))

vi.mock('../../src/auth/AuthService', () => ({
  authService: authServiceMocks,
}))

vi.mock('../../src/auth/invite-tokens', () => ({
  verifyInviteToken: inviteTokenMocks.verifyInviteToken,
}))

vi.mock('../../src/db/pg', () => ({
  query: pgMocks.query,
  transaction: async (work: (client: typeof issuerClient) => Promise<unknown>) => {
    const result = await work(issuerClient)
    await issuerClient.afterWork()
    return result
  },
}))

vi.mock('bcryptjs', () => bcryptMocks)

// Only the watermark write is replaced: how its outcome is answered is the code under test.
vi.mock('../../src/auth/session-revocation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/auth/session-revocation')>()),
  revokeUserSessions: sessionMocks.revokeUserSessions,
  passwordChangeSessionIssuedAt: sessionMocks.passwordChangeSessionIssuedAt,
}))

vi.mock('../../src/auth/user-activate', () => ({
  activatePendingUser: activationMocks.activatePendingUser,
}))

vi.mock('../../src/audit/audit', () => ({
  auditLog: auditMocks.auditLog,
}))

vi.mock('../../src/auth/session-registry', () => ({
  createUserSession: sessionRegistryMocks.createUserSession,
  listUserSessions: sessionRegistryMocks.listUserSessions,
  getUserSession: sessionRegistryMocks.getUserSession,
  revokeUserSession: sessionRegistryMocks.revokeUserSession,
  touchUserSession: sessionRegistryMocks.touchUserSession,
}))

vi.mock('../../src/auth/dingtalk-oauth', () => ({
  isDingTalkConfigured: dingtalkOauthMocks.isDingTalkConfigured,
  getDingTalkRuntimeStatus: dingtalkOauthMocks.getDingTalkRuntimeStatus,
  generateState: dingtalkOauthMocks.generateState,
  buildAuthUrl: dingtalkOauthMocks.buildAuthUrl,
  validateState: dingtalkOauthMocks.validateState,
  exchangeCodeForUser: dingtalkOauthMocks.exchangeCodeForUser,
  exchangeEnterpriseAuthCodeForUser: dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser,
  exchangeCodeForDingTalkProfile: dingtalkOauthMocks.exchangeCodeForDingTalkProfile,
  readDingTalkLoginContext: dingtalkOauthMocks.readDingTalkLoginContext,
  bindDingTalkIdentityToUser: dingtalkOauthMocks.bindDingTalkIdentityToUser,
  unbindSelfManagedDingTalkIdentity: dingtalkOauthMocks.unbindSelfManagedDingTalkIdentity,
  DingTalkLoginPolicyError: dingtalkOauthMocks.DingTalkLoginPolicyError,
}))

vi.mock('../../src/rbac/service', () => ({
  listUserPermissions: rbacMocks.listUserPermissions,
  isAdmin: rbacMocks.isAdmin,
}))

// The REAL transport error classes: auth.ts classifies them with instanceof (R-41), so a hand-rolled
// look-alike class would silently take the fallback arm and prove nothing.
vi.mock('../../src/integrations/dingtalk/client', async () => {
  const transport = await vi.importActual<typeof import('../../src/integrations/dingtalk/transport')>(
    '../../src/integrations/dingtalk/transport',
  )
  return {
    DingTalkBusinessError: transport.DingTalkBusinessError,
    DingTalkRequestError: transport.DingTalkRequestError,
  }
})

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { DingTalkBusinessError, DingTalkRequestError } from '../../src/integrations/dingtalk/transport'
import { ACCOUNT_ACTIVATION_INVALID_CODE, ACCOUNT_PENDING_ACTIVATION_CODE } from '../../src/auth/user-activation'
import { markRequestStrict } from '../../src/org/multi-org-mode'
import { authRouter } from '../../src/routes/auth'
import express from 'express'
import request from 'supertest'
import { jwtAuthMiddleware, isWhitelisted } from '../../src/auth/jwt-middleware'
import { usePinnedServer } from '../utils/pinned-server'

const actorInputsAbsent = {
  schema_name: 'public',
  version_column: false,
  version_ready: false,
  establishments: false,
  bindings: false,
  version_fn: false,
  establishment_fn: false,
  browser_fn: false,
  version_trigger: false,
  establishment_truncate: false,
  browser_truncate: false,
  establishment_row: false,
  browser_row: false,
}

function createMockResponse() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    headersSent: false,
    set: vi.fn().mockReturnThis(),
    status(code: number) {
      this.statusCode = code
      return this
    },
    json(payload: unknown) {
      this.body = payload
      this.headersSent = true
      return this
    },
  } as Response & {
    statusCode: number
    body: unknown
    headersSent: boolean
  }
}

async function invokeRoute(
  method: 'get' | 'post',
  path: string,
  options: {
    strict?: boolean
    headers?: Record<string, string>
    query?: Record<string, unknown>
    params?: Record<string, string>
    body?: Record<string, unknown>
  } = {},
) {
  const layer = authRouter.stack.find((entry) => entry.route?.path === path && entry.route?.methods?.[method])
  if (!layer?.route?.stack) throw new Error(`Route ${method.toUpperCase()} ${path} not found`)

  const req = {
    method: method.toUpperCase(),
    url: path,
    headers: options.headers ?? {},
    query: options.query ?? {},
    params: options.params ?? {},
    body: options.body ?? {},
    user: undefined,
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Request
  if (options.strict) markRequestStrict(req, true)

  const res = createMockResponse()

  for (const routeLayer of layer.route.stack) {
    await new Promise<void>((resolve, reject) => {
      try {
        const maybePromise = routeLayer.handle(req, res, (error?: unknown) => {
          if (error) reject(error)
          else resolve()
        })
        if (maybePromise && typeof maybePromise.then === 'function') {
          Promise.resolve(maybePromise).then(() => resolve()).catch(reject)
        } else if (res.headersSent || routeLayer.handle.length < 3) {
          resolve()
        }
      } catch (error) {
        reject(error)
      }
    })
    if (res.headersSent) break
  }

  return res
}

describe('explicit session organization routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authServiceMocks.verifyToken.mockResolvedValue({ id: 'actor', tenantId: 'org-a' })
    authServiceMocks.listActiveMembershipOrgIds.mockResolvedValue(['org-a', 'org-b'])
    authServiceMocks.switchOrdinarySessionOrg.mockResolvedValue({ kind: 'ok', token: 'signed-new-token', user: { id: 'actor', tenantId: 'org-b' } })
    authServiceMocks.readTokenPayload.mockReturnValue({ sid: 'session', exp: 2000000000 })
    authServiceMocks.createToken.mockReturnValue('signed-new-token')
    sessionRegistryMocks.createUserSession.mockResolvedValue({id:'synthetic-session'})
  })

  it('lists only the authenticated actor memberships, ignoring submitted actor selectors', async () => {
    const res = await invokeRoute('get', '/session-orgs', {
      headers: { authorization: 'Bearer current', 'x-user-id': 'other' }, query: { userId: 'other' },
    })
    expect(res.statusCode).toBe(200)
    expect(authServiceMocks.listActiveMembershipOrgIds).toHaveBeenCalledWith('actor')
    expect(res.body).toEqual({ success: true, data: { orgs: ['org-a', 'org-b'], currentOrgId: 'org-a' } })
  })

  it('remints only after checking active membership for the authenticated actor', async () => {
    const res = await invokeRoute('post', '/session-org', {
      headers: { authorization: 'Bearer current' }, body: { orgId: 'org-b' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ success: true, data: { token: 'signed-new-token', currentOrgId: 'org-b', user: { id: 'actor', tenantId: 'org-b' } } })
    expect(authServiceMocks.switchOrdinarySessionOrg).toHaveBeenCalledWith('current', { id: 'actor', tenantId: 'org-a' }, 'org-b', expect.any(Object))
  })

  it('fences the reminted session on the authenticated access generation and returns 409 when it moved', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({ id: 'actor', tenantId: 'org-a', access_generation: 3 })
    authServiceMocks.switchOrdinarySessionOrg.mockResolvedValue({ kind: 'changed' })
    const res = await invokeRoute('post', '/session-org', {
      headers: { authorization: 'Bearer current' }, body: { orgId: 'org-b' },
    })
    expect(authServiceMocks.switchOrdinarySessionOrg).toHaveBeenCalledWith('current', expect.objectContaining({ access_generation: 3 }), 'org-b', expect.any(Object))
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual({ success: false, error: 'Authentication changed; please sign in again', code: 'authentication_changed' })
  })

  it.each(['non-member', 'revoked-member'])('refuses %s without token or session writes', async () => {
    authServiceMocks.switchOrdinarySessionOrg.mockResolvedValue({ kind: 'not_member' })
    const res = await invokeRoute('post', '/session-org', {
      headers: { authorization: 'Bearer current' }, body: { orgId: 'org-b' },
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toEqual({ success: false, error: 'Not a member of the requested organization', code: 'SESSION_ORG_NOT_MEMBER' })
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
  })

  it.each([{}, { orgId: '' }, { orgId: 'org-b', userId: 'other' }])('rejects a missing or expanded selector %j', async body => {
    const res = await invokeRoute('post', '/session-org', { headers: { authorization: 'Bearer current' }, body })
    expect(res.statusCode).toBe(400)
    expect(authServiceMocks.switchOrdinarySessionOrg).not.toHaveBeenCalled()
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
  })

  it('requires a real bearer authentication result, not an actor header', async () => {
    const res = await invokeRoute('post', '/session-org', { headers: { 'x-user-id': 'actor' }, body: { orgId: 'org-b' } })
    expect(res.statusCode).toBe(401)
    expect(authServiceMocks.switchOrdinarySessionOrg).not.toHaveBeenCalled()
  })
})

describe('auth login routes', () => {
  const selfServiceDisabledBody = {
    success: false,
    error: 'Self-service DingTalk identity changes are unavailable. Please contact an administrator.',
    code: 'self_service_disabled',
  }

  beforeEach(() => {
    vi.unstubAllEnvs()
    authServiceMocks.login.mockReset()
    authServiceMocks.register.mockReset()
    authServiceMocks.refreshToken.mockReset()
    authServiceMocks.verifyToken.mockReset()
    authServiceMocks.createToken.mockReset()
    authServiceMocks.readTokenPayload.mockReset()
    authServiceMocks.resolveSessionTenantId.mockReset()
    authServiceMocks.resolveSessionTenantId.mockResolvedValue(undefined)
    inviteTokenMocks.verifyInviteToken.mockReset()
    pgMocks.query.mockReset()
    bcryptMocks.hash.mockReset()
    bcryptMocks.compare.mockReset()
    sessionMocks.revokeUserSessions.mockReset()
    sessionMocks.passwordChangeSessionIssuedAt.mockReset().mockResolvedValue(passwordChangeIssuedAt)
    activationMocks.activatePendingUser.mockReset()
    dingtalkOauthMocks.readDingTalkLoginContext.mockImplementation(async () => ({ config: { corpId: dingtalkOauthMocks.getDingTalkRuntimeStatus().corpId } }))
    auditMocks.auditLog.mockReset()
    sessionRegistryMocks.createUserSession.mockReset().mockResolvedValue({id:'synthetic-session'})
    sessionRegistryMocks.listUserSessions.mockReset()
    sessionRegistryMocks.getUserSession.mockReset()
    sessionRegistryMocks.revokeUserSession.mockReset()
    sessionRegistryMocks.touchUserSession.mockReset()
    dingtalkOauthMocks.isDingTalkConfigured.mockReset()
    dingtalkOauthMocks.getDingTalkRuntimeStatus.mockReset()
    dingtalkOauthMocks.generateState.mockReset()
    dingtalkOauthMocks.buildAuthUrl.mockReset()
    dingtalkOauthMocks.validateState.mockReset()
    dingtalkOauthMocks.exchangeCodeForUser.mockReset()
    dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser.mockReset()
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockReset()
    dingtalkOauthMocks.bindDingTalkIdentityToUser.mockReset()
    dingtalkOauthMocks.unbindSelfManagedDingTalkIdentity.mockReset()
    dingtalkOauthMocks.unbindSelfManagedDingTalkIdentity.mockResolvedValue(true)
    rbacMocks.listUserPermissions.mockReset()
    rbacMocks.isAdmin.mockReset()
    dingtalkOauthMocks.getDingTalkRuntimeStatus.mockReturnValue({
      configured: true,
      available: true,
      corpId: 'ding-corp',
      allowedCorpIds: [],
      requireGrant: false,
      autoLinkEmail: false,
      autoProvision: false,
      unavailableReason: null,
    })
  })

  const unavailable = { success: false, error: 'Authentication is temporarily unavailable.', code: 'AUTH_UNAVAILABLE' }

  it.each([
    ['get', '/me'], ['get', '/verify'], ['post', '/logout'], ['get', '/session-orgs'], ['get', '/users'],
  ] as const)('answers 503 when %s %s cannot check the session', async (method, path) => {
    authServiceMocks.verifyToken.mockRejectedValueOnce(new Error('Connection lost'))
    const response = await invokeRoute(method, path, { headers: { authorization: 'Bearer token' } })
    expect(authServiceMocks.verifyToken).toHaveBeenCalledWith('token', { throwOnReadFailure: true })
    expect(response.statusCode).toBe(503)
    expect(response.body).toEqual(unavailable)
    expect(sessionRegistryMocks.revokeUserSession).not.toHaveBeenCalled()
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
  })

  it('keeps strict organization checks when /me cannot read the session', async () => {
    authServiceMocks.verifyToken.mockRejectedValueOnce(new Error('Connection lost'))
    const response = await invokeRoute('get', '/me', { strict: true, headers: { authorization: 'Bearer token' } })
    expect(authServiceMocks.verifyToken).toHaveBeenCalledWith('token', { multiOrgStrict: true, throwOnReadFailure: true })
    expect(response.statusCode).toBe(503)
    expect(response.body).toEqual(unavailable)
  })

  it('uses the busy refresh response for a lost database connection', async () => {
    authServiceMocks.refreshToken.mockRejectedValueOnce(Object.assign(new Error(), { code: 'AUTH_UNAVAILABLE' }))
    const response = await invokeRoute('post', '/refresh-token', { body: { token: 'token' } })
    expect(response.statusCode).toBe(503)
    expect(response.set).toHaveBeenCalledWith('Retry-After', '1')
    expect(response.body).toEqual({ success: false, error: 'Token refresh unavailable', code: 'SESSION_REFRESH_UNAVAILABLE' })
  })

  it('returns feature payload on successful login', async () => {
    authServiceMocks.login.mockResolvedValue({
      user: {
        id: 'user-1',
        email: 'admin@example.com',
        name: 'Admin',
        role: 'admin',
        permissions: ['attendance:admin', 'workflow:read'],
        created_at: new Date('2026-03-13T00:00:00.000Z'),
        updated_at: new Date('2026-03-13T00:00:00.000Z'),
      },
      token: 'jwt-login-token',
    })

    const response = await invokeRoute('post', '/login', {
      body: {
        email: 'admin@example.com',
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(200)
    expect((response.body as Record<string, any>).data.token).toBe('jwt-login-token')
    expect((response.body as Record<string, any>).data.features).toMatchObject({
      attendance: true,
      workflow: expect.any(Boolean),
      attendanceAdmin: true,
    })
  })

  function stubAllElearningCapabilitiesOn() {
    vi.stubEnv('ELEARNING_CONTENT_ENABLED', 'true')
    vi.stubEnv('ELEARNING_ASSIGNMENT_ENABLED', 'true')
    vi.stubEnv('ELEARNING_ASSESSMENT_ENABLED', 'true')
    vi.stubEnv('ELEARNING_INCENTIVE_ENABLED', 'true')
    vi.stubEnv('ELEARNING_ANALYTICS_ENABLED', 'true')
    vi.stubEnv('ELEARNING_MEDIA_ENABLED', 'true')
  }

  async function loginAdminForElearningPayload() {
    authServiceMocks.login.mockResolvedValue({
      user: {
        id: 'user-1',
        email: 'admin@example.com',
        name: 'Admin',
        role: 'admin',
        permissions: ['attendance:admin', 'elearning:admin'],
        created_at: new Date('2026-03-13T00:00:00.000Z'),
        updated_at: new Date('2026-03-13T00:00:00.000Z'),
      },
      token: 'jwt-login-token',
    })
    return invokeRoute('post', '/login', {
      body: {
        email: 'admin@example.com',
        password: 'WelcomePass9A',
      },
    })
  }

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['TRUE', 'TRUE'],
    ['1', '1'],
    ['yes', 'yes'],
    ['true-with-trailing-space', 'true '],
    ['true-with-leading-space', ' true'],
  ] as const)(
    'admin + all capability flags on + master %s keeps elearning false',
    async (_label, master) => {
      stubAllElearningCapabilitiesOn()
      if (master !== undefined) vi.stubEnv('ELEARNING_ENABLED', master)
      else delete process.env.ELEARNING_ENABLED
      const response = await loginAdminForElearningPayload()
      expect(response.statusCode).toBe(200)
      expect((response.body as Record<string, any>).data.features.elearning).toBe(false)
      expect((response.body as Record<string, any>).data.features.attendanceAdmin).toBe(true)
    },
  )

  it('admin + all capability flags on + exact master true yields elearning true', async () => {
    stubAllElearningCapabilitiesOn()
    vi.stubEnv('ELEARNING_ENABLED', 'true')
    const response = await loginAdminForElearningPayload()
    expect(response.statusCode).toBe(200)
    expect((response.body as Record<string, any>).data.features.elearning).toBe(true)
    expect((response.body as Record<string, any>).data.features.attendanceAdmin).toBe(true)
  })

  it.each(['true', 'true ', 'TRUE', 'false', undefined])('only advertises directed grade sharing for literal true (%s)', async flag => {
    stubAllElearningCapabilitiesOn()
    vi.stubEnv('ELEARNING_ENABLED', 'true')
    vi.stubEnv('ELEARNING_GRADE_SHARING_ENABLED', flag ?? '')
    if (flag === undefined) delete process.env.ELEARNING_GRADE_SHARING_ENABLED
    const response = await loginAdminForElearningPayload()
    expect(response.statusCode).toBe(200)
    const payload: unknown = JSON.parse(JSON.stringify(response.body))
    expect(payload).toHaveProperty('data.features.elearning', true)
    if (flag === 'true') expect(payload).toHaveProperty('data.features.elearningGradeSharing', true)
    else expect(payload).not.toHaveProperty('data.features.elearningGradeSharing')
  })

  // Tasks: the web shows 任务, its badge and /tasks only when the session says tasks=true, which
  // must be exactly when TASKS_ENABLED is the literal 'true' (the same predicate that mounts
  // /api/tasks). Checked on both session payload producers the web reads: login and /me.
  const TASKS_FLAG_CASES = [
    ['unset', undefined, false],
    ['empty', '', false],
    ['TRUE', 'TRUE', false],
    ['1', '1', false],
    ['leading space', ' true', false],
    ['trailing space', 'true ', false],
    ['false', 'false', false],
    ['exact true', 'true', true],
  ] as const

  it.each(TASKS_FLAG_CASES)('publishes attendance handling mode on login for %s', async (_label, value, expected) => {
    const saved = process.env.ATTENDANCE_APPROVAL_CENTER_ENABLED
    if (value === undefined) delete process.env.ATTENDANCE_APPROVAL_CENTER_ENABLED
    else process.env.ATTENDANCE_APPROVAL_CENTER_ENABLED = value
    try {
      const response = await loginAdminForElearningPayload()
      expect(response.statusCode).toBe(200)
      expect((response.body as Record<string, any>).data.features.attendanceApprovalCenter).toBe(expected)
    } finally {
      if (saved === undefined) delete process.env.ATTENDANCE_APPROVAL_CENTER_ENABLED
      else process.env.ATTENDANCE_APPROVAL_CENTER_ENABLED = saved
    }
  })

  async function withTasksEnabledEnv<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
    const had = Object.prototype.hasOwnProperty.call(process.env, 'TASKS_ENABLED')
    const previous = process.env.TASKS_ENABLED
    if (value === undefined) delete process.env.TASKS_ENABLED
    else process.env.TASKS_ENABLED = value
    try {
      return await run()
    } finally {
      if (had) process.env.TASKS_ENABLED = previous
      else delete process.env.TASKS_ENABLED
    }
  }

  it.each(TASKS_FLAG_CASES)('login as an administrator with TASKS_ENABLED %s (%j): features.tasks is %s', async (_label, value, expected) => {
    const response = await withTasksEnabledEnv(value, () => loginAdminForElearningPayload())
    expect(response.statusCode).toBe(200)
    const features = (response.body as Record<string, any>).data.features
    expect(features.tasks).toBe(expected)
    // The administrator's other role-derived features are unaffected: tasks is not inferred from role.
    expect(features.attendanceAdmin).toBe(true)
  })

  it.each(TASKS_FLAG_CASES)('/me for an administrator with TASKS_ENABLED %s (%j): features.tasks is %s', async (_label, value, expected) => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
      permissions: [],
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })
    const response = await withTasksEnabledEnv(value, () => invokeRoute('get', '/me', {
      headers: { authorization: 'Bearer live-token' },
    }))
    expect(response.statusCode).toBe(200)
    expect((response.body as Record<string, any>).data.features.tasks).toBe(expected)
  })

  // R-69 1b-iii (I4 verifier F2): the rule editor offers run_integration_job only when the session says
  // integrationAutomationRunAction=true, which must be exactly when INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED is the
  // literal 'true' (the same predicate as the save gate and the executor's per-trigger check). Login and /me.
  const RUN_ACTION_FLAG = 'INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED'
  const RUN_ACTION_FLAG_CASES = [
    ['unset', undefined, false],
    ['empty', '', false],
    ['TRUE', 'TRUE', false],
    ['1', '1', false],
    ['leading space', ' true', false],
    ['trailing space', 'true ', false],
    ['false', 'false', false],
    ['exact true', 'true', true],
  ] as const

  async function withRunActionEnv<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
    const had = Object.prototype.hasOwnProperty.call(process.env, RUN_ACTION_FLAG)
    const previous = process.env[RUN_ACTION_FLAG]
    if (value === undefined) delete process.env[RUN_ACTION_FLAG]
    else process.env[RUN_ACTION_FLAG] = value
    try {
      return await run()
    } finally {
      if (had) process.env[RUN_ACTION_FLAG] = previous
      else delete process.env[RUN_ACTION_FLAG]
    }
  }

  it.each(RUN_ACTION_FLAG_CASES)('login as an administrator with INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED %s (%j): features.integrationAutomationRunAction is %s', async (_label, value, expected) => {
    const response = await withRunActionEnv(value, () => loginAdminForElearningPayload())
    expect(response.statusCode).toBe(200)
    const features = (response.body as Record<string, any>).data.features
    expect(features.integrationAutomationRunAction).toBe(expected)
    // Not inferred from role: the administrator's role-derived features are unaffected.
    expect(features.attendanceAdmin).toBe(true)
  })

  it.each(RUN_ACTION_FLAG_CASES)('/me for an administrator with INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED %s (%j): features.integrationAutomationRunAction is %s', async (_label, value, expected) => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
      permissions: [],
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })
    const response = await withRunActionEnv(value, () => invokeRoute('get', '/me', {
      headers: { authorization: 'Bearer live-token' },
    }))
    expect(response.statusCode).toBe(200)
    expect((response.body as Record<string, any>).data.features.integrationAutomationRunAction).toBe(expected)
  })

  // iPaaS S3-a1: the switches of the call_connection save gate, each surfaced on its own.
  it.each([
    ['MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT', 'fieldRetypeConvert', 'integrationAutomationCallConnection'],
    ['INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'integrationAutomationCallConnection', 'automationStepOutputs'],
    ['AUTOMATION_STEP_OUTPUTS_ENABLED', 'automationStepOutputs', 'integrationAutomationCallConnection'],
    ['INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED', 'integrationAutomationCallConnectionSchedule', 'integrationAutomationCallConnection'],
    ['INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'integrationAutomationRowWriteBack', 'integrationAutomationCallConnection'],
    ['INTEGRATION_AUTOMATION_ROW_FILL_ENABLED', 'integrationAutomationRowFill', 'integrationAutomationRowWriteBack'],
    ['INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'integrationAutomationStepOnError', 'integrationAutomationCallConnection'],
    ['INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'integrationAutomationStepConditions', 'integrationAutomationStepOnError'],
    ['INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED', 'integrationAutomationBranchSteps', 'integrationAutomationStepConditions'],
  ])('%s turns on features.%s, only as the exact literal, and not features.%s', async (flag, feature, other) => {
    for (const [, value, expected] of RUN_ACTION_FLAG_CASES) {
      vi.stubEnv(flag, value)
      try {
        const features = ((await loginAdminForElearningPayload()).body as Record<string, any>).data.features
        expect([features[feature], features[other]], String(value)).toEqual([expected, false])
      } finally {
        vi.unstubAllEnvs()
      }
    }
  })

  // R-69 1c: the rule editor offers integration.run_finished only when the session says
  // integrationAutomationRunEvent=true, which must be exactly when INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED is the
  // literal 'true' (the same predicate as publish, receipt and dispatch). Login and /me; independent of the action key.
  const RUN_EVENT_FLAG = 'INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED'

  async function withRunEventEnv<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
    const had = Object.prototype.hasOwnProperty.call(process.env, RUN_EVENT_FLAG)
    const previous = process.env[RUN_EVENT_FLAG]
    if (value === undefined) delete process.env[RUN_EVENT_FLAG]
    else process.env[RUN_EVENT_FLAG] = value
    try {
      return await run()
    } finally {
      if (had) process.env[RUN_EVENT_FLAG] = previous
      else delete process.env[RUN_EVENT_FLAG]
    }
  }

  it.each(RUN_ACTION_FLAG_CASES)('login as an administrator with INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED %s (%j): features.integrationAutomationRunEvent is %s', async (_label, value, expected) => {
    const response = await withRunEventEnv(value, () => loginAdminForElearningPayload())
    expect(response.statusCode).toBe(200)
    const features = (response.body as Record<string, any>).data.features
    expect(features.integrationAutomationRunEvent).toBe(expected)
    expect(features.attendanceAdmin).toBe(true)
  })

  it.each(RUN_ACTION_FLAG_CASES)('/me for an administrator with INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED %s (%j): features.integrationAutomationRunEvent is %s', async (_label, value, expected) => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
      permissions: [],
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })
    const response = await withRunEventEnv(value, () => invokeRoute('get', '/me', {
      headers: { authorization: 'Bearer live-token' },
    }))
    expect(response.statusCode).toBe(200)
    expect((response.body as Record<string, any>).data.features.integrationAutomationRunEvent).toBe(expected)
  })

  it('accepts a generic identifier payload for login', async () => {
    authServiceMocks.login.mockResolvedValue({
      user: {
        id: 'user-1',
        email: null,
        username: 'liqing',
        mobile: '13900001234',
        name: '李青',
        role: 'user',
        permissions: ['attendance:read'],
        created_at: new Date('2026-03-13T00:00:00.000Z'),
        updated_at: new Date('2026-03-13T00:00:00.000Z'),
      },
      token: 'jwt-login-token',
    })

    const response = await invokeRoute('post', '/login', {
      body: {
        identifier: 'liqing',
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(authServiceMocks.login).toHaveBeenCalledWith(
      'liqing',
      'WelcomePass9A',
      expect.objectContaining({
        ipAddress: '127.0.0.1',
      }),
    )
  })

  it('honors env-tuned login rate limit thresholds', async () => {
    vi.stubEnv('AUTH_LOGIN_MAX_ATTEMPTS', '1')
    vi.stubEnv('AUTH_LOGIN_BLOCK_DURATION_MS', '2500')
    authServiceMocks.login.mockResolvedValue(null)

    const body = {
      email: 'rate-limit-env@example.com',
      password: 'WrongPass9A',
    }

    const firstResponse = await invokeRoute('post', '/login', { body })
    const secondResponse = await invokeRoute('post', '/login', { body })

    expect(firstResponse.statusCode).toBe(401)
    expect(secondResponse.statusCode).toBe(429)
    expect((secondResponse.body as Record<string, any>).retryAfter).toBe(3)
    expect(authServiceMocks.login).toHaveBeenCalledTimes(1)
  })

  it('forwards x-tenant-id into the normal login flow', async () => {
    authServiceMocks.login.mockResolvedValue({
      user: {
        id: 'user-1',
        email: 'admin@example.com',
        name: 'Admin',
        role: 'admin',
        permissions: ['attendance:admin'],
        tenantId: 'tenant_42',
        created_at: new Date('2026-03-13T00:00:00.000Z'),
        updated_at: new Date('2026-03-13T00:00:00.000Z'),
      },
      token: 'jwt-login-token',
    })

    const response = await invokeRoute('post', '/login', {
      headers: {
        'x-tenant-id': 'tenant_42',
      },
      body: {
        email: 'admin@example.com',
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(authServiceMocks.login).toHaveBeenCalledWith(
      'admin@example.com',
      'WelcomePass9A',
      expect.objectContaining({
        tenantId: 'tenant_42',
      }),
    )
  })

  it('forwards tenantId from the login request body into the normal login flow', async () => {
    authServiceMocks.login.mockResolvedValue({
      user: {
        id: 'user-1',
        email: 'admin@example.com',
        name: 'Admin',
        role: 'admin',
        permissions: ['attendance:admin'],
        tenantId: 'tenant_42',
        created_at: new Date('2026-03-13T00:00:00.000Z'),
        updated_at: new Date('2026-03-13T00:00:00.000Z'),
      },
      token: 'jwt-login-token',
    })

    const response = await invokeRoute('post', '/login', {
      body: {
        email: 'admin@example.com',
        password: 'WelcomePass9A',
        tenantId: 'tenant_42',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(authServiceMocks.login).toHaveBeenCalledWith(
      'admin@example.com',
      'WelcomePass9A',
      expect.objectContaining({
        tenantId: 'tenant_42',
      }),
    )
  })

  it('marks login responses that require a password change', async () => {
    authServiceMocks.login.mockResolvedValue({
      user: {
        id: 'user-1',
        email: 'admin@example.com',
        name: 'Admin',
        role: 'admin',
        permissions: ['attendance:admin'],
        must_change_password: true,
        created_at: new Date('2026-03-13T00:00:00.000Z'),
        updated_at: new Date('2026-03-13T00:00:00.000Z'),
      },
      token: 'jwt-login-token',
    })

    const response = await invokeRoute('post', '/login', {
      body: {
        email: 'admin@example.com',
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(200)
    expect((response.body as Record<string, any>).data.passwordChangeRequired).toBe(true)
  })

  it('issues a dev token with an optional tenant claim', async () => {
    const response = await invokeRoute('get', '/dev-token', {
      query: {
        userId: 'dev-user',
        tenantId: 'tenant_42',
        roles: 'admin',
        perms: '*:*',
      },
    })

    expect(response.statusCode).toBe(200)
    expect((response.body as Record<string, any>).payload).toMatchObject({
      id: 'dev-user',
      tenantId: 'tenant_42',
      roles: ['admin'],
      perms: ['*:*'],
    })
    expect(sessionRegistryMocks.createUserSession).toHaveBeenCalledWith(
      'dev-user',
      expect.objectContaining({
        sessionId: expect.any(String),
        ipAddress: '127.0.0.1',
      }),
    )
  })

  it('returns feature payload on me for a valid token', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })

    const response = await invokeRoute('get', '/me', {
      headers: {
        authorization: 'Bearer live-token',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(authServiceMocks.verifyToken).toHaveBeenCalledWith('live-token', { throwOnReadFailure: true })
    expect((response.body as Record<string, any>).data.features.attendance).toBe(true)
  })

  it('changes password for an authenticated session that is forced to rotate password', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
      must_change_password: true,
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })
    bcryptMocks.hash.mockResolvedValue('hashed-password')
    sessionMocks.revokeUserSessions.mockResolvedValue({ watermark: passwordChangeWatermark })
    authServiceMocks.createToken.mockReturnValue('fresh-token')
    authServiceMocks.readTokenPayload.mockReturnValue({
      sub: 'user-1',
      sid: 'fresh-session',
      exp: Math.floor(new Date('2026-03-14T00:00:00.000Z').getTime() / 1000),
    })
    pgMocks.query
      .mockResolvedValueOnce({ rows: [actorInputsAbsent] })
      .mockResolvedValueOnce({ rows: [] })
    issuerClient.query.mockClear()

    const response = await invokeRoute('post', '/password/change', {
      headers: {
        authorization: 'Bearer live-token',
        'user-agent': 'Vitest',
      },
      body: {
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(200)
    // One transaction: the user is declared (gate, then the user key) before the password write.
    const onTransaction = issuerClient.query.mock.calls.filter(([sql]) => !isUserAccessTimeoutStatement(sql))
    const written = onTransaction.findIndex(([sql]) => String(sql).includes('must_change_password = FALSE'))
    expect(onTransaction.slice(0, written)).toEqual(expectedExclusiveDeclaration(['user-1']).map(({ sql, params }) => [sql, params]))
    // The wait of the declaration is bounded by what is left of the request, and so is the rest of the transaction.
    const timeouts = issuerClient.query.mock.calls.filter(([sql]) => isUserAccessTimeoutStatement(sql))
    expect(timeouts).toHaveLength(2)
    for (const [, params] of timeouts) {
      expect((params as number[])[0]).toBeGreaterThan(0)
      expect((params as number[])[0]).toBeLessThanOrEqual(5000)
    }
    expect(String(timeouts[1][0])).toContain("'statement_timeout'")
    expect(onTransaction[written]).toEqual([expect.stringContaining('local_password_set = TRUE'), ['hashed-password', 'user-1']])
    expect(pgMocks.query.mock.calls.some(([sql]) => String(sql).includes('must_change_password = FALSE'))).toBe(false)
    // The session watermark is the next and last statement of the same transaction: it commits with
    // the password. No second transaction is opened for it.
    expect(onTransaction.slice(written + 1)).toEqual([[expect.stringContaining('INSERT INTO user_session_revocations'), ['user-1', 'user-1', 'password-change-required-cleared']]])
    expect(String(onTransaction[written + 1][0])).toContain('clock_timestamp()')
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect(sessionMocks.passwordChangeSessionIssuedAt).toHaveBeenCalledWith('user-1', passwordChangeWatermark)
    expect(authServiceMocks.createToken).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'user-1',
        must_change_password: false,
      }),
      expect.objectContaining({
        sid: expect.any(String),
        issuedAt: passwordChangeIssuedAt,
      }),
    )
    expect(sessionRegistryMocks.createUserSession).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        sessionId: expect.any(String),
        expiresAt: '2026-03-14T00:10:01.000Z',
        ipAddress: '127.0.0.1',
        userAgent: 'Vitest',
        expectedAccessGeneration: 0,
        expectedRevocation: passwordChangeWatermark,
      }),
    )
    expect((response.body as Record<string, any>).data.passwordChangeRequired).toBe(false)
    expect((response.body as Record<string, any>).data.token).toBe('fresh-token')
  })

  it('forced password change: a wait for the account that runs out is a retryable busy answer and the password is not written', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({ id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', permissions: [], must_change_password: true, access_generation: 4 })
    bcryptMocks.hash.mockResolvedValue('hashed-password')
    pgMocks.query.mockResolvedValueOnce({ rows: [actorInputsAbsent] }).mockResolvedValue({ rows: [] })
    issuerClient.query.mockClear()
    issuerClient.query.mockImplementationOnce(async () => ({ rows: [{ previous: '0' }] }))
      .mockImplementationOnce(async () => ({ rows: [] }))
      .mockImplementationOnce(async () => { throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }) })

    const response = await invokeRoute('post', '/password/change', {
      headers: { authorization: 'Bearer live-token', 'user-agent': 'Vitest' },
      body: { password: 'WelcomePass9A' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.body).toEqual({ success: false, error: 'The account is busy; retry this change.', code: 'USER_ACCESS_BUSY', details: { retryable: true } })
    expect(issuerClient.query.mock.calls.some(([sql]) => String(sql).includes('must_change_password = FALSE'))).toBe(false)
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
  })

  it('forced password change: a watermark that cannot be written fails the change with it, and no session is issued', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({ id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', permissions: [], must_change_password: true, access_generation: 4 })
    bcryptMocks.hash.mockResolvedValue('hashed-password')
    pgMocks.query.mockResolvedValueOnce({ rows: [actorInputsAbsent] }).mockResolvedValue({ rows: [] })
    issuerClient.query.mockClear()
    const answer = issuerClient.query.getMockImplementation()!
    issuerClient.query.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO user_session_revocations')) throw Object.assign(new Error('relation "user_session_revocations" does not exist'), { code: '42P01' })
      return answer(sql)
    })
    let response: Awaited<ReturnType<typeof invokeRoute>>
    try {
      response = await invokeRoute('post', '/password/change', {
        headers: { authorization: 'Bearer live-token', 'user-agent': 'Vitest' },
        body: { password: 'WelcomePass9A' },
      })
    } finally {
      issuerClient.query.mockImplementation(answer)
    }

    // The failure is raised inside the transaction that wrote the password: both go together.
    const statements = issuerClient.query.mock.calls.map(([sql]) => String(sql))
    const written = statements.findIndex((sql) => sql.includes('must_change_password = FALSE'))
    expect(written).toBeGreaterThan(-1)
    expect(statements.slice(written + 1).filter((sql) => !isUserAccessTimeoutStatement(sql))).toEqual([expect.stringContaining('INSERT INTO user_session_revocations')])
    expect(response.statusCode).toBe(500)
    expect(JSON.stringify(response.body)).not.toContain('user_session_revocations')
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
  })

  it('does not issue a session when the forced password change commit is unconfirmed', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({ id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', permissions: [], must_change_password: true, access_generation: 4 })
    bcryptMocks.hash.mockResolvedValue('hashed-password')
    pgMocks.query.mockResolvedValueOnce({ rows: [actorInputsAbsent] }).mockResolvedValue({ rows: [] })
    issuerClient.afterWork.mockRejectedValueOnce(new UserAccessOutcomeUnknownError())

    const response = await invokeRoute('post', '/password/change', {
      headers: { authorization: 'Bearer live-token', 'user-agent': 'Vitest' },
      body: { password: 'WelcomePass9A' },
    })

    expect(response.statusCode).toBe(503)
    expect(response.body).toEqual({
      success: false,
      error: 'The change may have taken effect; check the current state before trying again.',
      code: 'USER_ACCESS_OUTCOME_UNKNOWN',
      details: { retryable: false },
    })
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
  })

  it('fences the forced password change session with the access generation read at authentication', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
      must_change_password: true,
      access_generation: 4,
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })
    bcryptMocks.hash.mockResolvedValue('hashed-password')
    sessionMocks.revokeUserSessions.mockResolvedValue({ watermark: passwordChangeWatermark })
    authServiceMocks.createToken.mockReturnValue('fresh-token')
    authServiceMocks.readTokenPayload.mockReturnValue({
      sub: 'user-1',
      sid: 'fresh-session',
      exp: Math.floor(new Date('2026-03-14T00:00:00.000Z').getTime() / 1000),
    })
    pgMocks.query.mockResolvedValueOnce({ rows: [actorInputsAbsent] }).mockResolvedValue({ rows: [] })

    const response = await invokeRoute('post', '/password/change', {
      headers: { authorization: 'Bearer live-token' },
      body: { password: 'WelcomePass9A' },
    })

    expect(response.statusCode).toBe(200)
    expect(sessionRegistryMocks.createUserSession).toHaveBeenCalledTimes(1)
    expect(sessionRegistryMocks.createUserSession).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ expectedAccessGeneration: 4 }),
    )
    expect((response.body as Record<string, any>).data.token).toBe('fresh-token')
  })

  it('returns 409 authentication_changed and no token when the generation moved during a forced password change', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
      must_change_password: true,
      access_generation: 3,
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })
    bcryptMocks.hash.mockResolvedValue('hashed-password')
    sessionMocks.revokeUserSessions.mockResolvedValue({ watermark: passwordChangeWatermark })
    authServiceMocks.createToken.mockReturnValue('fresh-token')
    authServiceMocks.readTokenPayload.mockReturnValue({
      sub: 'user-1',
      sid: 'fresh-session',
      exp: Math.floor(new Date('2026-03-14T00:00:00.000Z').getTime() / 1000),
    })
    sessionRegistryMocks.createUserSession.mockResolvedValue(null)
    pgMocks.query.mockResolvedValueOnce({ rows: [actorInputsAbsent] }).mockResolvedValue({ rows: [] })

    const response = await invokeRoute('post', '/password/change', {
      headers: { authorization: 'Bearer live-token' },
      body: { password: 'WelcomePass9A' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.body).toEqual({
      success: false,
      error: 'Authentication changed; please sign in again with the new password',
      code: 'authentication_changed',
    })
    // The password write and the session revocation stay committed; only the re-issued session is refused.
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
    expect(issuerClient.query).toHaveBeenCalledWith(
      expect.stringContaining('must_change_password = FALSE'),
      ['hashed-password', 'user-1'],
    )
    expect(issuerClient.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_session_revocations'),
      ['user-1', 'user-1', 'password-change-required-cleared'],
    )
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect(sessionRegistryMocks.createUserSession).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ sessionId: expect.any(String), expectedAccessGeneration: 3 }),
    )
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
  })

  it('rejects a forced password change that hits the weak-pattern rule with the weak_pattern reason code', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
      must_change_password: true,
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })

    const response = await invokeRoute('post', '/password/change', {
      headers: {
        authorization: 'Bearer live-token',
      },
      body: {
        password: '123456Asd',
      },
    })

    expect(response.statusCode).toBe(400)
    expect(response.body).toEqual({
      success: false,
      error: 'Password does not meet requirements',
      details: ['Password contains a common weak pattern'],
      reasons: ['weak_pattern'],
    })
    expect(bcryptMocks.hash).not.toHaveBeenCalled()
  })

  it('rejects password-change calls when the session is not marked for forced rotation', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
      must_change_password: false,
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })

    const response = await invokeRoute('post', '/password/change', {
      headers: {
        authorization: 'Bearer live-token',
      },
      body: {
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(403)
    expect((response.body as Record<string, any>).error.code).toBe('PASSWORD_CHANGE_NOT_REQUIRED')
  })

  it('disables plm in feature payload when ENABLE_PLM=0', async () => {
    vi.stubEnv('PRODUCT_MODE', 'plm-workbench')
    vi.stubEnv('ENABLE_PLM', '0')

    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'admin',
      permissions: ['attendance:admin'],
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    })

    const response = await invokeRoute('get', '/me', {
      headers: {
        authorization: 'Bearer live-token',
      },
    })

    expect(response.statusCode).toBe(200)
    expect((response.body as Record<string, any>).data.features).toMatchObject({
      plm: false,
      mode: 'platform',
    })
  })

  it('lists current user sessions and exposes currentSessionId', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
    })
    authServiceMocks.readTokenPayload.mockReturnValue({
      sub: 'user-1',
      sid: 'session-current',
    })
    sessionRegistryMocks.listUserSessions.mockResolvedValue([
      {
        id: 'session-current',
        userId: 'user-1',
        issuedAt: '2026-03-13T08:00:00.000Z',
        expiresAt: '2026-03-14T08:00:00.000Z',
        lastSeenAt: '2026-03-13T08:30:00.000Z',
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
        ipAddress: '127.0.0.1',
        userAgent: 'Vitest',
        createdAt: '2026-03-13T08:00:00.000Z',
        updatedAt: '2026-03-13T08:30:00.000Z',
      },
    ])

    const response = await invokeRoute('get', '/sessions', {
      headers: {
        authorization: 'Bearer live-token',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(authServiceMocks.readTokenPayload).toHaveBeenCalledWith('live-token')
    expect(sessionRegistryMocks.listUserSessions).toHaveBeenCalledWith('user-1')
    expect((response.body as Record<string, any>).data.currentSessionId).toBe('session-current')
    expect((response.body as Record<string, any>).data.items).toHaveLength(1)
  })

  it('revokes one owned session from the self-service session center', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
    })
    sessionRegistryMocks.getUserSession.mockResolvedValue({
      id: 'session-other',
      userId: 'user-1',
      issuedAt: '2026-03-13T08:00:00.000Z',
      expiresAt: '2026-03-14T08:00:00.000Z',
      lastSeenAt: '2026-03-13T08:30:00.000Z',
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest',
      createdAt: '2026-03-13T08:00:00.000Z',
      updatedAt: '2026-03-13T08:30:00.000Z',
    })
    sessionRegistryMocks.revokeUserSession.mockResolvedValue({
      id: 'session-other',
      userId: 'user-1',
      issuedAt: '2026-03-13T08:00:00.000Z',
      expiresAt: '2026-03-14T08:00:00.000Z',
      lastSeenAt: '2026-03-13T08:30:00.000Z',
      revokedAt: '2026-03-13T09:00:00.000Z',
      revokedBy: 'user-1',
      revokeReason: 'self-session-logout',
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest',
      createdAt: '2026-03-13T08:00:00.000Z',
      updatedAt: '2026-03-13T09:00:00.000Z',
    })

    const response = await invokeRoute('post', '/sessions/:sessionId/logout', {
      headers: {
        authorization: 'Bearer live-token',
      },
      params: {
        sessionId: 'session-other',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(sessionRegistryMocks.getUserSession).toHaveBeenCalledWith('session-other')
    expect(sessionRegistryMocks.revokeUserSession).toHaveBeenCalledWith('session-other', {
      revokedBy: 'user-1',
      reason: 'self-session-logout',
    })
    expect((response.body as Record<string, any>).data.sessionId).toBe('session-other')
  })

  it('pings the current session and returns the refreshed record', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
    })
    authServiceMocks.readTokenPayload.mockReturnValue({
      sub: 'user-1',
      sid: 'session-current',
    })
    sessionRegistryMocks.touchUserSession.mockResolvedValue({
      id: 'session-current',
      userId: 'user-1',
      issuedAt: '2026-03-13T08:00:00.000Z',
      expiresAt: '2026-03-14T08:00:00.000Z',
      lastSeenAt: '2026-03-13T09:00:00.000Z',
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest Browser',
      createdAt: '2026-03-13T08:00:00.000Z',
      updatedAt: '2026-03-13T09:00:00.000Z',
    })

    const response = await invokeRoute('post', '/sessions/current/ping', {
      headers: {
        authorization: 'Bearer live-token',
        'user-agent': 'Vitest Browser',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(sessionRegistryMocks.touchUserSession).toHaveBeenCalledWith('session-current', {
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest Browser',
      minIntervalMs: 60_000,
    })
    expect((response.body as Record<string, any>).data.sessionId).toBe('session-current')
    expect((response.body as Record<string, any>).data.lastSeenAt).toBe('2026-03-13T09:00:00.000Z')
  })

  it('reports a failed current-session write without attempting a wider logout', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({ id: randomUUID() })
    authServiceMocks.readTokenPayload.mockReturnValue({ sid: randomUUID() })
    sessionRegistryMocks.revokeUserSession.mockRejectedValueOnce(new Error('Connection lost'))
    const response = await invokeRoute('post', '/logout', { headers: { authorization: 'Bearer token' } })
    expect(response.statusCode).toBe(503)
    expect(response.body).toEqual(unavailable)
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
  })

  it('falls back from a missing session row and reports failure if the all-session watermark is unconfirmed', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({ id: 'user-1' })
    authServiceMocks.readTokenPayload.mockReturnValue({ sub: 'user-1', sid: 'gone' })
    sessionRegistryMocks.revokeUserSession.mockResolvedValue(null)
    sessionMocks.revokeUserSessions.mockRejectedValueOnce(new Error('session watermark write returned no row'))
    const response = await invokeRoute('post', '/logout', { headers: { authorization: 'Bearer token' } })
    expect(sessionRegistryMocks.revokeUserSession).toHaveBeenCalledWith('gone', { revokedBy: 'user-1', reason: 'self-logout' })
    expect(sessionMocks.revokeUserSessions).toHaveBeenCalledWith('user-1', { updatedBy: 'user-1', reason: 'self-logout' })
    expect(response.statusCode).toBe(503)
    expect(response.body).toEqual(unavailable)
  })

  it('prefers current-session revocation on logout when sid is present', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
    })
    authServiceMocks.readTokenPayload.mockReturnValue({
      sub: 'user-1',
      sid: 'session-current',
    })
    sessionRegistryMocks.revokeUserSession.mockResolvedValue({
      id: 'session-current',
      userId: 'user-1',
      issuedAt: '2026-03-13T08:00:00.000Z',
      expiresAt: '2026-03-14T08:00:00.000Z',
      lastSeenAt: '2026-03-13T08:30:00.000Z',
      revokedAt: '2026-03-13T09:00:00.000Z',
      revokedBy: 'user-1',
      revokeReason: 'self-logout',
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest',
      createdAt: '2026-03-13T08:00:00.000Z',
      updatedAt: '2026-03-13T09:00:00.000Z',
    })

    const response = await invokeRoute('post', '/logout', {
      headers: {
        authorization: 'Bearer live-token',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(sessionRegistryMocks.revokeUserSession).toHaveBeenCalledWith('session-current', {
      revokedBy: 'user-1',
      reason: 'self-logout',
    })
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect((response.body as Record<string, any>).data.scope).toBe('current-session')
  })

  it('returns the current-user DingTalk access snapshot', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
    })
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          enabled: true,
          granted_by: 'admin-1',
          created_at: '2026-04-11T12:00:00.000Z',
          updated_at: '2026-04-11T12:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          corp_id: 'dingcorp',
          last_login_at: '2026-04-11T12:00:00.000Z',
          created_at: '2026-04-11T12:00:00.000Z',
          updated_at: '2026-04-11T12:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{ linked_count: 1 }],
      })

    const response = await invokeRoute('get', '/dingtalk/access', {
      headers: {
        authorization: 'Bearer live-token',
      },
    })

    expect(response.statusCode).toBe(200)
    expect((response.body as Record<string, any>).data).toMatchObject({
      available: true,
      userId: 'user-1',
      provider: 'dingtalk',
      directory: {
        linked: true,
        linkedCount: 1,
      },
      grant: {
        exists: true,
        enabled: true,
      },
      identity: {
        exists: true,
        corpId: 'dingcorp',
      },
    })
  })

  describe('B1 self-service refusal matrix', () => {
    it.each(['launch', 'callback', 'unbind'].flatMap(endpoint => [false, true].map(hasToken => ({ endpoint, hasToken }))))(
      'keeps authentication first for $endpoint with hasToken=$hasToken',
      async ({ endpoint, hasToken }) => {
        dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
        dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, intent: 'bind', bindUserId: 'user-1' })
        authServiceMocks.verifyToken.mockResolvedValue(null)
        const response = await invokeRoute(endpoint === 'launch' ? 'get' : 'post', `/dingtalk/${endpoint}`, {
          headers: hasToken ? { authorization: 'Bearer invalid-token' } : {},
          query: { intent: 'bind' },
          body: { code: 'synthetic-code', state: 'old-valid-bind-state' },
        })
        expect(response.statusCode).toBe(401)
        expect(response.body).toEqual({ success: false, error: hasToken ? 'Invalid token' : 'No token provided' })
        expect(pgMocks.query).not.toHaveBeenCalled()
        expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
        expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
        expect(dingtalkOauthMocks.bindDingTalkIdentityToUser).not.toHaveBeenCalled()
        expect(dingtalkOauthMocks.unbindSelfManagedDingTalkIdentity).not.toHaveBeenCalled()
      },
    )

    it.each(['probe', 'configuration', 'intent'])('keeps launch %s precedence before authentication', async priority => {
      const runtimeStatus = { available: priority !== 'configuration', configured: priority !== 'configuration' }
      dingtalkOauthMocks.getDingTalkRuntimeStatus.mockReturnValue(runtimeStatus)
      dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(priority !== 'configuration')
      const response = await invokeRoute('get', '/dingtalk/launch', {
        query: { intent: priority === 'intent' ? 'unknown' : 'bind', ...(priority === 'probe' ? { probe: 'true' } : {}) },
      })
      expect(response.statusCode).toBe(priority === 'probe' ? 200 : priority === 'configuration' ? 503 : 400)
      expect(response.body).toEqual(priority === 'probe'
        ? { success: true, data: runtimeStatus }
        : priority === 'configuration'
          ? { success: false, error: 'DingTalk login is not configured on this server' }
          : { success: false, error: 'Unsupported DingTalk OAuth intent', code: 'invalid_dingtalk_intent' })
      expect(authServiceMocks.verifyToken).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.buildAuthUrl).not.toHaveBeenCalled()
    })

    it.each(['missing-code', 'invalid-state', 'unconfigured'])('keeps callback %s precedence before bind authentication', async priority => {
      dingtalkOauthMocks.validateState.mockResolvedValue({ valid: priority !== 'invalid-state', intent: 'bind', bindUserId: 'user-1', error: 'Invalid or unknown state parameter' })
      dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(priority !== 'unconfigured')
      const response = await invokeRoute('post', '/dingtalk/callback', {
        headers: { authorization: 'Bearer live-token' },
        body: { ...(priority === 'missing-code' ? {} : { code: 'synthetic-code' }), state: 'old-bind-state' },
      })
      expect(response.statusCode).toBe(priority === 'unconfigured' ? 503 : 400)
      expect(response.body).toEqual({
        success: false,
        error: priority === 'missing-code' ? 'Missing required parameter: code' : priority === 'invalid-state' ? 'Invalid or unknown state parameter' : 'DingTalk login is not configured on this server',
      })
      expect(authServiceMocks.verifyToken).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.bindDingTalkIdentityToUser).not.toHaveBeenCalled()
      expect(pgMocks.query).not.toHaveBeenCalled()
      if (priority === 'missing-code') expect(dingtalkOauthMocks.validateState).not.toHaveBeenCalled()
      else expect(dingtalkOauthMocks.validateState).toHaveBeenCalledWith('old-bind-state')
    })

    it.each(
      ['user', 'admin'].flatMap(role => [false, true].flatMap(directoryManaged =>
        ['launch', 'callback', 'unbind'].map(endpoint => ({ role, directoryManaged, endpoint })),
      )),
    )('rejects $endpoint for $role with directoryManaged=$directoryManaged', async ({ role, directoryManaged, endpoint }) => {
      dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
      authServiceMocks.verifyToken.mockResolvedValue({ id: 'user-1', role, permissions: role === 'admin' ? ['*:*'] : [] })
      rbacMocks.isAdmin.mockResolvedValue(role === 'admin')
      pgMocks.query.mockResolvedValue({ rows: [{ linked_count: directoryManaged ? 1 : 0 }] })
      dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, intent: 'bind', bindUserId: 'user-1' })

      const response = await invokeRoute(endpoint === 'launch' ? 'get' : 'post', `/dingtalk/${endpoint}`, {
        headers: { authorization: 'Bearer live-token' },
        query: { intent: 'bind' },
        body: { code: 'synthetic-code', state: 'old-valid-bind-state' },
      })

      expect(response.statusCode).toBe(403)
      expect(response.body).toEqual({
        success: false,
        error: 'Self-service DingTalk identity changes are unavailable. Please contact an administrator.',
        code: 'self_service_disabled',
      })
      expect(authServiceMocks.verifyToken).toHaveBeenCalledWith('live-token', { throwOnReadFailure: true })
      if (endpoint === 'callback') {
        expect(dingtalkOauthMocks.validateState).toHaveBeenCalledTimes(1)
        expect(dingtalkOauthMocks.validateState).toHaveBeenCalledWith('old-valid-bind-state')
        expect(dingtalkOauthMocks.validateState.mock.invocationCallOrder[0]).toBeLessThan(authServiceMocks.verifyToken.mock.invocationCallOrder[0])
      } else {
        expect(dingtalkOauthMocks.validateState).not.toHaveBeenCalled()
      }
      expect(pgMocks.query).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.buildAuthUrl).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.exchangeCodeForUser).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.bindDingTalkIdentityToUser).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.unbindSelfManagedDingTalkIdentity).not.toHaveBeenCalled()
      expect(authServiceMocks.createToken).not.toHaveBeenCalled()
      expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
      expect(sessionRegistryMocks.revokeUserSession).not.toHaveBeenCalled()
      expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
      expect(activationMocks.activatePendingUser).not.toHaveBeenCalled()
    })
  })

  it('refuses self-managed DingTalk unbind without removing the identity', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
    })
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          corp_id: 'dingcorp',
          last_login_at: '2026-04-11T12:00:00.000Z',
          created_at: '2026-04-11T12:00:00.000Z',
          updated_at: '2026-04-11T12:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({ rows: [{ linked_count: 0 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ linked_count: 0 }] })

    const response = await invokeRoute('post', '/dingtalk/unbind', {
      headers: {
        authorization: 'Bearer live-token',
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.body).toEqual(selfServiceDisabledBody)
    expect(dingtalkOauthMocks.unbindSelfManagedDingTalkIdentity).not.toHaveBeenCalled()
    expect(pgMocks.query).not.toHaveBeenCalled()
  })

  it('blocks DingTalk self-unbind when the identity is directory-managed', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
    })
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          corp_id: 'dingcorp',
          last_login_at: '2026-04-11T12:00:00.000Z',
          created_at: '2026-04-11T12:00:00.000Z',
          updated_at: '2026-04-11T12:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({ rows: [{ linked_count: 2 }] })

    const response = await invokeRoute('post', '/dingtalk/unbind', {
      headers: {
        authorization: 'Bearer live-token',
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.body).toEqual(selfServiceDisabledBody)
    expect(pgMocks.query).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.unbindSelfManagedDingTalkIdentity).not.toHaveBeenCalled()
  })

  it('refuses unbind before the transactional directory-managed recheck', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: ['attendance:read'],
    })
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          corp_id: 'dingcorp',
          last_login_at: '2026-04-11T12:00:00.000Z',
          created_at: '2026-04-11T12:00:00.000Z',
          updated_at: '2026-04-11T12:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({ rows: [{ linked_count: 0 }] })
    dingtalkOauthMocks.unbindSelfManagedDingTalkIdentity.mockRejectedValue(
      new dingtalkOauthMocks.DingTalkLoginPolicyError(
        'Current DingTalk identity is directory-managed. Please contact an administrator.',
        {
          statusCode: 409,
          code: 'directory_managed_identity',
        },
      ),
    )

    const response = await invokeRoute('post', '/dingtalk/unbind', {
      headers: {
        authorization: 'Bearer live-token',
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.body).toEqual(selfServiceDisabledBody)
    expect(dingtalkOauthMocks.unbindSelfManagedDingTalkIdentity).not.toHaveBeenCalled()
    expect(pgMocks.query).not.toHaveBeenCalled()
  })

  it('requires authentication before issuing a DingTalk bind auth URL', async () => {
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    authServiceMocks.verifyToken.mockResolvedValue(null)

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: {
        intent: 'bind',
        redirect: '/settings?dingtalk=bound',
      },
    })

    expect(response.statusCode).toBe(401)
    expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.buildAuthUrl).not.toHaveBeenCalled()
  })

  it('refuses a DingTalk bind auth URL for the current user', async () => {
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.generateState.mockResolvedValue('state-bind-1')
    dingtalkOauthMocks.buildAuthUrl.mockReturnValue('https://login.dingtalk.test/oauth-bind')
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: [],
    })

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: {
        intent: 'bind',
        redirect: '/settings?dingtalk=bound',
      },
      headers: {
        authorization: 'Bearer live-token',
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.body).toEqual(selfServiceDisabledBody)
    expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.buildAuthUrl).not.toHaveBeenCalled()
  })

  it('rejects unknown DingTalk launch intents instead of falling back to login', async () => {
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: { intent: 'future-mode' },
    })

    expect(response.statusCode).toBe(400)
    expect((response.body as Record<string, any>).code).toBe('invalid_dingtalk_intent')
    expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
  })

  it('requires an authoritative platform admin to launch activate intent', async () => {
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'role-text-admin',
      email: 'operator@example.com',
      name: 'Operator',
      role: 'admin',
      permissions: [],
    })
    rbacMocks.isAdmin.mockResolvedValue(false)

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: {
        intent: 'activate',
        targetUserId: 'pending-user',
      },
      headers: { authorization: 'Bearer live-token' },
    })

    expect(response.statusCode).toBe(403)
    expect((response.body as Record<string, any>).code).toBe('activate_admin_required')
    expect(pgMocks.query).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
  })

  it('rejects activate launch without a target before querying the target', async () => {
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'platform-admin',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'user',
      permissions: [],
    })
    rbacMocks.isAdmin.mockResolvedValue(true)

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: { intent: 'activate' },
      headers: { authorization: 'Bearer live-token' },
    })

    expect(response.statusCode).toBe(400)
    expect((response.body as Record<string, any>).code).toBe('activate_target_required')
    expect(pgMocks.query).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
  })

  it('binds activate state to the pending target and authoritative admin', async () => {
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.generateState.mockResolvedValue('state-activate-1')
    dingtalkOauthMocks.buildAuthUrl.mockReturnValue('https://login.dingtalk.test/oauth-activate')
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'platform-admin',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'user',
      permissions: [],
    })
    rbacMocks.isAdmin.mockResolvedValue(true)
    pgMocks.query.mockResolvedValueOnce({ rows: [{ id: 'pending-user' }] })

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: {
        intent: 'activate',
        targetUserId: 'pending-user',
        redirect: '/admin/users',
      },
      headers: { authorization: 'Bearer live-token' },
    })

    expect(response.statusCode).toBe(200)
    expect(dingtalkOauthMocks.generateState).toHaveBeenCalledWith({
      redirectPath: '/admin/users',
      intent: 'activate',
      activateUserId: 'pending-user',
      activateAdminUserId: 'platform-admin',
    })
    expect((response.body as Record<string, any>).data.mode).toBe('activate')
  })

  it('rechecks that the state-bound administrator is still active before an activate callback', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      intent: 'activate',
      activateUserId: 'pending-user',
      activateAdminUserId: 'former-admin',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    rbacMocks.isAdmin.mockResolvedValue(true)
    pgMocks.query.mockResolvedValueOnce({
      rows: [{
        is_active: false,
        activation_status: 'activated',
      }],
    })

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: { code: 'auth-code', state: 'state-activate-1' },
    })

    expect(response.statusCode).toBe(403)
    expect((response.body as Record<string, any>).code).toBe('activate_admin_required')
    expect(rbacMocks.isAdmin).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
    expect(activationMocks.activatePendingUser).not.toHaveBeenCalled()
  })

  it('activates the exact DingTalk source before issuing a session', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/admin/users',
      intent: 'activate',
      activateUserId: 'pending-user',
      activateAdminUserId: 'platform-admin',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({
      openId: 'open-1',
      unionId: 'union-1',
      nick: 'Pending Person',
    })
    rbacMocks.isAdmin.mockResolvedValue(true)
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read'])
    let finishActivation!: () => void
    const commit = new Promise<void>(resolve => { finishActivation = resolve })
    activationMocks.activatePendingUser.mockImplementation(async (_input, registerSession) => {
      const session = await registerSession(issuerClient)
      await commit
      return { session }
    })
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          is_active: true,
          activation_status: 'activated',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{ directory_account_id: 'account-1' }],
      })
      .mockResolvedValueOnce({
        rows: [{
          id: 'pending-user',
          email: null,
          name: 'Pending Person',
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      })
      .mockResolvedValueOnce({ rows: [] })
    authServiceMocks.createToken.mockReturnValue('activated-session-token')
    authServiceMocks.readTokenPayload.mockReturnValue(null)

    const responsePromise = invokeRoute('post', '/dingtalk/callback', {
      body: { code: 'auth-code', state: 'state-activate-1' },
    })
    await vi.waitFor(() => {
      expect(activationMocks.activatePendingUser).toHaveBeenCalledTimes(1)
    })
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    expect(sessionRegistryMocks.createUserSession).toHaveBeenCalledTimes(1)
    finishActivation()
    const response = await responsePromise

    expect(response.statusCode).toBe(200)
    expect(dingtalkOauthMocks.exchangeCodeForUser).not.toHaveBeenCalled()
    expect(activationMocks.activatePendingUser).toHaveBeenCalledWith({
      userId: 'pending-user',
      mode: 'sso',
      adminUserId: 'platform-admin',
      directoryAccountId: 'account-1',
      loginSource: ordinarySource,
      enableDingTalkGrant: true,
      expectedDingTalkIdentity: {
        corpId: 'ding-corp',
        openId: 'open-1',
        unionId: 'union-1',
      },
    }, expect.any(Function))
    expect((response.body as Record<string, any>).data).toMatchObject({
      mode: 'activate',
      token: 'activated-session-token',
      redirectPath: '/admin/users',
      user: {
        id: 'pending-user',
        email: '',
      },
    })
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      actorId: 'platform-admin',
      resourceId: 'pending-user',
      meta: {
        mode: 'sso',
        source: 'dingtalk_oauth',
      },
    }))
  })

  it('names the organization of the new session in the audit record of an activate callback', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true, intent: 'activate', activateUserId: 'pending-user', activateAdminUserId: 'platform-admin',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({ openId: 'open-1', unionId: 'union-1', nick: 'Pending Person' })
    rbacMocks.isAdmin.mockResolvedValue(true)
    rbacMocks.listUserPermissions.mockResolvedValue([])
    authServiceMocks.createToken.mockReturnValue('activated-session-token')
    authServiceMocks.readTokenPayload.mockReturnValue(null)
    activationMocks.activatePendingUser.mockImplementation(async (_input, registerSession) => ({ session: await registerSession(issuerClient) }))

    for (const [memberOf, orgId] of [['org-b', 'org-b'], [undefined, undefined]]) {
      authServiceMocks.resolveSessionTenantId.mockResolvedValue(memberOf)
      auditMocks.auditLog.mockClear()
      pgMocks.query
        .mockResolvedValueOnce({ rows: [{ is_active: true, activation_status: 'activated' }] })
        .mockResolvedValueOnce({ rows: [{ directory_account_id: 'account-1' }] })
        .mockResolvedValueOnce({ rows: [{
          id: 'pending-user', email: null, name: 'Pending Person', role: 'user', is_active: true, activation_status: 'activated',
        }] })
        .mockResolvedValueOnce({ rows: [] })
      const response = await invokeRoute('post', '/dingtalk/callback', { body: { code: 'auth-code', state: 'state-activate-1' } })
      expect(response.statusCode).toBe(200)
      expect(auditMocks.auditLog.mock.calls.map(([event]) => event.orgId)).toEqual([orgId])
    }
  })

  it('issues no session when the activate callback source is not an exact match', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      intent: 'activate',
      activateUserId: 'pending-user',
      activateAdminUserId: 'platform-admin',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({
      openId: 'wrong-open',
      unionId: 'wrong-union',
      nick: 'Wrong Person',
    })
    rbacMocks.isAdmin.mockResolvedValue(true)
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          is_active: true,
          activation_status: 'activated',
        }],
      })
      .mockResolvedValueOnce({ rows: [] })

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: { code: 'auth-code', state: 'state-activate-1' },
    })

    expect(response.statusCode).toBe(409)
    expect((response.body as Record<string, any>).code).toBe('activate_source_ineligible')
    expect(activationMocks.activatePendingUser).not.toHaveBeenCalled()
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
  })

  it('activation without configured corp cannot fall back to an unscoped identity', async () => {
    dingtalkOauthMocks.getDingTalkRuntimeStatus.mockReturnValue({ corpId: null })
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      intent: 'activate',
      activateUserId: 'pending-user',
      activateAdminUserId: 'platform-admin',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({
      openId: 'wrong-open',
      unionId: 'wrong-union',
      nick: 'Wrong Person',
    })
    rbacMocks.isAdmin.mockResolvedValue(true)
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          is_active: true,
          activation_status: 'activated',
        }],
      })
      .mockResolvedValueOnce({ rows: [] })

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: { code: 'auth-code', state: 'state-activate-1' },
    })

    expect(response.statusCode).toBe(409)
    expect((response.body as Record<string, any>).code).toBe('activate_source_ineligible')
    expect(activationMocks.activatePendingUser).not.toHaveBeenCalled()
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
  })

  it('DingTalk activation: a wait for the account that runs out is answered 409 busy and retryable, and issues no session', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, intent: 'activate', activateUserId: 'pending-user', activateAdminUserId: 'platform-admin' })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({ openId: 'open-1', unionId: 'union-1', nick: 'Pending Person' })
    rbacMocks.isAdmin.mockResolvedValue(true)
    pgMocks.query
      .mockResolvedValueOnce({ rows: [{ is_active: true, activation_status: 'activated' }] })
      .mockResolvedValueOnce({ rows: [{ directory_account_id: 'account-1' }] })
    activationMocks.activatePendingUser.mockRejectedValue(new UserAccessDeadlineError())

    const response = await invokeRoute('post', '/dingtalk/callback', { body: { code: 'auth-code', state: 'state-activate-1' } })

    expect(response.statusCode).toBe(409)
    expect(response.body).toEqual({ success: false, error: 'The account is busy; start the sign-in again.', code: 'user_access_busy', details: { retryable: true } })
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
  })

  it('DingTalk activation: does not issue a session or invite a retry when the commit is unconfirmed', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, intent: 'activate', activateUserId: 'pending-user', activateAdminUserId: 'platform-admin' })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({ openId: 'open-1', unionId: 'union-1', nick: 'Pending Person' })
    rbacMocks.isAdmin.mockResolvedValue(true)
    pgMocks.query
      .mockResolvedValueOnce({ rows: [{ is_active: true, activation_status: 'activated' }] })
      .mockResolvedValueOnce({ rows: [{ directory_account_id: 'account-1' }] })
    activationMocks.activatePendingUser.mockRejectedValue(new UserAccessOutcomeUnknownError())

    const response = await invokeRoute('post', '/dingtalk/callback', { body: { code: 'auth-code', state: 'state-activate-1' } })

    expect(response.statusCode).toBe(503)
    expect(response.body).toEqual({
      success: false,
      error: 'The change may have taken effect; check the current state before trying again.',
      code: 'USER_ACCESS_OUTCOME_UNKNOWN',
      details: { retryable: false },
    })
    expect(activationMocks.activatePendingUser).toHaveBeenCalledTimes(1)
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('issues no session and hides internal details when activate commit fails', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      intent: 'activate',
      activateUserId: 'pending-user',
      activateAdminUserId: 'platform-admin',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({
      openId: 'open-1',
      unionId: 'union-1',
      nick: 'Pending Person',
    })
    rbacMocks.isAdmin.mockResolvedValue(true)
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          is_active: true,
          activation_status: 'activated',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{ directory_account_id: 'account-1' }],
      })
    activationMocks.activatePendingUser.mockRejectedValue(
      new Error('duplicate key value violates constraint secret_alias_idx'),
    )

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: { code: 'auth-code', state: 'state-activate-1' },
    })

    expect(response.statusCode).toBe(500)
    expect(response.body).toMatchObject({
      success: false,
      error: 'DingTalk activation failed',
      code: 'activate_failed',
    })
    expect(JSON.stringify(response.body)).not.toContain('duplicate key')
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('rejects a bind callback when no session token is provided', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/settings?dingtalk=bound',
      intent: 'bind',
      bindUserId: 'user-1',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: {
        code: 'auth-code',
        state: 'state-bind-1',
      },
    })

    expect(response.statusCode).toBe(401)
    expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.bindDingTalkIdentityToUser).not.toHaveBeenCalled()
  })

  it.each(['', 'user-1'])('rejects a bind callback when target %j does not match the session user', async bindUserId => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/settings?dingtalk=bound',
      intent: 'bind',
      bindUserId,
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-other',
      email: 'other@example.com',
      name: 'Other',
      role: 'user',
      permissions: [],
    })

    const response = await invokeRoute('post', '/dingtalk/callback', {
      headers: {
        authorization: 'Bearer live-token',
      },
      body: {
        code: 'auth-code',
        state: 'state-bind-1',
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.body).toEqual({
      success: false,
      error: 'DingTalk bind session does not match the current user',
      code: 'bind_user_mismatch',
    })
    expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.bindDingTalkIdentityToUser).not.toHaveBeenCalled()
  })

  it('rejects a bind callback when the current user is directory-managed for DingTalk', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/settings?dingtalk=bound',
      intent: 'bind',
      bindUserId: 'user-1',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: [],
    })
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          corp_id: 'dingcorp',
          last_login_at: '2026-04-11T12:00:00.000Z',
          created_at: '2026-04-11T12:00:00.000Z',
          updated_at: '2026-04-11T12:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({ rows: [{ linked_count: 2 }] })

    const response = await invokeRoute('post', '/dingtalk/callback', {
      headers: {
        authorization: 'Bearer live-token',
      },
      body: {
        code: 'auth-code',
        state: 'state-bind-1',
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.body).toEqual(selfServiceDisabledBody)
    expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.bindDingTalkIdentityToUser).not.toHaveBeenCalled()
  })

  it('refuses self-bind before checking whether the DingTalk identity is already bound', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/settings?dingtalk=bound',
      intent: 'bind',
      bindUserId: 'user-1',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: [],
    })
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ linked_count: 0 }] })
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({
      openId: 'open-id-1',
      unionId: 'union-id-1',
      nick: 'Ding User',
      email: 'manager@example.com',
    })
    dingtalkOauthMocks.bindDingTalkIdentityToUser.mockRejectedValue(
      new dingtalkOauthMocks.DingTalkLoginPolicyError(
        'DingTalk identity is already bound to another local user',
        { statusCode: 409, code: 'identity_already_bound' },
      ),
    )

    const response = await invokeRoute('post', '/dingtalk/callback', {
      headers: {
        authorization: 'Bearer live-token',
      },
      body: {
        code: 'auth-code',
        state: 'state-bind-1',
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.body).toEqual(selfServiceDisabledBody)
    expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.bindDingTalkIdentityToUser).not.toHaveBeenCalled()
  })

  it('refuses self-bind without binding an identity or reissuing a token', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/settings?dingtalk=bound',
      intent: 'bind',
      bindUserId: 'user-1',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    authServiceMocks.verifyToken.mockResolvedValue({
      id: 'user-1',
      email: 'manager@example.com',
      name: 'Manager',
      role: 'user',
      permissions: [],
    })
    dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({
      openId: 'open-id-1',
      unionId: 'union-id-1',
      nick: 'Ding User',
      email: 'manager@example.com',
    })
    dingtalkOauthMocks.bindDingTalkIdentityToUser.mockResolvedValue(undefined)
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ linked_count: 0 }] })
      .mockResolvedValueOnce({
        rows: [{
          enabled: true,
          granted_by: 'user-1',
          created_at: '2026-04-11T12:00:00.000Z',
          updated_at: '2026-04-11T12:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          corp_id: 'dingcorp',
          last_login_at: null,
          created_at: '2026-04-11T12:00:00.000Z',
          updated_at: '2026-04-11T12:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({ rows: [{ linked_count: 0 }] })

    const response = await invokeRoute('post', '/dingtalk/callback', {
      headers: {
        authorization: 'Bearer live-token',
      },
      body: {
        code: 'auth-code',
        state: 'state-bind-1',
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.body).toEqual(selfServiceDisabledBody)
    expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.bindDingTalkIdentityToUser).not.toHaveBeenCalled()
    expect(pgMocks.query).not.toHaveBeenCalled()
    expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
    expect(response.body).not.toHaveProperty('data')
  })

  it('builds a DingTalk auth URL and preserves a safe redirect path in state', async () => {
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.generateState.mockResolvedValue('state-1')
    dingtalkOauthMocks.buildAuthUrl.mockReturnValue('https://login.dingtalk.test/oauth')

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: {
        redirect: '/workflows?tab=mine',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(dingtalkOauthMocks.generateState).toHaveBeenCalledWith({
      redirectPath: '/workflows?tab=mine',
    })
    expect(dingtalkOauthMocks.buildAuthUrl).toHaveBeenCalledWith('state-1')
    expect((response.body as Record<string, any>).data.url).toBe('https://login.dingtalk.test/oauth')
  })

  it('launches directory web login without server credentials and pins the selection to state', async () => {
    const config = { corpId: 'corp', clientId: 'key', clientSecret: '', redirectUri: 'https://example.org/login/dingtalk/callback' }
    readWebSelection.mockResolvedValueOnce({ id: 'directory-1', revision: 'revision-1', config })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(false)
    dingtalkOauthMocks.generateState.mockResolvedValue('state-1')
    const response = await invokeRoute('get', '/dingtalk/launch', { query: {} })
    expect(response.statusCode).toBe(200)
    expect(dingtalkOauthMocks.generateState).toHaveBeenCalledWith(expect.objectContaining({ webLoginRevision: 'revision-1' }))
    expect(dingtalkOauthMocks.buildAuthUrl).toHaveBeenCalledWith('state-1', config)
  })

  it('rejects an outstanding QR code when its directory selection has been removed', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, webLoginRevision: 'old' })
    const response = await invokeRoute('post', '/dingtalk/callback', { body: { code: 'code', state: 'state' } })
    expect(response.statusCode).toBe(409)
    expect(dingtalkOauthMocks.exchangeCodeForUser).not.toHaveBeenCalled()
  })

  it('supports probing DingTalk availability without generating OAuth state', async () => {
    dingtalkOauthMocks.getDingTalkRuntimeStatus.mockReturnValue({
      configured: true,
      available: true,
      corpId: 'ding-corp',
      allowedCorpIds: ['ding-corp'],
      requireGrant: true,
      autoLinkEmail: true,
      autoProvision: false,
      unavailableReason: null,
    })

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: {
        probe: '1',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.buildAuthUrl).not.toHaveBeenCalled()
    expect((response.body as Record<string, any>).data).toEqual({
      configured: true,
      available: true,
      corpId: 'ding-corp',
      allowedCorpIds: ['ding-corp'],
      requireGrant: true,
      autoLinkEmail: true,
      autoProvision: false,
      unavailableReason: null,
    })
  })

  it('returns runtime status from probe even when DingTalk login is unavailable', async () => {
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(false)
    dingtalkOauthMocks.getDingTalkRuntimeStatus.mockReturnValue({
      configured: true,
      available: false,
      corpId: 'ding-corp-blocked',
      allowedCorpIds: ['ding-corp-allowed'],
      requireGrant: false,
      autoLinkEmail: false,
      autoProvision: false,
      unavailableReason: 'corp_not_allowed',
    })

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: {
        probe: '1',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
    expect(dingtalkOauthMocks.buildAuthUrl).not.toHaveBeenCalled()
    expect((response.body as Record<string, any>).data).toMatchObject({
      available: false,
      unavailableReason: 'corp_not_allowed',
    })
  })

  it('#6467 anonymous probe passes missingEnv (variable names only) through unchanged', async () => {
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(false)
    dingtalkOauthMocks.getDingTalkRuntimeStatus.mockReturnValue({
      configured: false,
      available: false,
      corpId: null,
      allowedCorpIds: [],
      requireGrant: false,
      autoLinkEmail: false,
      autoProvision: false,
      unavailableReason: 'missing_client_id',
      missingEnv: ['DINGTALK_CLIENT_ID|DINGTALK_APP_KEY', 'DINGTALK_REDIRECT_URI'],
    })

    const response = await invokeRoute('get', '/dingtalk/launch', {
      query: {
        probe: '1',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(dingtalkOauthMocks.generateState).not.toHaveBeenCalled()
    expect((response.body as Record<string, any>).data).toMatchObject({
      available: false,
      unavailableReason: 'missing_client_id',
      missingEnv: ['DINGTALK_CLIENT_ID|DINGTALK_APP_KEY', 'DINGTALK_REDIRECT_URI'],
    })
  })

  it.each([false, true])('exchanges a DingTalk callback into the original local session (selected directory app: %s)', async (directory) => {
    const config = { corpId: 'corp', clientId: 'app', clientSecret: 'test-secret', redirectUri: 'https://example.org/login/dingtalk/callback' }
    const dirSource = { ...ordinarySource, connectionId: 'directory-1', corpId: 'corp', configuredCorp: 'corp', appKey: 'app' }
    if (directory) {
      readWebSelection.mockResolvedValueOnce({ id: 'directory-1', revision: 'r1', config })
      const sources = await import('../../src/auth/dingtalk-login-source')
      vi.mocked(sources.resolveDingTalkLoginSource).mockResolvedValueOnce(dirSource)
    }
    const expSeconds = Math.floor(new Date('2026-04-08T10:00:00.000Z').getTime() / 1000)

    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/attendance',
      ...(directory ? { webLoginRevision: 'r1' } : {}),
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(!directory)
    dingtalkOauthMocks.exchangeCodeForUser.mockResolvedValue({
      externalOrigin: directory ? { kind: 'dingtalk', connectionId: dirSource.connectionId } : null,
      dingtalkUser: {
        openId: 'open-id-1',
        unionId: 'union-id-1',
        nick: 'Ding User',
        email: 'manager@example.com',
      },
      localUserId: 'user-1',
      sessionGeneration: 7,
      localUserEmail: 'manager@example.com',
      localUserName: 'Manager',
      localUserRole: 'admin',
      isNewUser: false,
    })
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:admin', 'workflow:read'])
    authServiceMocks.resolveSessionTenantId.mockResolvedValue('tenant_42')
    authServiceMocks.createToken.mockReturnValue('jwt-dingtalk-token')
    authServiceMocks.readTokenPayload.mockReturnValue({
      exp: expSeconds,
    })
    sessionRegistryMocks.createUserSession.mockResolvedValue({id:'synthetic-session'})
    pgMocks.query.mockResolvedValue({ rows: [] })

    const response = await invokeRoute('post', '/dingtalk/callback', {
      headers: {
        'x-tenant-id': 'tenant_42',
        'user-agent': 'Vitest Browser',
      },
      body: {
        code: 'auth-code',
        state: 'state-1',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(dingtalkOauthMocks.validateState).toHaveBeenCalledWith('state-1')
    if (directory) {
      expect(dingtalkOauthMocks.exchangeCodeForUser).toHaveBeenCalledWith('auth-code', { ...dirSource, webLoginRevision: 'r1' }, config)
    } else {
      expect(dingtalkOauthMocks.exchangeCodeForUser).toHaveBeenCalledWith('auth-code', ordinarySource, undefined)
    }
    expect(rbacMocks.listUserPermissions).toHaveBeenCalledWith('user-1')
    expect(authServiceMocks.createToken).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'user-1',
        email: 'manager@example.com',
        role: 'admin',
        permissions: ['attendance:admin', 'workflow:read'],
        tenantId: 'tenant_42',
      }),
      expect.objectContaining({ sid: expect.any(String) }),
    )
    expect(sessionRegistryMocks.createUserSession).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        ipAddress: '127.0.0.1',
        expectedAccessGeneration: 7,
        userAgent: 'Vitest Browser',
      }),
      issuerClient,
    )
    expect((response.body as Record<string, any>).data).toMatchObject({
      token: 'jwt-dingtalk-token',
      redirectPath: '/attendance',
      user: {
        id: 'user-1',
        email: 'manager@example.com',
        role: 'admin',
      },
    })
  })

  it('refuses an ordinary session when its final empty-scope check sees a scope', async () => {
    const sources = await import('../../src/auth/dingtalk-login-source')
    const store = await import('../../src/auth/strict-login-grant-store')
    vi.mocked(sources.resolveDingTalkLoginSource).mockResolvedValueOnce({
      ...ordinarySource, connectionId: '00000000-0000-4000-8000-000000000011',
      orgId: 'test-org', corpId: 'test-corp',
    })
    const empty = vi.spyOn(store, 'lockEmptyConnectionLoginScope').mockResolvedValue(false)
    try {
      dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
      dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, intent: 'login' })
      dingtalkOauthMocks.exchangeCodeForUser.mockResolvedValue({
        localUserId: 'user-1', localUserName: 'Ding User', localUserRole: 'user',
        externalOrigin: null, requiresEmptyScope: true, sessionGeneration: 7,
      })
      rbacMocks.listUserPermissions.mockResolvedValue([])
      const response = await invokeRoute('post', '/dingtalk/callback', {
        body: { code: 'auth-code', state: 'state-1' },
      })
      expect(response.statusCode).toBe(403)
      expect(response.body).toMatchObject({ success: false, code: 'strict_connection' })
      expect(response.body).not.toHaveProperty('data.token')
      expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
      expect(authServiceMocks.createToken).not.toHaveBeenCalled()
    } finally {
      empty.mockRestore()
    }
  })

  it('rejects DingTalk callback when state validation fails', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: false,
      error: 'State parameter has expired',
    })

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: {
        code: 'auth-code',
        state: 'expired-state',
      },
    })

    expect(response.statusCode).toBe(400)
    expect((response.body as Record<string, any>).error).toBe('State parameter has expired')
    expect(dingtalkOauthMocks.exchangeCodeForUser).not.toHaveBeenCalled()
  })

  it('surfaces disabled-local-user errors from the DingTalk callback exchange', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/attendance',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForUser.mockRejectedValue(
      new dingtalkOauthMocks.DingTalkLoginPolicyError('DingTalk login is disabled for this user', {
        statusCode: 403,
        code: 'local_user_disabled',
      }),
    )

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: {
        code: 'auth-code',
        state: 'state-1',
      },
    })

    expect(response.statusCode).toBe(403)
    expect((response.body as Record<string, any>).error).toBe('DingTalk login is disabled for this user')
    expect(rbacMocks.listUserPermissions).not.toHaveBeenCalled()
  })

  it('keeps upstream DingTalk request failures mapped to 502', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/attendance',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForUser.mockRejectedValue(
      new DingTalkRequestError('Failed to obtain access token from DingTalk', 401, {
        error: 'invalid_client',
      }),
    )

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: {
        code: 'auth-code',
        state: 'state-1',
      },
    })

    expect(response.statusCode).toBe(502)
    expect((response.body as Record<string, any>).error).toBe(
      'DingTalk authentication failed: DingTalk answered with an error status (HTTP 401)',
    )
  })

  it('R-41: the callback 502 body never carries provider text (message or response body), only the HTTP status', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, redirectPath: '/attendance' })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForUser.mockRejectedValue(
      new DingTalkRequestError('MARKER_MSG connect ETIMEDOUT 203.0.113.9:443', 503, {
        errmsg: 'MARKER_BODY from 192.0.2.7',
      }),
    )

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: { code: 'auth-code', state: 'state-1' },
    })

    expect(response.statusCode).toBe(502)
    const serialized = JSON.stringify(response.body)
    expect(serialized).not.toContain('MARKER_')
    expect(serialized).not.toContain('203.0.113.9')
    expect(serialized).not.toContain('192.0.2.7')
    expect(serialized).not.toContain('ETIMEDOUT')
    expect((response.body as Record<string, any>).error).toBe(
      'DingTalk authentication failed: DingTalk answered with an error status (HTTP 503)',
    )
  })

  it('maps unexpected local callback failures to 500', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/attendance',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForUser.mockRejectedValue(new Error('session registry unavailable'))

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: {
        code: 'auth-code',
        state: 'state-1',
      },
    })

    expect(response.statusCode).toBe(500)
    expect((response.body as Record<string, any>).error).toBe('DingTalk authentication failed')
  })

  it('returns 409 for local auto-provision email conflicts', async () => {
    dingtalkOauthMocks.validateState.mockResolvedValue({
      valid: true,
      redirectPath: '/attendance',
    })
    dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
    dingtalkOauthMocks.exchangeCodeForUser.mockRejectedValue(
      new dingtalkOauthMocks.DingTalkLoginPolicyError(
        'Refusing to auto-provision DingTalk user because a local account already exists with the same email',
        {
          statusCode: 409,
          code: 'auto_provision_email_conflict',
        },
      ),
    )

    const response = await invokeRoute('post', '/dingtalk/callback', {
      body: {
        code: 'auth-code',
        state: 'state-1',
      },
    })

    expect(response.statusCode).toBe(409)
    expect((response.body as Record<string, any>).error).toContain('same email')
  })

  describe('DingTalk callback refusals keep their stable code', () => {
    function armLoginRefusal(error: Error) {
      dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, redirectPath: '/attendance' })
      dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
      dingtalkOauthMocks.exchangeCodeForUser.mockRejectedValue(error)
    }

    function expectNoSessionIssued() {
      expect(sessionRegistryMocks.createUserSession).not.toHaveBeenCalled()
      expect(authServiceMocks.createToken).not.toHaveBeenCalled()
      expect(rbacMocks.listUserPermissions).not.toHaveBeenCalled()
    }

    it.each([
      ['unlinked_enabled_local_user', 403, 'DingTalk account is not linked to an enabled local user'],
      ['unlinked_local_user', 403, 'DingTalk account is not linked to a local user'],
      ['local_user_disabled', 403, 'DingTalk login is disabled for this user'],
      ['ACCOUNT_PENDING_ACTIVATION', 403, 'Account is pending activation and cannot sign in'],
      ['ACCOUNT_ACTIVATION_INVALID', 403, 'Account activation status is invalid'],
      ['grant_required', 403, 'DingTalk login is not enabled for this user'],
      ['grant_disabled', 403, 'DingTalk login is disabled for this user'],
      ['identity_ambiguous', 409, 'DingTalk identity matches multiple accounts; configure the intended enterprise'],
      ['identity_already_bound', 409, 'DingTalk identity is already bound to another local user'],
      ['identity_mismatch', 409, 'Local user is bound to a different DingTalk identity'],
      ['repair_identity_mismatch', 409, 'Verified profile does not match the active identity repair'],
      ['directory_managed_identity', 409, 'Local user is directory-managed for DingTalk. Please contact an administrator.'],
      ['auto_provision_corp_required', 409, 'An enterprise must be configured before DingTalk auto-provisioning'],
      ['auto_provision_alias_conflict', 409, 'Refusing to auto-provision DingTalk user because a login identifier is already claimed'],
      ['grant_state_unavailable', 503, 'Unable to verify DingTalk login authorization; please retry'],
    ])('a login refusal %s keeps HTTP %i and its code, and issues no session', async (code, statusCode, message) => {
      armLoginRefusal(new dingtalkOauthMocks.DingTalkLoginPolicyError(message, { statusCode, code }))
      const response = await invokeRoute('post', '/dingtalk/callback', { body: { code: 'synthetic-code', state: 'synthetic-state' } })
      expect(response.statusCode).toBe(statusCode)
      expect(response.body).toEqual({ success: false, error: message, code })
      expectNoSessionIssued()
    })

    it('a bind refusal precedes any identity-write policy error', async () => {
      dingtalkOauthMocks.validateState.mockResolvedValue({
        valid: true, redirectPath: '/settings?dingtalk=bound', intent: 'bind', bindUserId: 'user-1',
      })
      dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
      authServiceMocks.verifyToken.mockResolvedValue({ id: 'user-1', email: 'synthetic@example.test', name: 'Synthetic', role: 'user', permissions: [] })
      pgMocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ linked_count: 0 }] })
      dingtalkOauthMocks.exchangeCodeForDingTalkProfile.mockResolvedValue({ openId: 'open-x', unionId: 'union-x', nick: 'Synthetic', email: 'synthetic@example.test' })
      dingtalkOauthMocks.bindDingTalkIdentityToUser.mockRejectedValue(
        new dingtalkOauthMocks.DingTalkLoginPolicyError('DingTalk identity is already bound to another local user', { statusCode: 409, code: 'identity_already_bound' }),
      )
      const response = await invokeRoute('post', '/dingtalk/callback', {
        headers: { authorization: 'Bearer live-token' },
        body: { code: 'synthetic-code', state: 'synthetic-state' },
      })
      expect(response.statusCode).toBe(403)
      expect(response.body).toEqual(selfServiceDisabledBody)
      expect(dingtalkOauthMocks.exchangeCodeForDingTalkProfile).not.toHaveBeenCalled()
      expect(dingtalkOauthMocks.bindDingTalkIdentityToUser).not.toHaveBeenCalled()
      expectNoSessionIssued()
    })

    it('a lost session write after a successful exchange answers 409 authentication_changed', async () => {
      dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, redirectPath: '/attendance' })
      dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(true)
      dingtalkOauthMocks.exchangeCodeForUser.mockResolvedValue({
        externalOrigin: null,
        localUserId: 'user-1', localUserEmail: 'synthetic@example.test', localUserName: 'Synthetic', isNewUser: false,
        dingtalkUser: { openId: 'open-x', unionId: 'union-x', nick: 'Synthetic', email: 'synthetic@example.test' },
      })
      rbacMocks.listUserPermissions.mockResolvedValue([])
      rbacMocks.isAdmin.mockResolvedValue(false)
      pgMocks.query.mockResolvedValue({ rows: [{ role: 'user', is_active: true, activation_status: 'activated' }] })
      authServiceMocks.createToken.mockReturnValue('synthetic-token')
      authServiceMocks.readTokenPayload.mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 3600, sid: 'synthetic-sid', ag: 0 })
      sessionRegistryMocks.createUserSession.mockResolvedValue(null)
      const response = await invokeRoute('post', '/dingtalk/callback', { body: { code: 'synthetic-code', state: 'synthetic-state' } })
      expect(response.statusCode).toBe(409)
      expect(response.body).toEqual({ success: false, error: 'Authentication changed; please sign in again', code: 'authentication_changed' })
    })

    it.each([
      ['an upstream request failure', () => new DingTalkRequestError('Failed to obtain access token from DingTalk', 401, {}), 502],
      ['a DingTalk business rejection', () => new DingTalkBusinessError('rejected', { errcode: 40078 }), 500],
      ['an unexpected local failure', () => new Error('synthetic local failure'), 500],
    ])('%s still answers without a code', async (_label, makeError, statusCode) => {
      armLoginRefusal(makeError())
      const response = await invokeRoute('post', '/dingtalk/callback', { body: { code: 'synthetic-code', state: 'synthetic-state' } })
      expect(response.statusCode).toBe(statusCode)
      expect(response.body).not.toHaveProperty('code')
      expectNoSessionIssued()
    })

    it('state, configuration and missing-code refusals still answer without a code', async () => {
      const missing = await invokeRoute('post', '/dingtalk/callback', { body: { state: 'synthetic-state' } })
      expect(missing.statusCode).toBe(400)
      expect(missing.body).toEqual({ success: false, error: 'Missing required parameter: code' })

      dingtalkOauthMocks.validateState.mockResolvedValue({ valid: false, error: 'Invalid or unknown state parameter' })
      const badState = await invokeRoute('post', '/dingtalk/callback', { body: { code: 'synthetic-code', state: 'synthetic-state' } })
      expect(badState.statusCode).toBe(400)
      expect(badState.body).toEqual({ success: false, error: 'Invalid or unknown state parameter' })

      dingtalkOauthMocks.validateState.mockResolvedValue({ valid: true, redirectPath: '/attendance' })
      dingtalkOauthMocks.isDingTalkConfigured.mockReturnValue(false)
      dingtalkOauthMocks.getDingTalkRuntimeStatus.mockReturnValue({ configured: false, available: false })
      const unconfigured = await invokeRoute('post', '/dingtalk/callback', { body: { code: 'synthetic-code', state: 'synthetic-state' } })
      expect(unconfigured.statusCode).toBe(503)
      expect(unconfigured.body).not.toHaveProperty('code')
      expect(dingtalkOauthMocks.exchangeCodeForUser).not.toHaveBeenCalled()
      expectNoSessionIssued()
    })

    /**
     * The top-level `code` values the callback can answer, derived mechanically from the sources:
     * every literal `code:` of a DingTalk login policy refusal (dingtalk-oauth.ts) plus the two
     * activation-denial codes it forwards, every activation-intent code and policy code thrown in
     * routes/auth.ts, and the literal codes of the callback route's own early answers — minus the
     * codes only another route can reach. This test pins the backend's set: a new code written in
     * those two source files, in the forms scanned below, fails it until the literal list below is
     * updated. It scans only those two files.
     * The next test compares this list with the code list the callback page exports
     * (apps/web/src/utils/dingtalkLoginErrors.ts, imported as a module), so a code added to or
     * removed from either side fails until both sides match.
     */
    const CALLBACK_TOP_LEVEL_CODES = [
      'ACCOUNT_ACTIVATION_INVALID',
      'ACCOUNT_PENDING_ACTIVATION',
      'USER_ACCESS_OUTCOME_UNKNOWN',
      'activate_admin_required',
      'activate_commit_incomplete',
      'activate_connection_ambiguous',
      'activate_failed',
      'activate_source_ineligible',
      'activate_state_invalid',
      'activate_strict_connection',
      'activate_target_not_found',
      'authentication_changed',
      'auto_provision_alias_conflict',
      'auto_provision_corp_required',
      'auto_provision_email_conflict',
      'bind_user_mismatch',
      'directory_managed_identity',
      'grant_disabled',
      'grant_required',
      'grant_state_unavailable',
      'identity_already_bound',
      'identity_ambiguous',
      'identity_mismatch',
      'local_user_disabled',
      'repair_identity_mismatch',
      'self_service_disabled',
      'strict_connection',
      'strict_connection_ambiguous',
      'unlinked_enabled_local_user',
      'unlinked_local_user',
      'user_access_busy',
    ]
    /** Policy codes no callback branch reaches: the container login's identity-key refusal. */
    const OTHER_ROUTE_ONLY_CODES = ['identity_key_unavailable']

    it('pins the set of top-level codes the callback can answer (mirrored by the callback page code table)', () => {
      const source = (relative: string) => readFileSync(path.join(__dirname, '../../src', relative), 'utf8')
      const literals = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((match) => match[1])

      const oauth = source('auth/dingtalk-oauth.ts')
      // Every policy refusal names its code: the literal ones plus the forwarded activation denial.
      const policyCalls = (oauth.match(/\b(?:createPolicyError|new DingTalkLoginPolicyError)\(/g) ?? []).length
        - 1 /* createPolicyError's own body */ - 1 /* its declaration */
      const policyCodes = literals(oauth, /\bcode:\s*'([A-Za-z_]+)'/g)
      expect(policyCodes.length + (oauth.match(/\bcode:\s*denial\.code\b/g) ?? []).length).toBe(policyCalls)

      const routes = source('routes/auth.ts')
      const callbackStart = routes.indexOf("authRouter.post('/dingtalk/callback'")
      const callbackEnd = routes.indexOf('authRouter.', callbackStart + 1)
      expect(callbackStart).toBeGreaterThan(0)
      const callbackBlock = routes.slice(callbackStart, callbackEnd)

      const derived = new Set([
        ...policyCodes,
        ACCOUNT_PENDING_ACTIVATION_CODE,
        ACCOUNT_ACTIVATION_INVALID_CODE,
        ...literals(routes, /new DingTalkActivationIntentError\(\s*\d+,\s*'([a-z_]+)'/g),
        ...literals(routes, /new DingTalkLoginPolicyError\([^)]*?code:\s*'([a-z_]+)'/g),
        ...literals(callbackBlock, /\bcode:\s*'([a-z_]+)'/g),
        ...(/\breturn sendAuthWriteOutcomeUnknown\(res\)/.test(callbackBlock) ? [USER_ACCESS_OUTCOME_UNKNOWN_CODE] : []),
      ])
      for (const code of OTHER_ROUTE_ONLY_CODES) derived.delete(code)
      expect([...derived].sort()).toEqual([...CALLBACK_TOP_LEVEL_CODES].sort())
    })

    /**
     * Cross-package guard: the callback page's code table (apps/web/src/utils/dingtalkLoginErrors.ts)
     * exports its keys as DINGTALK_CALLBACK_FAILURE_CODES. The module is imported, so the comparison
     * uses the table's runtime keys, however they are written.
     */
    it('the callback page code table keys equal the backend callback code list', async () => {
      const page = await import('../../../../apps/web/src/utils/dingtalkLoginErrors')
      const keys = [...page.DINGTALK_CALLBACK_FAILURE_CODES]
      expect(keys.length).toBeGreaterThan(0)
      expect(new Set(keys).size).toBe(keys.length)
      expect([...keys].sort()).toEqual([...CALLBACK_TOP_LEVEL_CODES].sort())
    })
  })

  describe('E1 POST /dingtalk/container (容器免登)', () => {
    it('404s with container_login_disabled when the flag is off', async () => {
      const response = await invokeRoute('post', '/login/dingtalk/container', {
        body: { authCode: 'code-1' },
      })
      expect(response.statusCode).toBe(404)
      expect((response.body as Record<string, any>).code).toBe('container_login_disabled')
      expect(dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser).not.toHaveBeenCalled()
    })

    it('400s when authCode is missing', async () => {
      vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'true')
      const response = await invokeRoute('post', '/login/dingtalk/container', { body: {} })
      expect(response.statusCode).toBe(400)
      expect(dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser).not.toHaveBeenCalled()
    })

    it('mints the same-shape session token on success', async () => {
      vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'true')
      dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser.mockResolvedValue({
        externalOrigin: null,
        dingtalkUser: { unionId: 'union-1', nick: 'Alpha' },
        localUserId: 'user-1',
        sessionGeneration: 9,
        localUserEmail: 'alpha@example.com',
        localUserName: 'Alpha',
        localUserRole: 'user',
        isNewUser: false,
      })
      rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read'])
      authServiceMocks.createToken.mockReturnValue('jwt-container-token')
      authServiceMocks.readTokenPayload.mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 3600 })
      sessionRegistryMocks.createUserSession.mockResolvedValue({id:'synthetic-session'})
      pgMocks.query.mockResolvedValue({ rows: [] })

      const response = await invokeRoute('post', '/login/dingtalk/container', {
        headers: { 'user-agent': 'DingTalk WebView' },
        body: { authCode: 'auth-code-9' },
      })

      expect(response.statusCode).toBe(200)
      expect(dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser).toHaveBeenCalledWith('auth-code-9', ordinarySource)
      const body = response.body as Record<string, any>
      expect(body.success).toBe(true)
      expect(sessionRegistryMocks.createUserSession).toHaveBeenCalledWith('user-1',expect.objectContaining({expectedAccessGeneration:9}), issuerClient)
      expect(body.data).toMatchObject({
        mode: 'login',
        token: 'jwt-container-token',
        user: { id: 'user-1', email: 'alpha@example.com', role: 'user', permissions: ['attendance:read'] },
      })
    })

    it('R-41: a DingTalkRequestError maps to 502 with a fixed sentence and the HTTP status, never provider text', async () => {
      vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'true')
      dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser.mockRejectedValue(
        new DingTalkRequestError('MARKER_MSG getaddrinfo 203.0.113.9', 502, {
          errmsg: 'MARKER_BODY 192.0.2.7',
        }),
      )

      const response = await invokeRoute('post', '/login/dingtalk/container', {
        body: { authCode: 'auth-code-11' },
      })

      expect(response.statusCode).toBe(502)
      const serialized = JSON.stringify(response.body)
      expect(serialized).not.toContain('MARKER_')
      expect(serialized).not.toContain('203.0.113.9')
      expect(serialized).not.toContain('192.0.2.7')
      expect((response.body as Record<string, any>).error).toBe(
        'DingTalk authentication failed: DingTalk answered with an error status (HTTP 502)',
      )
    })

    it('passes policy errors through with status + code', async () => {
      vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'true')
      dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser.mockRejectedValue(
        new dingtalkOauthMocks.DingTalkLoginPolicyError('DingTalk login is not enabled for this user', {
          statusCode: 403,
          code: 'grant_required',
        }),
      )

      const response = await invokeRoute('post', '/login/dingtalk/container', {
        body: { authCode: 'auth-code-10' },
      })

      expect(response.statusCode).toBe(403)
      expect((response.body as Record<string, any>).code).toBe('grant_required')
    })
  })

  describe('E1 container hardening (review #3771)', () => {
    it('accepts lenient truthy flag values while staying fail-closed otherwise', async () => {
      vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', ' TRUE ')
      dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser.mockRejectedValue(
        new dingtalkOauthMocks.DingTalkLoginPolicyError('x', { statusCode: 403, code: 'grant_required' }),
      )
      const response = await invokeRoute('post', '/login/dingtalk/container', { body: { authCode: 'c' } })
      expect(response.statusCode).toBe(403)

      vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'on')
      const closed = await invokeRoute('post', '/login/dingtalk/container', { body: { authCode: 'c' } })
      expect(closed.statusCode).toBe(404)
    })

    it('rate-limits repeated failing attempts per IP before the outbound exchange', async () => {
      vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'true')
      dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser.mockClear()
      dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser.mockRejectedValue(
        new dingtalkOauthMocks.DingTalkLoginPolicyError('nope', { statusCode: 403, code: 'grant_required' }),
      )
      let last: { statusCode: number; body: unknown } | undefined
      for (let i = 0; i < 6; i += 1) {
        last = await invokeRoute('post', '/login/dingtalk/container', {
          headers: { 'x-forwarded-for': '10.9.9.9' },
          body: { authCode: `code-${i}` },
        })
      }
      expect(last!.statusCode).toBe(429)
      expect(dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser.mock.calls.length).toBeLessThan(6)
    })

    it('maps a DingTalk business rejection (invalid authCode) to 401 invalid_auth_code', async () => {
      vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'true')
      dingtalkOauthMocks.exchangeEnterpriseAuthCodeForUser.mockRejectedValue(
        new DingTalkBusinessError('invalid code', { errcode: 40078 }),
      )
      const response = await invokeRoute('post', '/login/dingtalk/container', {
        headers: { 'x-forwarded-for': '10.9.9.10' },
        body: { authCode: 'bad' },
      })
      expect(response.statusCode).toBe(401)
      expect((response.body as Record<string, any>).code).toBe('invalid_auth_code')
    })
  })
})

// DT-HARDEN-01: full-HTTP wire test through the REAL global JWT gate + authRouter
// mount, reproducing index.ts's guard verbatim (isWhitelisted(req.path) → next,
// else /api/ → jwtAuthMiddleware → 401). The pre-fix regression was invisible
// because every other E1 test invokes the router handler directly, bypassing the
// app-level whitelist. This exercises the seam end to end.
describe('E1 container login — full HTTP wire (whitelist + route mount)', () => {
  const pinned = usePinnedServer()
  function buildWireApp() {
    const app = express()
    app.use(express.json())
    // Verbatim slice of the index.ts global `/api/**` guard.
    app.use((req, res, next) => {
      if (isWhitelisted(req.path)) return next()
      if (req.path.startsWith('/api/')) return jwtAuthMiddleware(req, res, next)
      return next()
    })
    app.use('/api/auth', authRouter)
    return app
  }

  it('whitelist statically covers the new path and NOT the pre-fix path', () => {
    expect(isWhitelisted('/api/auth/login/dingtalk/container')).toBe(true)
    expect(isWhitelisted('/api/auth/dingtalk/container')).toBe(false)
  })

  it('admits POST /api/auth/login/dingtalk/container without a JWT and reaches the handler (default-off → 404)', async () => {
    vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', '')
    pinned.setApp(buildWireApp())
    const res = await request(pinned.url())
      .post('/api/auth/login/dingtalk/container')
      .send({ authCode: 'x' })
    // 404 from OUR handler (body.code), not a JWT 401 and not an express not-found:
    // proves the whitelist admitted it AND the route is mounted at the new path.
    expect(res.status).toBe(404)
    expect(res.body?.code).toBe('container_login_disabled')
  })

  it('with the flag on, missing authCode → 400 without requiring a JWT', async () => {
    vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'true')
    pinned.setApp(buildWireApp())
    const res = await request(pinned.url())
      .post('/api/auth/login/dingtalk/container')
      .send({})
    expect(res.status).toBe(400)
  })

  it('the pre-fix path /api/auth/dingtalk/container is JWT-gated (401 before the handler)', async () => {
    vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'true')
    pinned.setApp(buildWireApp())
    const res = await request(pinned.url())
      .post('/api/auth/dingtalk/container')
      .send({ authCode: 'x' })
    // Not whitelisted → global gate returns 401 before any container handler runs.
    expect(res.status).toBe(401)
  })
})

describe('GET /api/auth/users', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses verifyToken and hides recycled or purged accounts', async () => {
    authServiceMocks.verifyToken.mockResolvedValue({ id: 'admin-1', role: 'admin', email: 'admin@example.com' })
    pgMocks.query
      .mockResolvedValueOnce({ rows: [{ total: 0 }] })
      .mockResolvedValueOnce({ rows: [] })

    const response = await invokeRoute('get', '/users', {
      headers: { authorization: 'Bearer signed-token' },
      query: { q: '100%' },
    })

    expect(response.statusCode).toBe(200)
    expect(authServiceMocks.verifyToken).toHaveBeenCalledWith('signed-token', { throwOnReadFailure: true })
    const sql = String(pgMocks.query.mock.calls[0]?.[0])
    expect(sql).toContain('deleted_at IS NULL')
    expect(sql).toContain('purged_at IS NULL')
    expect(pgMocks.query.mock.calls[0]?.[1]).toEqual(['%100\\%%'])
  })

  it('rejects a token verifyToken does not accept', async () => {
    authServiceMocks.verifyToken.mockResolvedValue(null)
    const response = await invokeRoute('get', '/users', {
      headers: { authorization: 'Bearer stale' },
    })
    expect(response.statusCode).toBe(401)
    expect(pgMocks.query).not.toHaveBeenCalled()
  })
})
