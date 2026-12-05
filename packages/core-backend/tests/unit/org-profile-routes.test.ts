/**
 * Enterprise profile routes (src/routes/org-profile.ts): the tenant-binding matrix.
 *
 *   GET /api/org-profiles/mine   R1, any signed-in session
 *   GET /api/admin/org-profile   W1, platform administrators
 *   PUT /api/admin/org-profile   W2, platform administrators
 *
 * WHAT IS REAL. The route-level `authenticate` is the real `jwtAuthMiddleware`; only
 * `authService.verifyToken` is stubbed, so `req.authenticatedTenantId` and the `x-tenant-id` back-fill
 * of `req.user.tenantId` happen exactly as in production. `ensurePlatformAdmin` is real; its RBAC
 * lookup (`rbac/service.isAdmin`) is driven here. `authService.listActiveMembershipOrgIds` and
 * `authService.resolveSessionTenantId` run for real against a fake pool / transaction client.
 *
 * WHAT IS FAKED. `db/pg` (`query`, `transaction`) and `poolManager.get()` answer from an in-memory state.
 * The fakes honour the exact SQL text the routes send (an `ANY($1)` filter, `WHERE org_id = $1`,
 * `AND version = $5`), so a route that drops one of those clauses is seen here; row locks, `ON CONFLICT`
 * and CHECK constraints are only exercised by the real-database suite
 * (tests/integration/org-profiles.db.test.ts).
 *
 * Synthetic identifiers only: org-alpha, org-beta, org-gamma, user-admin, user-member.
 */
import express, { type Express } from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'

const pg = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn() }))
const rbac = vi.hoisted(() => ({ isAdmin: vi.fn() }))
const audit = vi.hoisted(() => ({ auditLog: vi.fn() }))

vi.mock('../../src/db/pg', () => ({
  pool: { query: vi.fn() },
  query: pg.query,
  transaction: pg.transaction,
  getPoolStats: () => ({ total: 0, idle: 0, waiting: 0 }),
}))
vi.mock('../../src/rbac/service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAdmin: rbac.isAdmin,
}))
vi.mock('../../src/audit/audit', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  auditLog: audit.auditLog,
}))

import { authService } from '../../src/auth/AuthService'
import { jwtAuthMiddleware } from '../../src/auth/jwt-middleware'
import { Logger } from '../../src/core/logger'
import { poolManager } from '../../src/integration/db/connection-pool'
import { orgProfileRouter } from '../../src/routes/org-profile'

// ---------------------------------------------------------------------------
// In-memory state behind the fakes
// ---------------------------------------------------------------------------

interface Membership { userId: string; orgId: string; active: boolean }
interface StoredRow { name: string; short_name: string | null; version: number }
interface Integration { orgId: string; provider: string; status: string; corpName: string | null }

const state = {
  memberships: [] as Membership[],
  /** Membership rows as the write transaction sees them; null = same as `memberships`. */
  txMemberships: null as Membership[] | null,
  profiles: new Map<string, StoredRow>(),
  integrations: [] as Integration[],
  admins: new Set<string>(),
  /** The INSERT finds the key taken by a concurrent writer (ON CONFLICT DO NOTHING returns no row). */
  insertLosesRace: false,
  /** The UPDATE finds the version moved by a concurrent writer. */
  updateLosesRace: false,
  failPoolQuery: null as Error | null,
  failTransaction: null as Error | null,
  failSuggestion: null as Error | null,
}

const ADMIN = 'user-admin'
const MEMBER = 'user-member'

/** What `jwtAuthMiddleware` gets back from `verifyToken`, by bearer token. */
const TOKENS: Record<string, { id: string; tenantId?: string }> = {
  'tok-admin-alpha': { id: ADMIN, tenantId: 'org-alpha' },
  'tok-admin-none': { id: ADMIN },
  // A claim the user is not an active member of. Production `verifyToken` drops it; the token-trust
  // development path (RBAC_TOKEN_TRUST, non-production only) does not. The routes check again.
  'tok-admin-gamma': { id: ADMIN, tenantId: 'org-gamma' },
  'tok-member-alpha': { id: MEMBER, tenantId: 'org-alpha' },
  'tok-member-none': { id: MEMBER },
}

/**
 * The organizations of `userId`, as the membership statement `sql` selects them: the active-membership
 * filter is honoured only when the statement carries it, so a statement that drops it is seen here as the
 * extra rows it would return, not as an unknown statement.
 */
function activeOrgIdsOf(rows: Membership[], userId: string, sql: string): string[] {
  const activeOnly = /uo\.is_active = true/.test(sql)
  return rows.filter((row) => row.userId === userId && (row.active || !activeOnly)).map((row) => row.orgId).sort()
}

/** The pool behind `authService` (membership reads outside a transaction). */
const membershipPool = {
  query: vi.fn(async (sql: string, params: unknown[]) => {
    if (!/FROM user_orgs uo\s+JOIN users u/.test(sql)) throw new Error('unexpected pool statement')
    const orgIds = activeOrgIdsOf(state.memberships, String(params[0]), sql)
    const requested = params.length > 1 ? String(params[1]) : undefined
    return { rows: orgIds.filter((orgId) => requested === undefined || orgId === requested).map((org_id) => ({ org_id })) }
  }),
}

interface TxClient { query: ReturnType<typeof vi.fn>; statements: Array<{ sql: string; params: unknown[] }> }
let txClients: TxClient[] = []

async function txStatement(sql: string, params: unknown[]) {
  if (/FROM user_orgs uo/.test(sql)) {
    const rows = state.txMemberships ?? state.memberships
    const orgIds = activeOrgIdsOf(rows, String(params[0]), sql)
    return { rows: orgIds.filter((orgId) => orgId === String(params[1])).map((org_id) => ({ org_id })) }
  }
  if (/^SELECT org_id, name, short_name, version FROM org_profiles WHERE org_id = \$1 FOR UPDATE$/.test(sql)) {
    const row = state.profiles.get(String(params[0]))
    return { rows: row ? [{ org_id: params[0], ...row }] : [] }
  }
  if (/^\s*INSERT INTO org_profiles/.test(sql)) {
    const orgId = String(params[0])
    if (state.insertLosesRace || state.profiles.has(orgId)) return { rows: [] }
    state.profiles.set(orgId, { name: String(params[1]), short_name: params[2] as string | null, version: 1 })
    return { rows: [{ version: 1 }] }
  }
  if (/^\s*UPDATE org_profiles/.test(sql)) {
    const orgId = String(params[0])
    const row = state.profiles.get(orgId)
    const versionGuarded = /WHERE org_id = \$1 AND version = \$5/.test(sql)
    if (!row || state.updateLosesRace || (versionGuarded && row.version !== params[4])) return { rows: [] }
    const next = { name: String(params[1]), short_name: params[2] as string | null, version: row.version + 1 }
    state.profiles.set(orgId, next)
    return { rows: [{ version: next.version }] }
  }
  throw new Error('unexpected transaction statement')
}

async function poolStatement(sql: string, params: unknown[]) {
  if (/FROM org_profiles/.test(sql)) {
    if (state.failPoolQuery) throw state.failPoolQuery
    // Honour the filter only when the statement carries it, so a route that drops it is visible.
    const filter = /WHERE org_id = ANY\(\$1::text\[\]\)/.test(sql) ? new Set(params[0] as string[]) : null
    const rows = [...state.profiles.entries()]
      .filter(([orgId]) => filter === null || filter.has(orgId))
      .map(([org_id, row]) => ({ org_id, ...row }))
    return { rows }
  }
  if (/FROM directory_integrations/.test(sql)) {
    if (state.failSuggestion) throw state.failSuggestion
    const byOrg = /WHERE org_id = \$1/.test(sql)
    const names = state.integrations
      .filter((row) => (!byOrg || row.orgId === params[0]) && row.provider === 'dingtalk' && row.status === 'active')
      .map((row) => (row.corpName ?? '').trim())
      .filter((name) => name !== '')
    return { rows: [...new Set(names)].slice(0, 2).map((corp_name) => ({ corp_name })) }
  }
  throw new Error('unexpected pool statement')
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const pinned = usePinnedServer()

function buildApp(): Express {
  const app = express()
  app.use(express.json())
  app.use(orgProfileRouter())
  return app
}

let loggedErrors: string[] = []

beforeEach(() => {
  state.memberships = [
    { userId: ADMIN, orgId: 'org-alpha', active: true },
    { userId: ADMIN, orgId: 'org-beta', active: true },
    { userId: MEMBER, orgId: 'org-alpha', active: true },
    { userId: MEMBER, orgId: 'org-beta', active: true },
  ]
  state.txMemberships = null
  state.profiles = new Map([
    ['org-alpha', { name: 'Org Alpha Ltd', short_name: 'Alpha', version: 2 }],
    ['org-gamma', { name: 'Org Gamma Ltd', short_name: 'Gamma', version: 1 }],
  ])
  state.integrations = [{ orgId: 'org-alpha', provider: 'dingtalk', status: 'active', corpName: ' Org Alpha Corp ' }]
  state.admins = new Set([ADMIN])
  state.insertLosesRace = false
  state.updateLosesRace = false
  state.failPoolQuery = null
  state.failTransaction = null
  state.failSuggestion = null
  txClients = []
  loggedErrors = []

  pg.query.mockReset()
  pg.query.mockImplementation(poolStatement)
  pg.transaction.mockReset()
  pg.transaction.mockImplementation(async (handler: (client: TxClient) => Promise<unknown>) => {
    if (state.failTransaction) throw state.failTransaction
    const client: TxClient = {
      statements: [],
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        client.statements.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
        return txStatement(sql.replace(/\s+/g, ' ').trim(), params)
      }),
    }
    txClients.push(client)
    return handler(client)
  })
  membershipPool.query.mockClear()
  rbac.isAdmin.mockReset()
  rbac.isAdmin.mockImplementation(async (userId: string) => state.admins.has(userId))
  audit.auditLog.mockReset()
  audit.auditLog.mockResolvedValue(undefined)

  vi.spyOn(poolManager, 'get').mockReturnValue(membershipPool as never)
  vi.spyOn(authService, 'verifyToken').mockImplementation(async (token: string) => {
    const claim = TOKENS[token]
    if (!claim) return null
    return {
      id: claim.id,
      email: '',
      name: claim.id,
      role: 'user',
      permissions: [],
      is_active: true,
      must_change_password: false,
      created_at: new Date(0),
      updated_at: new Date(0),
      ...(claim.tenantId ? { tenantId: claim.tenantId } : {}),
    } as never
  })
  vi.spyOn(Logger.prototype, 'error').mockImplementation((message: string) => {
    loggedErrors.push(message)
  })
  vi.spyOn(Logger.prototype, 'warn').mockImplementation((message: string) => {
    loggedErrors.push(message)
  })
  pinned.setApp(buildApp())
})

afterEach(() => {
  vi.restoreAllMocks()
})

type Method = 'get' | 'put'

function call(method: Method, path: string, options: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  let pending = request(pinned.url())[method](path)
  if (options.token) pending = pending.set('Authorization', `Bearer ${options.token}`)
  for (const [name, value] of Object.entries(options.headers ?? {})) pending = pending.set(name, value)
  return options.body === undefined ? pending : pending.send(options.body as object)
}

/** Every read, write, membership lookup and audit call the routes made after the gate. */
function downstream() {
  return {
    poolQueries: pg.query.mock.calls.length,
    transactions: pg.transaction.mock.calls.length,
    membershipQueries: membershipPool.query.mock.calls.length,
    audits: audit.auditLog.mock.calls.length,
  }
}

const NONE = { poolQueries: 0, transactions: 0, membershipQueries: 0, audits: 0 }

const VALID_BODY = { name: 'Org Alpha Holdings', shortName: 'Alpha H', expectedVersion: 2 }

/** Every org identifier a transaction statement was given. */
function orgIdsWritten(): string[] {
  return txClients.flatMap((client) => client.statements.filter((s) => /org_profiles/.test(s.sql)).map((s) => String(s.params[0])))
}

const FIXED_503 = { ok: false, error: { code: 'ORG_PROFILE_UNAVAILABLE', message: 'Organization profile is temporarily unavailable' } }
const SECRET = 'secret-marker-7f3a'

// ---------------------------------------------------------------------------
// R1  GET /api/org-profiles/mine
// ---------------------------------------------------------------------------

describe('R1 GET /api/org-profiles/mine', () => {
  it('lists exactly the caller\'s active memberships, adds their names, and marks the session organization', async () => {
    const res = await call('get', '/api/org-profiles/mine', { token: 'tok-member-alpha' })
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.body).toEqual({
      ok: true,
      data: {
        currentOrgId: 'org-alpha',
        items: [
          { orgId: 'org-alpha', name: 'Org Alpha Ltd', shortName: 'Alpha' },
          { orgId: 'org-beta', name: null, shortName: null },
        ],
      },
    })
    // The profile read is restricted to the membership set the session-orgs function returned. The
    // statement is pinned as text (the fake does not parse SQL); the real-database suite runs it.
    expect(pg.query).toHaveBeenCalledTimes(1)
    expect(pg.query.mock.calls[0][0]).toBe('SELECT org_id, name, short_name, version FROM org_profiles WHERE org_id = ANY($1::text[])')
    expect(pg.query.mock.calls[0][1]).toEqual([['org-alpha', 'org-beta']])
    expect(membershipPool.query.mock.calls.map((c) => c[1])).toEqual([[MEMBER]])
  })

  it('another organization\'s profile never appears, even when the profile read returns its row', async () => {
    // The statement filter is dropped by the fake: every stored row comes back, org-gamma included.
    pg.query.mockImplementation(async () => ({
      rows: [...state.profiles.entries()].map(([org_id, row]) => ({ org_id, ...row })),
    }))
    const res = await call('get', '/api/org-profiles/mine', { token: 'tok-member-alpha' })
    expect(res.status).toBe(200)
    expect(res.body.data.items.map((item: { orgId: string }) => item.orgId)).toEqual(['org-alpha', 'org-beta'])
    expect(JSON.stringify(res.body)).not.toContain('Gamma')
  })

  it('a deactivated membership disappears from the list', async () => {
    state.memberships = state.memberships.map((row) => (row.userId === MEMBER && row.orgId === 'org-alpha' ? { ...row, active: false } : row))
    const res = await call('get', '/api/org-profiles/mine', { token: 'tok-member-none' })
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ currentOrgId: null, items: [{ orgId: 'org-beta', name: null, shortName: null }] })
    expect(pg.query.mock.calls[0][1]).toEqual([['org-beta']])
  })

  it('currentOrgId comes from the verified session only: x-tenant-id, x-org-id and x-workspace-id change nothing', async () => {
    const res = await call('get', '/api/org-profiles/mine', {
      token: 'tok-member-none',
      headers: { 'x-tenant-id': 'org-beta', 'x-org-id': 'org-beta', 'x-workspace-id': 'org-beta' },
    })
    expect(res.status).toBe(200)
    expect(res.body.data.currentOrgId).toBeNull()
    expect(res.body.data.items.map((item: { orgId: string }) => item.orgId)).toEqual(['org-alpha', 'org-beta'])
  })

  it('a session claim outside the active memberships is not reported as current', async () => {
    const res = await call('get', '/api/org-profiles/mine', { token: 'tok-admin-gamma' })
    expect(res.status).toBe(200)
    expect(res.body.data.currentOrgId).toBeNull()
    expect(JSON.stringify(res.body)).not.toContain('org-gamma')
  })

  it('takes no parameter: any query key is 400 before anything is read', async () => {
    for (const query of ['orgId=org-gamma', 'tenantId=org-gamma', 'q=Gamma', 'anything=1']) {
      const res = await call('get', `/api/org-profiles/mine?${query}`, { token: 'tok-member-alpha' })
      expect(res.status, query).toBe(400)
      expect(res.body.error.code).toBe('ORG_PROFILE_UNKNOWN_PARAMETERS')
      expect(res.headers['cache-control']).toBe('private, no-store')
    }
    expect(downstream()).toEqual(NONE)
  })

  it('a caller without memberships gets an empty list and no profile read', async () => {
    state.memberships = []
    const res = await call('get', '/api/org-profiles/mine', { token: 'tok-member-none' })
    expect(res.body).toEqual({ ok: true, data: { currentOrgId: null, items: [] } })
    expect(pg.query).not.toHaveBeenCalled()
  })

  it('without a token the route\'s own authentication answers 401, marked no-store, and nothing is read', async () => {
    for (const [method, path] of [['get', '/api/org-profiles/mine'], ['get', '/api/admin/org-profile'], ['put', '/api/admin/org-profile']] as const) {
      const res = await call(method, path, method === 'put' ? { body: VALID_BODY } : {})
      expect(res.status, path).toBe(401)
      expect(res.headers['cache-control'], path).toBe('private, no-store')
    }
    expect(downstream()).toEqual(NONE)
    expect(rbac.isAdmin).not.toHaveBeenCalled()
  })

  it('a failure is the fixed 503: no internal text in the body, class and SQLSTATE only in the log', async () => {
    state.failPoolQuery = Object.assign(new Error(`relation leaked ${SECRET}`), { code: '42P01' })
    const res = await call('get', '/api/org-profiles/mine', { token: 'tok-member-alpha' })
    expect(res.status).toBe(503)
    expect(res.body).toEqual(FIXED_503)
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(JSON.stringify(res.body)).not.toContain(SECRET)
    expect(loggedErrors).toEqual(['org profile read failed: Error 42P01'])
  })
})

// ---------------------------------------------------------------------------
// W1  GET /api/admin/org-profile
// ---------------------------------------------------------------------------

describe('W1 GET /api/admin/org-profile', () => {
  it('a non-administrator is refused 403 with zero downstream calls', async () => {
    const res = await call('get', '/api/admin/org-profile', { token: 'tok-member-alpha' })
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN', message: 'Admin access required' } })
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(downstream()).toEqual(NONE)
    expect(rbac.isAdmin).toHaveBeenCalledWith(MEMBER)
  })

  it('answers the profile of the session organization, with the same organization\'s DingTalk name as a suggestion', async () => {
    const res = await call('get', '/api/admin/org-profile', { token: 'tok-admin-alpha' })
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.body).toEqual({
      ok: true,
      data: { orgId: 'org-alpha', name: 'Org Alpha Ltd', shortName: 'Alpha', version: 2, suggestedName: 'Org Alpha Corp' },
    })
    expect(pg.query.mock.calls.map((c) => c[1])).toEqual([[['org-alpha']], ['org-alpha']])
    expect(pg.query.mock.calls[1][0]).toContain("SELECT DISTINCT btrim(config->>'corpName') AS corp_name")
  })

  it('an organization without a profile answers nulls and version 0', async () => {
    const res = await call('get', '/api/admin/org-profile', { token: 'tok-admin-alpha' })
    expect(res.status).toBe(200)
    state.profiles.delete('org-alpha')
    const empty = await call('get', '/api/admin/org-profile', { token: 'tok-admin-alpha' })
    expect(empty.body.data).toEqual({ orgId: 'org-alpha', name: null, shortName: null, version: 0, suggestedName: 'Org Alpha Corp' })
  })

  it('only x-tenant-id (and x-org-id, x-workspace-id) with no session organization is 409, never a fallback, and nothing is read', async () => {
    for (const header of ['x-tenant-id', 'x-org-id', 'x-workspace-id']) {
      const res = await call('get', '/api/admin/org-profile', { token: 'tok-admin-none', headers: { [header]: 'org-alpha' } })
      expect(res.status, header).toBe(409)
      expect(res.body.error.code).toBe('SESSION_ORG_REQUIRED')
    }
    const bare = await call('get', '/api/admin/org-profile', { token: 'tok-admin-none' })
    expect(bare.status).toBe(409)
    expect(downstream()).toEqual(NONE)
  })

  it('an organization named by a query key is 400; one named by a header has no effect', async () => {
    const queried = await call('get', '/api/admin/org-profile?orgId=org-gamma', { token: 'tok-admin-alpha' })
    expect(queried.status).toBe(400)
    expect(downstream()).toEqual(NONE)
    const headed = await call('get', '/api/admin/org-profile', {
      token: 'tok-admin-alpha',
      headers: { 'x-tenant-id': 'org-gamma', 'x-org-id': 'org-gamma', 'x-workspace-id': 'org-gamma' },
    })
    expect(headed.status).toBe(200)
    expect(headed.body.data.orgId).toBe('org-alpha')
    expect(pg.query.mock.calls.map((c) => c[1])).toEqual([[['org-alpha']], ['org-alpha']])
  })

  it('a session organization the caller is no longer an active member of is 403 and its profile is not read', async () => {
    const res = await call('get', '/api/admin/org-profile', { token: 'tok-admin-gamma' })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('SESSION_ORG_NOT_MEMBER')
    expect(pg.query).not.toHaveBeenCalled()
  })

  it('the suggestion is left out when the integrations disagree, the name breaks the rule, or the read fails', async () => {
    state.integrations.push({ orgId: 'org-alpha', provider: 'dingtalk', status: 'active', corpName: 'Org Alpha Other' })
    expect((await call('get', '/api/admin/org-profile', { token: 'tok-admin-alpha' })).body.data.suggestedName).toBeNull()

    state.integrations = [{ orgId: 'org-alpha', provider: 'dingtalk', status: 'active', corpName: 'Org‮Alpha' }]
    expect((await call('get', '/api/admin/org-profile', { token: 'tok-admin-alpha' })).body.data.suggestedName).toBeNull()

    state.integrations = [
      { orgId: 'org-alpha', provider: 'dingtalk', status: 'inactive', corpName: 'Org Alpha Corp' },
      { orgId: 'org-beta', provider: 'dingtalk', status: 'active', corpName: 'Org Beta Corp' },
    ]
    expect((await call('get', '/api/admin/org-profile', { token: 'tok-admin-alpha' })).body.data.suggestedName).toBeNull()

    state.failSuggestion = Object.assign(new Error(`config leaked ${SECRET}`), { code: '42P01' })
    const failed = await call('get', '/api/admin/org-profile', { token: 'tok-admin-alpha' })
    expect(failed.status).toBe(200)
    expect(failed.body.data.suggestedName).toBeNull()
    expect(JSON.stringify(failed.body)).not.toContain(SECRET)
    expect(loggedErrors.join('\n')).not.toContain(SECRET)
  })

  it('an RBAC failure in the administrator check is the fixed 503 with zero downstream calls', async () => {
    rbac.isAdmin.mockRejectedValue(new Error(`rbac down ${SECRET}`))
    const res = await call('get', '/api/admin/org-profile', { token: 'tok-admin-alpha' })
    expect(res.status).toBe(503)
    expect(res.body).toEqual(FIXED_503)
    expect(downstream()).toEqual(NONE)
    expect(loggedErrors).toEqual(['org profile administrator read failed: Error'])
  })
})

// ---------------------------------------------------------------------------
// W2  PUT /api/admin/org-profile
// ---------------------------------------------------------------------------

describe('W2 PUT /api/admin/org-profile: who and which organization', () => {
  it('a non-administrator is refused 403 with zero downstream calls', async () => {
    const res = await call('put', '/api/admin/org-profile', { token: 'tok-member-alpha', body: VALID_BODY })
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN', message: 'Admin access required' } })
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(downstream()).toEqual(NONE)
  })

  it('an RBAC failure in the administrator check is the fixed 503 with zero downstream calls', async () => {
    rbac.isAdmin.mockRejectedValue(new Error(`rbac down ${SECRET}`))
    const res = await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: VALID_BODY })
    expect(res.status).toBe(503)
    expect(res.body).toEqual(FIXED_503)
    expect(downstream()).toEqual(NONE)
  })

  it('writes to the session organization; x-tenant-id, x-org-id and x-workspace-id naming another one change nothing', async () => {
    const res = await call('put', '/api/admin/org-profile', {
      token: 'tok-admin-alpha',
      headers: { 'x-tenant-id': 'org-beta', 'x-org-id': 'org-beta', 'x-workspace-id': 'org-beta' },
      body: VALID_BODY,
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, data: { orgId: 'org-alpha', name: 'Org Alpha Holdings', shortName: 'Alpha H', version: 3 } })
    expect(orgIdsWritten()).toEqual(['org-alpha', 'org-alpha'])
    expect(state.profiles.has('org-beta')).toBe(false)
  })

  it('only x-tenant-id with no session organization is 409 SESSION_ORG_REQUIRED, never a fallback, and nothing is written', async () => {
    for (const headers of [{ 'x-tenant-id': 'org-alpha' }, { 'x-org-id': 'org-alpha' }, { 'x-workspace-id': 'org-alpha' }, {}]) {
      const res = await call('put', '/api/admin/org-profile', { token: 'tok-admin-none', headers, body: VALID_BODY })
      expect(res.status, JSON.stringify(headers)).toBe(409)
      expect(res.body.error.code).toBe('SESSION_ORG_REQUIRED')
    }
    expect(downstream()).toEqual(NONE)
    expect(state.profiles.has('default')).toBe(false)
  })

  it('a body naming an organization is 400 whatever the session holds (the body is judged first)', async () => {
    for (const key of ['orgId', 'tenantId', 'workspaceId', 'org_id', 'organizationId', 'version', 'extra']) {
      for (const token of ['tok-admin-alpha', 'tok-admin-none']) {
        const res = await call('put', '/api/admin/org-profile', { token, body: { ...VALID_BODY, [key]: 'org-beta' } })
        expect(res.status, `${key} ${token}`).toBe(400)
        expect(res.body.error.code).toBe('ORG_PROFILE_UNKNOWN_FIELDS')
      }
    }
    expect(downstream()).toEqual(NONE)
  })

  it('a body or a query naming another organization never selects the organization written', async () => {
    await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: { ...VALID_BODY, orgId: 'org-beta', tenantId: 'org-beta' } })
    await call('put', '/api/admin/org-profile?orgId=org-beta&tenantId=org-beta', { token: 'tok-admin-alpha', body: VALID_BODY })
    expect(orgIdsWritten().filter((orgId) => orgId !== 'org-alpha')).toEqual([])
    expect(state.profiles.has('org-beta')).toBe(false)
  })

  it('any query key is 400 before the body is read or anything is written', async () => {
    for (const query of ['orgId=org-beta', 'tenantId=org-beta', 'dryRun=1']) {
      const res = await call('put', `/api/admin/org-profile?${query}`, { token: 'tok-admin-alpha', body: VALID_BODY })
      expect(res.status, query).toBe(400)
      expect(res.body.error.code).toBe('ORG_PROFILE_UNKNOWN_PARAMETERS')
    }
    expect(downstream()).toEqual(NONE)
  })

  it('the membership is checked again inside the write transaction, on its client, holding the row; a revoked one writes nothing', async () => {
    state.txMemberships = state.memberships.map((row) => (row.userId === ADMIN && row.orgId === 'org-alpha' ? { ...row, active: false } : row))
    const res = await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: VALID_BODY })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('SESSION_ORG_NOT_MEMBER')
    expect(txClients).toHaveLength(1)
    const [first, ...rest] = txClients[0].statements
    expect(first.sql).toMatch(/FROM user_orgs uo JOIN users u ON u\.id = uo\.user_id .* AND uo\.is_active = true AND u\.is_active = true LIMIT 1 FOR SHARE OF uo$/)
    expect(first.params).toEqual([ADMIN, 'org-alpha'])
    expect(rest).toEqual([])
    expect(membershipPool.query).not.toHaveBeenCalled()
    expect(audit.auditLog).not.toHaveBeenCalled()
    expect(state.profiles.get('org-alpha')?.version).toBe(2)
  })

  it('a session claim the caller is not an active member of writes nothing (the transaction check, not the token, decides)', async () => {
    const res = await call('put', '/api/admin/org-profile', { token: 'tok-admin-gamma', body: { ...VALID_BODY, expectedVersion: 1 } })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('SESSION_ORG_NOT_MEMBER')
    expect(state.profiles.get('org-gamma')).toEqual({ name: 'Org Gamma Ltd', short_name: 'Gamma', version: 1 })
    expect(txClients[0].statements).toHaveLength(1)
  })
})

describe('W2 PUT /api/admin/org-profile: versions and writes', () => {
  it('a stale expectedVersion is 409 and nothing is written or audited', async () => {
    const res = await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: { ...VALID_BODY, expectedVersion: 1 } })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('ORG_PROFILE_VERSION_CONFLICT')
    expect(txClients[0].statements.map((s) => s.sql.split(' ')[0])).toEqual(['SELECT', 'SELECT'])
    expect(state.profiles.get('org-alpha')).toEqual({ name: 'Org Alpha Ltd', short_name: 'Alpha', version: 2 })
    expect(audit.auditLog).not.toHaveBeenCalled()
  })

  it('expectedVersion 0 means "no profile yet": 409 when one exists, and a version above 0 is 409 when none exists', async () => {
    const exists = await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: { ...VALID_BODY, expectedVersion: 0 } })
    expect(exists.status).toBe(409)
    state.profiles.delete('org-alpha')
    const missing = await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: { ...VALID_BODY, expectedVersion: 1 } })
    expect(missing.status).toBe(409)
    expect(state.profiles.has('org-alpha')).toBe(false)
    expect(audit.auditLog).not.toHaveBeenCalled()
  })

  it('a writer that loses the race on the UPDATE or on the INSERT gets 409', async () => {
    state.updateLosesRace = true
    expect((await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: VALID_BODY })).status).toBe(409)
    state.profiles.delete('org-alpha')
    state.insertLosesRace = true
    expect((await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: { ...VALID_BODY, expectedVersion: 0 } })).status).toBe(409)
    expect(audit.auditLog).not.toHaveBeenCalled()
  })

  it('the UPDATE itself is guarded by the version, not only the read before it', async () => {
    const res = await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: VALID_BODY })
    expect(res.status).toBe(200)
    const update = txClients[0].statements.find((s) => s.sql.startsWith('UPDATE org_profiles'))
    expect(update?.sql).toContain('WHERE org_id = $1 AND version = $5')
    expect(update?.params).toEqual(['org-alpha', 'Org Alpha Holdings', 'Alpha H', ADMIN, 2])
  })

  it('creates a profile: version 1, audited with field names only', async () => {
    state.profiles.delete('org-alpha')
    const res = await call('put', '/api/admin/org-profile', {
      token: 'tok-admin-alpha',
      body: { name: '  Org Alpha Ltd  ', shortName: 'Alpha', expectedVersion: 0 },
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, data: { orgId: 'org-alpha', name: 'Org Alpha Ltd', shortName: 'Alpha', version: 1 } })
    expect(audit.auditLog.mock.calls).toEqual([[{
      actorId: ADMIN,
      actorType: 'user',
      action: 'create',
      resourceType: 'org-profile',
      resourceId: 'org-alpha',
      meta: { adminUserId: ADMIN, orgId: 'org-alpha', fields: ['name', 'shortName'], version: 1 },
    }]])
    expect(JSON.stringify(audit.auditLog.mock.calls)).not.toMatch(/Org Alpha Ltd|"Alpha"/)
  })

  it('updates only what changed; the audit names the changed fields, never their values', async () => {
    const res = await call('put', '/api/admin/org-profile', {
      token: 'tok-admin-alpha',
      body: { name: 'Org Alpha Ltd', shortName: null, expectedVersion: 2 },
    })
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ orgId: 'org-alpha', name: 'Org Alpha Ltd', shortName: null, version: 3 })
    expect(audit.auditLog.mock.calls).toEqual([[{
      actorId: ADMIN,
      actorType: 'user',
      action: 'update',
      resourceType: 'org-profile',
      resourceId: 'org-alpha',
      meta: { adminUserId: ADMIN, orgId: 'org-alpha', fields: ['shortName'], version: 3 },
    }]])
    expect(JSON.stringify(audit.auditLog.mock.calls)).not.toContain('Org Alpha')
  })

  it('an unchanged profile is answered with its version, without a write or an audit record', async () => {
    const res = await call('put', '/api/admin/org-profile', {
      token: 'tok-admin-alpha',
      body: { name: 'Org Alpha Ltd', shortName: 'Alpha', expectedVersion: 2 },
    })
    expect(res.status).toBe(200)
    expect(res.body.data.version).toBe(2)
    expect(txClients[0].statements.some((s) => /^(UPDATE|INSERT)/.test(s.sql))).toBe(false)
    expect(audit.auditLog).not.toHaveBeenCalled()
  })

  it('stores the normalized text: trimmed and NFC', async () => {
    await call('put', '/api/admin/org-profile', {
      token: 'tok-admin-alpha',
      body: { name: '  École Alpha ', shortName: ' Å ', expectedVersion: 2 },
    })
    expect(state.profiles.get('org-alpha')).toEqual({ name: 'École Alpha', short_name: 'Å', version: 3 })
  })

  it('a failure is the fixed 503: no internal text in the body, class and SQLSTATE only in the log', async () => {
    state.failTransaction = Object.assign(new Error(`duplicate key leaked ${SECRET}`), { code: '23505', name: 'DatabaseError' })
    const res = await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: VALID_BODY })
    expect(res.status).toBe(503)
    expect(res.body).toEqual(FIXED_503)
    expect(JSON.stringify(res.body)).not.toContain(SECRET)
    expect(loggedErrors).toEqual(['org profile administrator write failed: DatabaseError 23505'])
    expect(audit.auditLog).not.toHaveBeenCalled()
  })
})

describe('W2 PUT /api/admin/org-profile: the body', () => {
  async function refusal(body: unknown) {
    const res = await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body })
    return { status: res.status, code: res.body?.error?.code, details: res.body?.error?.details }
  }

  it('the three keys are required; shortName may be null but not absent', async () => {
    expect(await refusal({ shortName: null, expectedVersion: 2 })).toEqual({ status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'name', reason: 'required' } })
    expect(await refusal({ name: 'Org Alpha', expectedVersion: 2 })).toEqual({ status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'shortName', reason: 'required' } })
    expect(await refusal({ name: 'Org Alpha', shortName: null })).toEqual({ status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'expectedVersion', reason: 'required' } })
    expect(await refusal([VALID_BODY])).toEqual({ status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'body', reason: 'not_object' } })
    expect(downstream()).toEqual(NONE)
  })

  it('each rejected character class in each field is a 400 naming the field and the class', async () => {
    const cases: Array<[string, string]> = [
      ['Org\nAlpha', 'newline'], ['Org Alpha', 'newline'], ['Org\u0000Alpha', 'control_character'],
      ['Org\u0009Alpha', 'control_character'], ['Org‮Alpha', 'bidi_control'], ['Org⁦Alpha', 'bidi_control'],
      ['Org​Alpha', 'zero_width'], ['Org﻿Alpha', 'zero_width'], ['Org\u{E0041}Alpha', 'zero_width'],
      ['', 'empty'], ['   ', 'empty'], ['\ud800', 'invalid_unicode'],
    ]
    for (const [text, reason] of cases) {
      expect(await refusal({ ...VALID_BODY, name: text }), `name ${reason}`).toEqual({ status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'name', reason } })
      expect(await refusal({ ...VALID_BODY, shortName: text }), `shortName ${reason}`).toEqual({ status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'shortName', reason } })
    }
    expect(await refusal({ ...VALID_BODY, name: 'a'.repeat(61) })).toEqual({ status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'name', reason: 'too_long' } })
    expect(await refusal({ ...VALID_BODY, shortName: 'b'.repeat(13) })).toEqual({ status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'shortName', reason: 'too_long' } })
    expect(await refusal({ ...VALID_BODY, name: 7 })).toEqual({ status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'name', reason: 'not_string' } })
    expect(downstream()).toEqual(NONE)
  })

  it('the boundaries are accepted: a 60-character name and a 12-character short name', async () => {
    const res = await call('put', '/api/admin/org-profile', {
      token: 'tok-admin-alpha',
      body: { name: 'a'.repeat(60), shortName: '\u{20000}'.repeat(12), expectedVersion: 2 },
    })
    expect(res.status).toBe(200)
  })

  it('expectedVersion is an integer from 0 to the integer column maximum', async () => {
    for (const expectedVersion of [-1, 1.5, '2', null, true, 2147483648, Number.MAX_SAFE_INTEGER]) {
      expect(await refusal({ ...VALID_BODY, expectedVersion }), String(expectedVersion)).toEqual({
        status: 400, code: 'ORG_PROFILE_INVALID', details: { field: 'expectedVersion', reason: 'not_version' },
      })
    }
    expect(downstream()).toEqual(NONE)
    expect((await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: { ...VALID_BODY, expectedVersion: 2147483647 } })).status).toBe(409)
  })

  it('a refusal never echoes the submitted text', async () => {
    const res = await call('put', '/api/admin/org-profile', { token: 'tok-admin-alpha', body: { ...VALID_BODY, name: `${SECRET}\n` + 'x'.repeat(70) } })
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).not.toContain(SECRET)
  })
})

// ---------------------------------------------------------------------------
// Behind the global session gate. In src/index.ts every /api request passes `jwtAuthMiddleware` before it
// reaches this router, whose own `authenticate` then runs it a second time on the same request.
// ---------------------------------------------------------------------------

describe('behind the global session gate (authentication runs twice, as in src/index.ts)', () => {
  beforeEach(() => {
    const app = express()
    app.use(express.json())
    app.use(jwtAuthMiddleware)
    app.use(orgProfileRouter())
    pinned.setApp(app)
  })

  it('organization headers with no session organization stay 409 for W1 and W2 and are not current in R1', async () => {
    const headers = { 'x-tenant-id': 'org-alpha', 'x-org-id': 'org-alpha', 'x-workspace-id': 'org-alpha' }
    const read = await call('get', '/api/admin/org-profile', { token: 'tok-admin-none', headers })
    expect(read.status).toBe(409)
    expect(read.body.error.code).toBe('SESSION_ORG_REQUIRED')
    const write = await call('put', '/api/admin/org-profile', { token: 'tok-admin-none', headers, body: VALID_BODY })
    expect(write.status).toBe(409)
    expect(write.body.error.code).toBe('SESSION_ORG_REQUIRED')
    const mine = await call('get', '/api/org-profiles/mine', { token: 'tok-admin-none', headers })
    expect(mine.status).toBe(200)
    expect(mine.body.data.currentOrgId).toBeNull()
    expect(pg.transaction).not.toHaveBeenCalled()
    // Two passes per request: the gate and the route's own authentication.
    expect(authService.verifyToken).toHaveBeenCalledTimes(6)
  })

  it('the session organization is still the one written, whatever a header names', async () => {
    const res = await call('put', '/api/admin/org-profile', {
      token: 'tok-admin-alpha',
      headers: { 'x-tenant-id': 'org-beta', 'x-org-id': 'org-beta', 'x-workspace-id': 'org-beta' },
      body: VALID_BODY,
    })
    expect(res.status).toBe(200)
    expect(res.body.data.orgId).toBe('org-alpha')
    expect(orgIdsWritten()).toEqual(['org-alpha', 'org-alpha'])
  })
})
