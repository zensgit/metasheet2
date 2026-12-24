/**
 * MO-A2b organization routes (/api/admin/orgs): who may call them, what a request may bring, how the database's
 * refusals and unknown failures are answered, and what is audited.
 * - no session: 401; an organization-level administrator: 403 — neither reads nor writes nor audits anything;
 * - the one-way commands refuse a request without the id typed twice and the exact sentence, before any write;
 * - unknown body keys and any query parameter are refused before any write;
 * - a refusal of the database is answered by its constraint name; anything else is one fixed 500 sentence with no
 *   driver text;
 * - a successful command writes one audit record after its transaction;
 * - closing the registry needs MULTI_ORG_ENABLED exactly 'true': otherwise 409 MULTI_ORG_DISABLED right after the
 *   administrator check, before any input check, read, write or audit (final review of 1d6223dd4, item 3).
 */
import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pgMocks = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ pool: null, query: pgMocks.query, transaction: pgMocks.transaction, getPoolStats: vi.fn() }))
const auditMocks = vi.hoisted(() => ({ auditLog: vi.fn() }))
vi.mock('../../src/audit/audit', () => ({ auditLog: auditMocks.auditLog }))
const rbacMocks = vi.hoisted(() => ({ isAdmin: vi.fn() }))
vi.mock('../../src/rbac/service', async (importOriginal) => ({ ...(await importOriginal<object>()), isAdmin: rbacMocks.isAdmin }))

import { REGISTRY_CLOSE_DISABLED_MESSAGE, adminOrgsRouter } from '../../src/routes/admin-orgs'
import { API_ORGANIZATION_ID, CLOSE_REGISTRY_CONFIRMATION, CREATE_ORGANIZATION_CONFIRMATION } from '../../src/org/org-registry'

type Stub = { statusCode: number; body: unknown; status(code: number): Stub; json(body: unknown): Stub; setHeader(): Stub; headersSent: boolean }
type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: Request, res: Response, next: (e?: unknown) => void) => unknown }> } }

async function call(method: 'get' | 'post', path: string, options: { user?: Record<string, unknown>; body?: unknown; query?: Record<string, unknown>; params?: Record<string, string> } = {}): Promise<Stub> {
  const layer = (adminOrgsRouter() as unknown as { stack: Layer[] }).stack.find(l => l.route?.path === path && l.route.methods[method])
  if (!layer?.route) throw new Error(`${method.toUpperCase()} ${path} is not registered`)
  const res: Stub = {
    statusCode: 200, body: undefined, headersSent: false,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; this.headersSent = true; return this },
    setHeader() { return this },
  }
  const req = { method: method.toUpperCase(), url: path, headers: {}, params: options.params ?? {}, query: options.query ?? {}, body: options.body ?? {}, user: options.user } as unknown as Request
  let failure: unknown
  await layer.route.stack[layer.route.stack.length - 1].handle(req, res as unknown as Response, e => { failure = e })
  if (failure) throw failure
  return res
}

const PLATFORM_ADMIN = { id: 'platform-admin', role: 'admin' }
const ORG_ADMIN = { id: 'org-admin', role: 'user', roles: ['org_admin'], tenantId: 'org-a', permissions: ['directory:admin'] }

/** A transaction whose client answers the registry statements as a migrated database would, or fails with `fail`. */
function fakeTransaction(options: { fail?: unknown; status?: string } = {}) {
  const statements: string[] = []
  const client = {
    query: vi.fn(async (sql: string) => {
      statements.push(sql)
      if (options.fail) throw options.fail
      if (/^INSERT INTO orgs/.test(sql)) return { rows: [{ org_id: 'org-new', origin: 'api', status: 'active', ci_rank: 0, shape_ok: true, created_at: new Date('2026-12-19T00:00:00Z'), closed_at: null }] }
      if (/^INSERT INTO org_profiles/.test(sql)) return { rows: [] }
      if (/FOR UPDATE$/.test(sql.trim()) && /FROM orgs/.test(sql)) return { rows: [{ status: options.status ?? 'active' }] }
      if (/^UPDATE orgs/.test(sql)) return { rows: [{ org_id: 'org-target', origin: 'auto', status: 'suspended', ci_rank: 0, shape_ok: true, created_at: new Date('2026-12-19T00:00:00Z'), closed_at: null }] }
      if (/FROM org_isolation_rules ORDER BY rule FOR UPDATE/.test(sql)) return { rows: [{ rule: 'registry', mode: 'open' }] }
      if (/^UPDATE org_isolation_rules/.test(sql)) return { rows: [{ revision: '2' }] }
      throw new Error(`unexpected statement: ${sql}`)
    }),
  }
  pgMocks.transaction.mockImplementation(async (handler: (c: typeof client) => unknown) => handler(client))
  return { statements, client }
}

const validCreate = { orgId: 'org-new', confirmOrgId: 'org-new', confirmation: CREATE_ORGANIZATION_CONFIRMATION, name: 'New Company' }

describe('MO-A2b /api/admin/orgs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rbacMocks.isAdmin.mockImplementation(async (userId: string) => userId === 'rbac-platform-admin')
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  const routes: Array<['get' | 'post', string, Record<string, string>?]> = [
    ['get', '/'], ['post', '/'], ['post', '/registry/close'],
    ['post', '/:orgId/suspend', { orgId: 'org-target' }], ['post', '/:orgId/resume', { orgId: 'org-target' }], ['post', '/:orgId/close', { orgId: 'org-target' }],
  ]
  for (const [method, path, params] of routes) {
    it(`${method.toUpperCase()} ${path}: 401 without a session and 403 for an organization administrator, with no read, write or audit`, async () => {
      const anonymous = await call(method, path, { params, body: validCreate })
      expect(anonymous.statusCode).toBe(401)
      const orgAdmin = await call(method, path, { user: ORG_ADMIN, params, body: validCreate })
      expect(orgAdmin.statusCode).toBe(403)
      expect(rbacMocks.isAdmin).toHaveBeenCalledWith('org-admin')
      expect(pgMocks.query).not.toHaveBeenCalled()
      expect(pgMocks.transaction).not.toHaveBeenCalled()
      expect(auditMocks.auditLog).not.toHaveBeenCalled()
    })
  }

  it('lists the registry for a platform administrator', async () => {
    pgMocks.query.mockResolvedValue({ rows: [{ org_id: 'default', origin: 'backfill', status: 'active', ci_rank: 0, shape_ok: true, created_at: new Date('2026-12-17T00:00:00Z'), closed_at: null }] })
    const res = await call('get', '/', { user: PLATFORM_ADMIN })
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ ok: true, data: { items: [{ orgId: 'default', origin: 'backfill', status: 'active', caseRank: 0, shapeOk: true, createdAt: '2026-12-17T00:00:00.000Z', closedAt: null }] }, meta: undefined })
    expect(pgMocks.query.mock.calls[0][0]).toMatch(/ORDER BY org_id COLLATE "C"/)
  })

  it('refuses creating without the id typed twice and the exact sentence, before any write', async () => {
    for (const body of [
      { ...validCreate, confirmOrgId: 'org-other' },
      { ...validCreate, confirmation: CREATE_ORGANIZATION_CONFIRMATION.toUpperCase() },
      { ...validCreate, confirmation: undefined },
      { orgId: 'org-new', name: 'New Company' },
    ]) {
      const res = await call('post', '/', { user: PLATFORM_ADMIN, body })
      expect(res.statusCode, JSON.stringify(body)).toBe(400)
      expect(res.body).toMatchObject({ error: { code: 'ORG_CONFIRMATION_REQUIRED' } })
    }
    expect(pgMocks.transaction).not.toHaveBeenCalled()
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('refuses unknown fields, any query parameter and an unacceptable name, before any write', async () => {
    expect((await call('post', '/', { user: PLATFORM_ADMIN, body: { ...validCreate, origin: 'backfill' } })).body).toMatchObject({ error: { code: 'ORG_UNKNOWN_FIELDS' } })
    expect((await call('post', '/', { user: PLATFORM_ADMIN, body: validCreate, query: { orgId: 'x' } })).body).toMatchObject({ error: { code: 'ORG_UNKNOWN_PARAMETERS' } })
    expect((await call('post', '/', { user: PLATFORM_ADMIN, body: { ...validCreate, name: '' } })).body).toMatchObject({ error: { code: 'ORG_NAME_INVALID' } })
    expect((await call('post', '/:orgId/close', { user: PLATFORM_ADMIN, params: { orgId: 'org-target' }, body: { force: true } })).body).toMatchObject({ error: { code: 'ORG_UNKNOWN_FIELDS' } })
    expect((await call('post', '/registry/close', { user: PLATFORM_ADMIN, body: { confirmation: 'yes' } })).body).toMatchObject({ error: { code: 'REGISTRY_CONFIRMATION_REQUIRED' } })
    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  it('refuses a reserved or malformed id without writing', async () => {
    fakeTransaction()
    // round 6 A2B-4: every id must be addressable as one path segment of /api/admin/orgs/:orgId/...
    for (const orgId of ['registry', 'REGISTRY', 'has space', 'x'.repeat(65), '..', '.', '.hidden', 'a/b', 'a\\b', 'a?b', 'a#b', 'a%2Fb', '-lead', '_lead', 'é']) {
      const res = await call('post', '/', { user: PLATFORM_ADMIN, body: { ...validCreate, orgId, confirmOrgId: orgId } })
      expect(res.statusCode, orgId).toBe(400)
      expect(res.body).toMatchObject({ error: { code: 'ORG_ID_INVALID' } })
    }
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('accepts ids made of letters, digits and the unreserved marks, starting with a letter or digit', () => {
    for (const orgId of ['acme', 'Acme-01', 'a.b', 'a_b', 'a~b', '0', 'x'.repeat(64)]) expect(API_ORGANIZATION_ID.test(orgId), orgId).toBe(true)
  })

  it('creates the organization with its profile row in one transaction, audits it, and adds no membership', async () => {
    const { statements } = fakeTransaction()
    const res = await call('post', '/', { user: PLATFORM_ADMIN, body: validCreate })
    expect(res.statusCode).toBe(201)
    expect(res.body).toMatchObject({ ok: true, data: { organization: { orgId: 'org-new', origin: 'api', status: 'active' } } })
    expect(statements.map(sql => sql.split(/\s/).slice(0, 3).join(' '))).toEqual(['INSERT INTO orgs', 'INSERT INTO org_profiles'])
    expect(statements.some(sql => /user_orgs/.test(sql))).toBe(false)
    expect(auditMocks.auditLog).toHaveBeenCalledTimes(1)
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'create', resourceType: 'organization', resourceId: 'org-new', meta: { adminUserId: 'platform-admin', orgId: 'org-new', origin: 'api' } }))
  })

  it('answers the database\'s refusals by constraint name, and audits nothing', async () => {
    const cases: Array<[string, 'get' | 'post', string, Record<string, unknown>, number, string, Record<string, string>?]> = [
      ['orgs_api_needs_isolation', 'post', '/', validCreate, 409, 'ORG_CREATE_NEEDS_ISOLATION'],
      ['orgs_pkey', 'post', '/', validCreate, 409, 'ORG_EXISTS'],
      ['orgs_id_ci', 'post', '/', validCreate, 409, 'ORG_EXISTS_OTHER_CASE'],
      ['orgs_api_shape', 'post', '/', validCreate, 400, 'ORG_ID_INVALID'],
      ['orgs_close_sources_bound', 'post', '/:orgId/close', {}, 409, 'ORG_SOURCES_BOUND', { orgId: 'org-target' }],
      ['orgs_default_open', 'post', '/:orgId/suspend', {}, 409, 'ORG_DEFAULT_OPEN', { orgId: 'default' }],
      ['oir_registry_malformed', 'post', '/registry/close', { confirmation: CLOSE_REGISTRY_CONFIRMATION }, 409, 'REGISTRY_MALFORMED_IDS'],
      ['oir_registry_case_conflict', 'post', '/registry/close', { confirmation: CLOSE_REGISTRY_CONFIRMATION }, 409, 'REGISTRY_CASE_CONFLICTS'],
    ]
    for (const [constraint, method, path, body, status, code, params] of cases) {
      fakeTransaction({ fail: Object.assign(new Error('violates check constraint "x" — stored value MARKER_v9'), { code: '23514', constraint }) })
      const res = await call(method, path, { user: PLATFORM_ADMIN, body, params })
      expect(res.statusCode, constraint).toBe(status)
      expect(res.body, constraint).toMatchObject({ ok: false, error: { code } })
      expect(JSON.stringify(res.body)).not.toContain('MARKER_v9')
    }
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('answers a transition from the wrong state, and an unknown organization, with stable codes', async () => {
    fakeTransaction({ status: 'suspended' })
    expect((await call('post', '/:orgId/suspend', { user: PLATFORM_ADMIN, params: { orgId: 'org-target' } })).body).toMatchObject({ error: { code: 'ORG_NOT_ACTIVE' } })
    fakeTransaction({ status: 'active' })
    expect((await call('post', '/:orgId/resume', { user: PLATFORM_ADMIN, params: { orgId: 'org-target' } })).body).toMatchObject({ error: { code: 'ORG_NOT_SUSPENDED' } })
    fakeTransaction({ status: 'closed' })
    expect((await call('post', '/:orgId/close', { user: PLATFORM_ADMIN, params: { orgId: 'org-target' } })).body).toMatchObject({ error: { code: 'ORG_CLOSED' } })
    const client = { query: vi.fn(async () => ({ rows: [] })) }
    pgMocks.transaction.mockImplementation(async (handler: (c: typeof client) => unknown) => handler(client))
    const missing = await call('post', '/:orgId/suspend', { user: PLATFORM_ADMIN, params: { orgId: 'nowhere' } })
    expect(missing.statusCode).toBe(404)
    expect(missing.body).toMatchObject({ error: { code: 'ORG_NOT_FOUND' } })
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('answers any other failure with one fixed 500 sentence and no driver text', async () => {
    fakeTransaction({ fail: Object.assign(new Error('connect ECONNREFUSED MARKER_x7q_9'), { code: 'ECONNREFUSED' }) })
    const res = await call('post', '/:orgId/suspend', { user: PLATFORM_ADMIN, params: { orgId: 'org-target' } })
    expect(res.statusCode).toBe(500)
    expect(res.body).toEqual({ ok: false, error: { code: 'ORG_REGISTRY_FAILED', message: 'The organization command failed', details: undefined } })
    pgMocks.query.mockRejectedValue(new Error('MARKER_x7q_9'))
    const list = await call('get', '/', { user: PLATFORM_ADMIN })
    expect(list.statusCode).toBe(500)
    expect(JSON.stringify(list.body)).not.toContain('MARKER_x7q_9')
  })

  it('refuses closing the registry unless MULTI_ORG_ENABLED is exactly \'true\', before any input check, read, write or audit', async () => {
    const { statements } = fakeTransaction()
    for (const value of [undefined, '', 'false', 'TRUE', 'True', ' true', 'true ', '1', 'yes']) {
      vi.stubEnv('MULTI_ORG_ENABLED', value ?? '')
      if (value === undefined) delete process.env.MULTI_ORG_ENABLED
      for (const body of [{ confirmation: CLOSE_REGISTRY_CONFIRMATION }, { confirmation: 'yes' }, { confirmation: CLOSE_REGISTRY_CONFIRMATION, force: true }]) {
        const res = await call('post', '/registry/close', { user: PLATFORM_ADMIN, body })
        expect({ value, status: res.statusCode, body: res.body }).toEqual({
          value, status: 409, body: { ok: false, error: { code: 'MULTI_ORG_DISABLED', message: REGISTRY_CLOSE_DISABLED_MESSAGE } },
        })
      }
    }
    expect(statements).toEqual([])
    expect(pgMocks.query).not.toHaveBeenCalled()
    expect(pgMocks.transaction).not.toHaveBeenCalled()
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
    // The administrator check still comes first: no session is 401, an organization administrator 403.
    expect((await call('post', '/registry/close', { body: { confirmation: CLOSE_REGISTRY_CONFIRMATION } })).statusCode).toBe(401)
    expect((await call('post', '/registry/close', { user: ORG_ADMIN, body: { confirmation: CLOSE_REGISTRY_CONFIRMATION } })).statusCode).toBe(403)
    // The other organization commands do not read the switch (the database decides them).
    const created = await call('post', '/', { user: PLATFORM_ADMIN, body: validCreate })
    expect(created.statusCode).toBe(201)
    // Exactly 'true': the command runs.
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    const closed = await call('post', '/registry/close', { user: PLATFORM_ADMIN, body: { confirmation: CLOSE_REGISTRY_CONFIRMATION } })
    expect(closed.body).toMatchObject({ ok: true, data: { registry: { mode: 'closed' } } })
  })

  it('suspends and closes the registry, auditing each change once', async () => {
    fakeTransaction({ status: 'active' })
    const suspended = await call('post', '/:orgId/suspend', { user: PLATFORM_ADMIN, params: { orgId: 'org-target' } })
    expect(suspended.body).toMatchObject({ ok: true, data: { organization: { orgId: 'org-target', status: 'suspended' } } })
    expect(auditMocks.auditLog).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'suspend', resourceType: 'organization', resourceId: 'org-target', meta: { adminUserId: 'platform-admin', orgId: 'org-target', from: 'active', to: 'suspended' } }))
    const { statements } = fakeTransaction()
    const closed = await call('post', '/registry/close', { user: PLATFORM_ADMIN, body: { confirmation: CLOSE_REGISTRY_CONFIRMATION } })
    expect(closed.body).toMatchObject({ ok: true, data: { registry: { mode: 'closed', revision: 2 } } })
    expect(statements[0]).toMatch(/FROM org_isolation_rules ORDER BY rule FOR UPDATE/)
    expect(auditMocks.auditLog).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'close', resourceType: 'organization-registry' }))
    expect(auditMocks.auditLog).toHaveBeenCalledTimes(2)
  })
})
