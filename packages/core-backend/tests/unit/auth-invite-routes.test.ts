import type { Request, Response } from 'express'
import { UserAccessOutcomeUnknownError } from '../../src/auth/user-access-transaction'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { answeringUserAccessDeclaration, declarationFault, declarationsCameFirst, expectedExclusiveDeclaration, lockWaitRanOut, type RecordedDeclaration } from '../helpers/user-access-declaration'

// Every user access declaration the fake transaction clients of this file answered.
const declared: RecordedDeclaration[] = []

const authServiceMocks = vi.hoisted(() => ({
  login: vi.fn(),
  checkPasswordLogin: vi.fn(),
  resolveSessionTenantId: vi.fn(),
  sessionExpiresAt: vi.fn(),
  register: vi.fn(),
  refreshToken: vi.fn(),
  verifyToken: vi.fn(),
  createToken: vi.fn(),
}))

const inviteTokenMocks = vi.hoisted(() => ({
  verifyInviteToken: vi.fn(),
}))

const pgMocks = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(async (handler: (client: { query: typeof pgMocks.query }) => Promise<unknown>) =>
    handler({ query: answeringUserAccessDeclaration(pgMocks.query, declared) }),
  ),
}))

const bcryptMocks = vi.hoisted(() => ({
  hash: vi.fn(),
  compare: vi.fn(),
}))

const sessionMocks = vi.hoisted(() => ({
  revokeUserSessions: vi.fn(),
}))

type RealAuthService = typeof import('../../src/auth/AuthService')

vi.mock('../../src/auth/AuthService', () => ({
  authService: authServiceMocks,
}))

vi.mock('../../src/auth/invite-tokens', () => ({
  verifyInviteToken: inviteTokenMocks.verifyInviteToken,
}))

vi.mock('../../src/db/pg', () => ({
  query: pgMocks.query,
  transaction: pgMocks.transaction,
  // #4662's OAuth activation intent imports pool from db/pg; this suite never touches it.
  pool: { query: pgMocks.query },
}))

// The real AuthService of the last describe reads through this pool.
vi.mock('../../src/integration/db/connection-pool', () => ({ poolManager: { get: () => ({ query: pgMocks.query, getInternalPool: () => ({}) }) } }))

vi.mock('bcryptjs', () => bcryptMocks)

// Only the stand-alone watermark write is replaced; the write on the acceptance transaction is the code under test.
vi.mock('../../src/auth/session-revocation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/auth/session-revocation')>()),
  revokeUserSessions: sessionMocks.revokeUserSessions,
}))

import { authRouter } from '../../src/routes/auth'

function createMockResponse() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    headersSent: false,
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
    query?: Record<string, unknown>
    body?: Record<string, unknown>
    headers?: Record<string, string>
  } = {},
) {
  const layer = authRouter.stack.find((entry) => entry.route?.path === path && entry.route?.methods?.[method])
  if (!layer?.route?.stack) throw new Error(`Route ${method.toUpperCase()} ${path} not found`)

  const req = {
    method: method.toUpperCase(),
    url: path,
    headers: options.headers ?? {},
    query: options.query ?? {},
    params: {},
    body: options.body ?? {},
    user: undefined,
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Request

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
        } else if (routeLayer.handle.length < 3) {
          resolve()
        }
      } catch (error) {
        reject(error)
      }
    })
  }

  return res
}

// What the ledger read answers while it holds the token on a pending row.
const LEDGER_PENDING = { rows: [{ pending: true }] }

describe('auth invite routes', () => {
  beforeEach(() => {
    for (const mock of Object.values(authServiceMocks)) mock.mockReset()
    inviteTokenMocks.verifyInviteToken.mockReset()
    pgMocks.query.mockReset()
    pgMocks.transaction.mockClear()
    declared.length = 0
    pgMocks.transaction.mockImplementation(
      async (handler: (client: { query: typeof pgMocks.query }) => Promise<unknown>) =>
        // D21 (Y5a): the access-graph mutex now bumps the subject authorization version row before
        // `users FOR UPDATE`; answer that protocol statement inline so the positional once-chains
        // below keep scripting the invite acceptance's own statements.
        // The user access declaration is answered and recorded
        // around that same bump-answering query.
        handler({
          query: answeringUserAccessDeclaration(((sql: string, params?: unknown[]) => /INSERT INTO subject_authorization_versions/.test(String(sql))
            ? Promise.resolve({ rows: [], rowCount: 1 })
            : pgMocks.query(sql, params)) as typeof pgMocks.query, declared),
        }),
    )
    bcryptMocks.hash.mockReset()
    bcryptMocks.compare.mockReset()
    sessionMocks.revokeUserSessions.mockReset()
  })

  it('returns invite preview for a valid token', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
    })
    pgMocks.query
      // The ledger holds this token on a pending row.
      .mockResolvedValueOnce({ rows: [{ pending: true }] })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          is_active: false,
          updated_at: '2026-03-13T00:00:00.000Z',
        }],
      })

    const response = await invokeRoute('get', '/invite/preview', {
      query: { token: 'invite-preview-token' },
    })

    expect(response.statusCode).toBe(200)
    const ledgerSql = String(pgMocks.query.mock.calls[0]?.[0] || '').replace(/\s+/g, ' ')
    expect(ledgerSql).toContain("FROM user_invites WHERE invite_token = $1 AND status = 'pending'")
    expect(pgMocks.query.mock.calls[0]?.[1]).toEqual(['invite-preview-token'])
    expect(String(pgMocks.query.mock.calls[1]?.[0] || '')).toContain('FROM users')
    expect((response.body as Record<string, any>).data.user).toMatchObject({
      id: 'user-1',
      email: 'alpha@example.com',
      isActive: false,
    })
    expect((response.body as Record<string, any>).data.onboarding.productMode).toBe('attendance')
    expect(String((response.body as Record<string, any>).data.onboarding.acceptInviteUrl)).toContain('invite-preview-token')
  })

  // An invite token is usable only while the ledger holds it on a pending row. A revoked invite, a
  // token replaced by a later one and a token the ledger never recorded all read as "no pending row".
  it('refuses an invite preview when the ledger holds no pending row for the token, before reading the account', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
    })
    pgMocks.query.mockResolvedValueOnce({ rows: [] })

    const response = await invokeRoute('get', '/invite/preview', {
      query: { token: 'invite-superseded-token' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.body).toEqual({
      success: false,
      error: 'Invite is no longer valid',
      code: 'INVITE_NOT_PENDING',
    })
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
    expect(String(pgMocks.query.mock.calls[0]?.[0] || '')).toContain('user_invites')
    expect(pgMocks.query.mock.calls.some((call) => String(call[0]).includes('FROM users'))).toBe(false)
  })

  it('refuses an invite preview when the invite ledger cannot be read because its table is missing', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
    })
    pgMocks.query.mockRejectedValueOnce(
      Object.assign(new Error('relation "user_invites" does not exist'), { code: '42P01' }),
    )

    const response = await invokeRoute('get', '/invite/preview', {
      query: { token: 'invite-preview-token' },
    })

    expect(response.statusCode).toBe(409)
    expect((response.body as Record<string, any>).code).toBe('INVITE_NOT_PENDING')
    expect((response.body as Record<string, any>).data).toBeUndefined()
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
  })

  it('does not answer an invite preview when the ledger read fails for any other reason', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
    })
    pgMocks.query.mockRejectedValueOnce(new Error('synthetic failure'))

    const response = await invokeRoute('get', '/invite/preview', {
      query: { token: 'invite-preview-token' },
    })

    expect(response.statusCode).toBe(500)
    expect((response.body as Record<string, any>).data).toBeUndefined()
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
  })

  // Acceptance follows the same rule as the preview, and answers before the password is looked at
  // and before anything about the invited account is read.
  it.each([
    ['a password that meets the policy', 'WelcomePass9A'],
    ['a password that does not meet the policy', 'weak'],
  ])('refuses invite acceptance when the ledger holds no pending row for the token, before reading the account (%s)', async (_label, password) => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
      iat: Math.floor(Date.now() / 1000) - 60,
    })
    pgMocks.query.mockResolvedValueOnce({ rows: [] })

    const response = await invokeRoute('post', '/invite/accept', {
      body: { token: 'invite-superseded-token', password },
    })

    expect(response.statusCode).toBe(409)
    expect(response.body).toEqual({
      success: false,
      error: 'Invite is no longer valid',
      code: 'INVITE_NOT_PENDING',
    })
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
    const ledgerSql = String(pgMocks.query.mock.calls[0]?.[0] || '').replace(/\s+/g, ' ')
    expect(ledgerSql).toContain("FROM user_invites WHERE invite_token = $1 AND status = 'pending'")
    expect(pgMocks.query.mock.calls[0]?.[1]).toEqual(['invite-superseded-token'])
    expect(pgMocks.query.mock.calls.some((call) => String(call[0]).includes('FROM users'))).toBe(false)
    expect(bcryptMocks.hash).not.toHaveBeenCalled()
    expect(pgMocks.transaction).not.toHaveBeenCalled()
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
  })

  it('refuses invite acceptance when the invite ledger cannot be read because its table is missing', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
    })
    pgMocks.query.mockRejectedValueOnce(
      Object.assign(new Error('relation "user_invites" does not exist'), { code: '42P01' }),
    )

    const response = await invokeRoute('post', '/invite/accept', {
      body: { token: 'invite-accept-token', password: 'WelcomePass9A' },
    })

    expect(response.statusCode).toBe(409)
    expect((response.body as Record<string, any>).code).toBe('INVITE_NOT_PENDING')
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
    expect(bcryptMocks.hash).not.toHaveBeenCalled()
    expect(pgMocks.transaction).not.toHaveBeenCalled()
    expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
  })

  it('does not accept an invite when the ledger read fails for any other reason', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
    })
    pgMocks.query.mockRejectedValueOnce(new Error('synthetic failure'))

    const response = await invokeRoute('post', '/invite/accept', {
      body: { token: 'invite-accept-token', password: 'WelcomePass9A' },
    })

    expect(response.statusCode).toBe(500)
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
    expect(bcryptMocks.hash).not.toHaveBeenCalled()
    expect(pgMocks.transaction).not.toHaveBeenCalled()
    expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
  })

  it('rejects invite acceptance when password policy fails', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
    })
    pgMocks.query.mockResolvedValueOnce(LEDGER_PENDING)

    const response = await invokeRoute('post', '/invite/accept', {
      body: {
        token: 'invite-accept-token',
        password: 'weak',
      },
    })

    expect(response.statusCode).toBe(400)
    expect((response.body as Record<string, any>).error).toBe('Password does not meet requirements')
    // `details` (English strings) is unchanged; `reasons` is the additive machine-readable list.
    expect((response.body as Record<string, any>).details).toEqual([
      'Password must be at least 8 characters long',
      'Password must contain at least one uppercase letter',
      'Password must contain at least one number',
    ])
    expect((response.body as Record<string, any>).reasons).toEqual(['too_short', 'no_uppercase', 'no_digit'])
    // Only the ledger was read; nothing about the account.
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
    expect(String(pgMocks.query.mock.calls[0]?.[0] || '')).toContain('user_invites')
    expect(bcryptMocks.hash).not.toHaveBeenCalled()
  })

  describe('one transaction for the acceptance and its session watermark', () => {
    const pendingInvite = () => {
      inviteTokenMocks.verifyInviteToken.mockReturnValue({ type: 'invite', userId: 'user-1', email: 'alpha@example.com', presetId: 'attendance-employee', iat: Math.floor(Date.now() / 1000) - 60 })
      bcryptMocks.hash.mockResolvedValue('hashed-password')
      return pgMocks.query
        .mockResolvedValueOnce(LEDGER_PENDING)
        .mockResolvedValueOnce({ rows: [{ id: 'user-1', email: 'alpha@example.com', name: 'Alpha', is_active: true, activation_status: 'activated', updated_at: '2026-03-13T00:00:00.000Z' }] })
    }
    const accept = () => invokeRoute('post', '/invite/accept', { body: { token: 'invite-accept-token', password: 'WelcomePass9A', name: 'Alpha User' } })

    it('a wait for the account that runs out is a retryable busy answer: the invite is not consumed and nobody is signed in', async () => {
      pendingInvite()
      declarationFault.error = lockWaitRanOut()

      const response = await accept()

      expect(response.statusCode).toBe(409)
      expect(response.body).toEqual({ success: false, error: 'The account is busy; retry this change.', code: 'USER_ACCESS_BUSY', details: { retryable: true } })
      expect(declarationFault.error).toBeNull()
      const issued = pgMocks.query.mock.calls.map(([sql]) => String(sql))
      expect(issued.filter((sql) => /^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql))).toEqual([])
      expect(issued.filter((sql) => /FOR UPDATE/.test(sql))).toEqual([])
      expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
    })

    it('a watermark that cannot be written fails the acceptance with it: nobody is signed in and the answer names no table', async () => {
      pendingInvite()
        .mockResolvedValueOnce({ rows: [{ id: 'user-1', email: 'alpha@example.com', username: null, mobile: null, is_active: true, activation_status: 'activated', access_generation: 0 }] })
        .mockResolvedValueOnce({ rows: [{ id: 'invite-1', user_id: 'user-1', email: 'alpha@example.com', status: 'accepted', consumed_by: 'user-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
        .mockRejectedValueOnce(Object.assign(new Error('relation "user_session_revocations" does not exist'), { code: '42P01' }))

      const response = await accept()

      // The failure is raised on the transaction that consumed the invite and wrote the password.
      const issued = pgMocks.query.mock.calls.map(([sql]) => String(sql))
      expect(issued[issued.length - 1]).toContain('INSERT INTO user_session_revocations')
      expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
      expect(response.statusCode).toBe(500)
      expect(JSON.stringify(response.body)).not.toContain('user_session_revocations')
      expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
      expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    })

    it('does not retry an unconfirmed acceptance or issue a login session', async () => {
      pendingInvite()
      pgMocks.transaction.mockRejectedValueOnce(new UserAccessOutcomeUnknownError())

      const response = await accept()

      expect(response.statusCode).toBe(503)
      expect(response.body).toEqual({
        success: false,
        error: 'The change may have taken effect; check the current state before trying again.',
        code: 'USER_ACCESS_OUTCOME_UNKNOWN',
        details: { retryable: false },
      })
      expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
      expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
    })
  })

  it('accepts invite, updates password, revokes sessions, and logs the user in', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
      iat: Math.floor(Date.now() / 1000) - 60,
    })
    pgMocks.query
      .mockResolvedValueOnce(LEDGER_PENDING)
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          is_active: false,
          activation_status: 'activated',
          updated_at: '2026-03-13T00:00:00.000Z',
        }],
      })
      // canonical users FOR UPDATE mutex
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          username: null,
          mobile: null,
          is_active: false,
          activation_status: 'activated',
          access_generation: 0,
        }],
      })
      // markInviteAccepted FIRST (ledger-first) — must RETURNING non-empty
      .mockResolvedValueOnce({
        rows: [{
          id: 'invite-1',
          user_id: 'user-1',
          email: 'alpha@example.com',
          preset_id: 'attendance-employee',
          product_mode: 'attendance',
          role_id: 'attendance_employee',
          invited_by: 'admin-1',
          invite_token: 'invite-accept-token',
          status: 'accepted',
          accepted_at: '2026-03-13T00:05:00.000Z',
          consumed_by: 'user-1',
          last_sent_at: '2026-03-13T00:00:00.000Z',
          created_at: '2026-03-13T00:00:00.000Z',
          updated_at: '2026-03-13T00:05:00.000Z',
        }],
      })
      // UPDATE users ... RETURNING id (must be non-empty)
      .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
      .mockResolvedValueOnce({ rows: [] }) // supersede effects
      .mockResolvedValueOnce({ rows: [] }) // supersede events
      .mockResolvedValueOnce({ rows: [{ access_generation: 1 }] })
      // The session watermark, written on the acceptance transaction.
      .mockResolvedValueOnce({ rows: [{ revoked_after: '2026-03-13T00:05:00.000Z', updated_at: '2026-03-13T00:05:00.000Z', updated_by: 'user-1', reason: 'invite-accepted', watermark_us: '1773360300000000', row_version: '53' }] })
      // The issue time of the session: the first second after the watermark, already reached.
      .mockResolvedValueOnce({ rows: [{ issued_at: '1773360301', wait_ms: '-5' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'session-1', user_id: 'user-1' }] })
      .mockResolvedValueOnce({ rows: [] }) // last_login_at
    bcryptMocks.hash.mockResolvedValue('hashed-password')
    const user = {
      id: 'user-1',
      email: 'alpha@example.com',
      name: 'Alpha User',
      role: 'user',
      permissions: ['attendance:read'],
      access_generation: 1,
      created_at: new Date('2026-03-13T00:00:00.000Z'),
      updated_at: new Date('2026-03-13T00:00:00.000Z'),
    }
    // Admin access was removed while the session waited for the next second.
    authServiceMocks.checkPasswordLogin.mockResolvedValue({ ...user, role: 'admin', permissions: ['attendance:admin'] })
    authServiceMocks.verifyToken.mockResolvedValue({ ...user, tenantId: 'org-1' })
    authServiceMocks.resolveSessionTenantId.mockResolvedValue('org-1')
    authServiceMocks.sessionExpiresAt.mockReturnValue(1773446701)
    authServiceMocks.createToken.mockReturnValue('jwt-after-invite')

    const response = await invokeRoute('post', '/invite/accept', {
      body: {
        token: 'invite-accept-token',
        password: 'WelcomePass9A',
        name: 'Alpha User',
      },
    })

    expect(response.statusCode).toBe(200)
    // The invited user is declared before the first statement of the acceptance transaction.
    expect(declared.map(({ sql, params }) => ({ sql, params }))).toEqual(expectedExclusiveDeclaration(['user-1']))
    expect(declarationsCameFirst(declared)).toBe(true)
    expect(bcryptMocks.hash).toHaveBeenCalledWith('WelcomePass9A', 10)
    expect(pgMocks.transaction).toHaveBeenCalled()
    // The ledger is read first, then the account; the transaction then locks the account, consumes
    // the ledger row and writes the account.
    const ledgerReadSql = String(pgMocks.query.mock.calls[0]?.[0] || '').replace(/\s+/g, ' ')
    expect(ledgerReadSql).toContain("FROM user_invites WHERE invite_token = $1 AND status = 'pending'")
    expect(pgMocks.query.mock.calls[0]?.[1]).toEqual(['invite-accept-token'])
    expect(String(pgMocks.query.mock.calls[1]?.[0] || '')).toContain('FROM users')
    expect(String(pgMocks.query.mock.calls[2]?.[0] || '')).toContain('FOR UPDATE')
    expect(String(pgMocks.query.mock.calls[3]?.[0] || '')).toContain('UPDATE user_invites')
    expect(pgMocks.query).toHaveBeenNthCalledWith(
      5,
      expect.stringContaining('UPDATE users'),
      ['hashed-password', 'Alpha User', 'user-1', 'alpha@example.com'],
    )
    const updateSql = String(pgMocks.query.mock.calls[4]?.[0] || '')
    expect(updateSql).toContain('must_change_password = FALSE')
    expect(updateSql).toContain('local_password_set = TRUE')
    expect(updateSql).toContain('RETURNING id')
    expect(updateSql).toContain("activation_status = 'activated'")
    expect(pgMocks.query.mock.calls.some((call) =>
      String(call[0]).includes('UPDATE directory_deprovision_effects'))).toBe(true)
    expect(pgMocks.query.mock.calls.some((call) =>
      String(call[0]).includes('access_generation = COALESCE'))).toBe(true)
    // The session watermark is the last statement of the acceptance transaction; no second
    // transaction is opened for it. The session is issued against exactly that watermark.
    const issued = pgMocks.query.mock.calls.map(([sql, params]) => [String(sql), params])
    const watermarkAt = issued.findIndex(([sql]) => String(sql).includes('INSERT INTO user_session_revocations'))
    expect(issued.slice(watermarkAt + 1).map(([sql, params]) => [String(sql).trim().split(/\s+/)[0], params])).toEqual([
      ['SELECT', ['user-1', '1773360300000000', '53']],
      ['WITH', [expect.any(String), 'user-1', new Date(1773446701000).toISOString(), '127.0.0.1', null, 1, expect.any(Boolean), '1773360300000000', '53']],
      ['UPDATE', ['user-1']],
    ])
    expect(String(issued[issued.length - 1][0])).toContain('last_login_at = NOW()')
    expect(watermarkAt).toBeGreaterThan(issued.findIndex(([sql]) => String(sql).includes('UPDATE users')))
    expect(issued[watermarkAt][1]).toEqual(['user-1', 'user-1', 'invite-accepted'])
    expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect(authServiceMocks.checkPasswordLogin).toHaveBeenCalledWith('alpha@example.com', 'WelcomePass9A')
    expect(authServiceMocks.createToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1', tenantId: 'org-1' }),
      expect.objectContaining({ externalAuth: false, issuedAt: 1773360301 }),
    )
    expect(response.body).toMatchObject({
      data: {
        user: { id: 'user-1', tenantId: 'org-1', role: 'user', permissions: ['attendance:read'] },
        token: 'jwt-after-invite',
        features: { attendance: true, attendanceAdmin: false, attendanceImport: false },
        onboarding: { homePath: '/attendance' },
      },
    })
    expect(authServiceMocks.verifyToken).toHaveBeenCalledWith('jwt-after-invite')
  })

  it('rejects invite accept for pending_activation without writes', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'pending@example.com',
      presetId: null,
      iat: Math.floor(Date.now() / 1000) - 60,
    })
    pgMocks.query.mockResolvedValueOnce(LEDGER_PENDING).mockResolvedValueOnce({
      rows: [{
        id: 'user-1',
        email: 'pending@example.com',
        name: 'Pending',
        is_active: false,
        activation_status: 'pending_activation',
        updated_at: '2026-03-13T00:00:00.000Z',
      }],
    })
    bcryptMocks.hash.mockResolvedValue('hashed-password')

    const response = await invokeRoute('post', '/invite/accept', {
      body: {
        token: 'invite-pending-token',
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(403)
    expect((response.body as Record<string, any>).code).toBe('ACCOUNT_PENDING_ACTIVATION')
    expect(pgMocks.transaction).not.toHaveBeenCalled()
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
    expect(pgMocks.query.mock.calls.some((call) =>
      String(call[0]).includes('directory_deprovision_effects'))).toBe(false)
  })

  it('stops with 409 when user UPDATE returns zero rows (ledger already claimed → txn rolls back)', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
      iat: Math.floor(Date.now() / 1000) - 60,
    })
    pgMocks.query
      .mockResolvedValueOnce(LEDGER_PENDING)
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          is_active: true,
          activation_status: 'activated',
          updated_at: '2026-03-13T00:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          username: null,
          mobile: null,
          is_active: true,
          activation_status: 'activated',
          access_generation: 0,
        }],
      })
      // Ledger consume succeeds
      .mockResolvedValueOnce({
        rows: [{
          id: 'invite-1',
          user_id: 'user-1',
          email: 'alpha@example.com',
          preset_id: 'attendance-employee',
          product_mode: 'attendance',
          role_id: null,
          invited_by: 'admin-1',
          invite_token: 'invite-accept-token',
          status: 'accepted',
          accepted_at: '2026-03-13T00:05:00.000Z',
          consumed_by: 'user-1',
          last_sent_at: '2026-03-13T00:00:00.000Z',
          created_at: '2026-03-13T00:00:00.000Z',
          updated_at: '2026-03-13T00:05:00.000Z',
        }],
      })
      // Zero-row user UPDATE (race / activation drift) → throw rolls back ledger too
      .mockResolvedValueOnce({ rows: [] })
    bcryptMocks.hash.mockResolvedValue('hashed-password')

    const response = await invokeRoute('post', '/invite/accept', {
      body: {
        token: 'invite-accept-token',
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(409)
    expect((response.body as Record<string, any>).code).toBe('INVITE_TARGET_UPDATE_MISMATCH')
    expect(String(pgMocks.query.mock.calls[3]?.[0] || '')).toContain('UPDATE user_invites')
    expect(String(pgMocks.query.mock.calls[4]?.[0] || '')).toContain('UPDATE users')
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
  })

  // The ledger read before the transaction is not the authority: a row that stops being pending
  // after that read is refused by the consume inside the transaction, and nothing is written.
  it('stops with 409 when the ledger consume inside the transaction returns no row', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
      iat: Math.floor(Date.now() / 1000) - 60,
    })
    pgMocks.query
      .mockResolvedValueOnce(LEDGER_PENDING)
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          is_active: true,
          activation_status: 'activated',
          updated_at: '2026-03-13T00:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          username: null,
          mobile: null,
          is_active: true,
          activation_status: 'activated',
          access_generation: 0,
        }],
      })
      // Ledger consume zero rows (no longer pending by the time the transaction runs)
      .mockResolvedValueOnce({ rows: [] })
    bcryptMocks.hash.mockResolvedValue('hashed-password')

    const response = await invokeRoute('post', '/invite/accept', {
      body: {
        token: 'invite-missing-ledger',
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(409)
    expect((response.body as Record<string, any>).code).toBe('INVITE_LEDGER_CONSUME_FAILED')
    // ledger read + getInviteTarget + user mutex + ledger UPDATE only; password write must not run
    expect(pgMocks.query).toHaveBeenCalledTimes(4)
    expect(String(pgMocks.query.mock.calls[3]?.[0] || '')).toContain('UPDATE user_invites')
    expect(sessionMocks.revokeUserSessions).not.toHaveBeenCalled()
    expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
  })

  it('stops with 409 when the invite is revoked after the ledger read (status != pending → zero RETURNING)', async () => {
    inviteTokenMocks.verifyInviteToken.mockReturnValue({
      type: 'invite',
      userId: 'user-1',
      email: 'alpha@example.com',
      presetId: 'attendance-employee',
      iat: Math.floor(Date.now() / 1000) - 60,
    })
    pgMocks.query
      .mockResolvedValueOnce(LEDGER_PENDING)
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          is_active: true,
          activation_status: 'activated',
          updated_at: '2026-03-13T00:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          username: null,
          mobile: null,
          is_active: true,
          activation_status: 'activated',
          access_generation: 0,
        }],
      })
      // UPDATE ... WHERE status='pending' matches nothing for revoked rows
      .mockResolvedValueOnce({ rows: [] })
    bcryptMocks.hash.mockResolvedValue('hashed-password')

    const response = await invokeRoute('post', '/invite/accept', {
      body: {
        token: 'invite-revoked-token',
        password: 'WelcomePass9A',
      },
    })

    expect(response.statusCode).toBe(409)
    expect((response.body as Record<string, any>).code).toBe('INVITE_LEDGER_CONSUME_FAILED')
    expect(pgMocks.query.mock.calls.some((call) => String(call[0]).includes('UPDATE users'))).toBe(false)
    expect(authServiceMocks.checkPasswordLogin).not.toHaveBeenCalled()
  })

  // Concurrent single-winner + real ROLLBACK are proven against Postgres in
  // tests/integration/invite-accept-concurrency-rollback.db.test.ts (not mock memory).

  describe('the session of the acceptance, with the real AuthService', () => {
    // One account, its ledger row, its watermark and its sessions: enough state for a request to be judged by what the one before it wrote.
    async function accountWithPendingInvite() {
      const { authService: real } = await vi.importActual<RealAuthService>('../../src/auth/AuthService')
      for (const [name, mock] of Object.entries(authServiceMocks)) {
        const method = (real as unknown as Record<string, (...args: unknown[]) => unknown>)[name]
        mock.mockImplementation((...args: unknown[]) => method.apply(real, args))
      }
      inviteTokenMocks.verifyInviteToken.mockReturnValue({ type: 'invite', userId: 'user-1', email: 'alpha@example.com', presetId: null, iat: Math.floor(Date.now() / 1000) - 60 })
      bcryptMocks.hash.mockImplementation(async (password: string) => `hash of ${password}`)
      bcryptMocks.compare.mockImplementation(async (password: string, hash: string) => hash === `hash of ${password}`)

      const user = {
        id: 'user-1', email: 'alpha@example.com', username: null, mobile: null, name: 'Alpha', role: 'user', permissions: [], password_hash: 'hash of Before1Pass',
        access_generation: 0, is_active: true, must_change_password: false, activation_status: 'activated', local_password_set: true, created_at: '2026-03-13T00:00:00.000Z', updated_at: '2026-03-13T00:00:00.000Z',
      }
      const sessions = new Set<unknown>()
      let pending = true
      let watermarkMs: number | null = null
      const answer = (...rows: Array<Record<string, unknown>>) => ({ rows, rowCount: rows.length })
      pgMocks.query.mockImplementation(async (statement: string, params: unknown[] = []) => {
        const sql = String(statement)
        const watermarkUs = String((watermarkMs ?? 0) * 1000)
        if (sql.includes('INSERT INTO user_session_revocations')) {
          watermarkMs = Date.now()
          const at = new Date(watermarkMs)
          return answer({ revoked_after: at, updated_at: at, updated_by: params[1], reason: params[2], watermark_us: String(watermarkMs * 1000), row_version: '1' })
        }
        if (sql.includes('INSERT INTO user_sessions')) {
          if (params.length > 7 && (params[7] !== watermarkUs || params[8] !== '1')) return answer()
          sessions.add(params[0])
          return answer({ id: params[0], user_id: params[1] })
        }
        if (sql.includes('FROM user_sessions')) return answer({ active: sessions.has(params[0]) })
        if (sql.includes('AS wait_ms')) {
          if (watermarkMs === null || params[1] !== watermarkUs) return answer()
          const issuedAt = Math.floor(watermarkMs / 1000) + 1
          return answer({ issued_at: String(issuedAt), wait_ms: String(issuedAt * 1000 - Date.now()) })
        }
        if (sql.includes('FROM user_session_revocations')) {
          return watermarkMs === null ? answer() : answer({ revoked_after: new Date(watermarkMs), updated_at: new Date(watermarkMs), updated_by: null, reason: null })
        }
        if (sql.includes('UPDATE user_invites')) {
          pending = false
          return answer({ id: 'invite-1', user_id: 'user-1', status: 'accepted' })
        }
        if (sql.includes('FROM user_invites')) return answer({ pending })
        if (/UPDATE users\s+SET password_hash/.test(sql)) user.password_hash = String(params[0])
        if (/UPDATE users|FROM users\s+WHERE/.test(sql)) return answer({ ...user })
        return answer()
      })
      return real
    }
    const me = (token: string) => invokeRoute('get', '/me', { headers: { authorization: `Bearer ${token}` } })

    it('is accepted by the very first request, and a session from before the acceptance is refused', async () => {
      const real = await accountWithPendingInvite()
      const earlier = String((await real.login('alpha@example.com', 'Before1Pass'))?.token)
      expect((await me(earlier)).statusCode).toBe(200)

      const accepted = await invokeRoute('post', '/invite/accept', { body: { token: 'invite-accept-token', password: 'WelcomePass9A' } })
      expect(accepted.statusCode).toBe(200)
      const first = await me((accepted.body as { data: { token: string } }).data.token)

      expect(first.statusCode).toBe(200)
      expect((first.body as { data: { user: { id: string } } }).data.user.id).toBe('user-1')
      expect((await me(earlier)).statusCode).toBe(401)
    })

    it('a failure to open it is not answered as an acceptance that wrote nothing', async () => {
      await accountWithPendingInvite()
      authServiceMocks.checkPasswordLogin.mockRejectedValue(lockWaitRanOut())

      const response = await invokeRoute('post', '/invite/accept', { body: { token: 'invite-accept-token', password: 'WelcomePass9A' } })

      expect(response.statusCode).toBe(500)
      expect(response.body).toEqual({
        success: false,
        error: 'Invite accepted but automatic login failed',
        code: 'INVITE_ACCEPTED_LOGIN_REQUIRED',
      })
    })
  })
})
