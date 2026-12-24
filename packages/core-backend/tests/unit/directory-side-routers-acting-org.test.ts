/**
 * MO-A2b, the directory side routers in strict mode, at unit level (review round 6, mutation testing: resolving the
 * organization as `default` in the local directory, department bindings and routing policy, or removing the
 * organization check of the capabilities read and the notification verification, left every unit test green).
 * - local directory, department bindings, routing policy: strict mode works in the verified session organization (and
 *   compatibility mode in `default`);
 * - integration capabilities (read and write) and notification verification: another organization's integration is
 *   404 and the service is never called; the acting organization's own passes.
 * The real-database version of the same checks is tests/integration/directory-acting-org.db.test.ts.
 */
import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pgMocks = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ pool: null, query: pgMocks.query, transaction: pgMocks.transaction, getPoolStats: vi.fn() }))
vi.mock('../../src/audit/audit', () => ({ auditLog: vi.fn() }))
const rbacMocks = vi.hoisted(() => ({ isAdmin: vi.fn() }))
vi.mock('../../src/rbac/service', async (importOriginal) => ({ ...(await importOriginal<object>()), isAdmin: rbacMocks.isAdmin }))
const localMocks = vi.hoisted(() => ({ createLocalDepartment: vi.fn() }))
vi.mock('../../src/directory/local-directory-org', async (importOriginal) => ({ ...(await importOriginal<object>()), ...localMocks }))

import { createAdminDirectoryCapabilitiesRouter } from '../../src/routes/admin-directory-capabilities'
import { adminDirectoryDepartmentBindingsRouter } from '../../src/routes/admin-directory-department-bindings'
import { adminDirectoryLocalRouter } from '../../src/routes/admin-directory-local'
import { adminDirectoryRoutingPolicyRouter } from '../../src/routes/admin-directory-routing-policy'
import { createAdminNotificationVerificationsRouter } from '../../src/routes/admin-notification-verifications'

type Stub = { statusCode: number; body: unknown; status(code: number): Stub; json(body: unknown): Stub; setHeader(): Stub; headersSent: boolean }
type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: Request, res: Response, next: (e?: unknown) => void) => unknown }> } }

const STRICT = { buildCompleteOverride: true }
const ADMIN = { id: 'platform-admin', role: 'admin', tenantId: 'org-header' }
const OWN = '22222222-2222-4222-8222-222222222222'
const FOREIGN = '33333333-3333-4333-8333-333333333333'

function stub(): Stub {
  return {
    statusCode: 200, body: undefined, headersSent: false,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; this.headersSent = true; return this },
    setHeader() { return this },
  }
}

async function call(router: unknown, method: 'get' | 'post' | 'patch', path: string, req: Record<string, unknown>): Promise<Stub> {
  const layer = (router as { stack: Layer[] }).stack.find(l => l.route?.path === path && l.route.methods[method])
  if (!layer?.route) throw new Error(`${method} ${path} is not registered`)
  const res = stub()
  const full = { method: method.toUpperCase(), url: path, headers: { 'x-tenant-id': 'org-header', 'content-type': 'application/json' },
    params: {}, query: {}, body: {}, user: ADMIN, is: (type: string) => (type === 'application/json' ? type : false), ...req } as unknown as Request
  let failure: unknown
  await layer.route.stack[layer.route.stack.length - 1].handle(full, res as unknown as Response, e => { failure = e })
  if (failure) throw failure
  return res
}

const orgQuery = vi.fn(async (_sql: string, params?: unknown[]) => ({ rows: params?.[0] === OWN ? [{ org_id: 'org-a' }] : params?.[0] === FOREIGN ? [{ org_id: 'org-b' }] : [] }))

describe('MO-A2b directory side routers in strict mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rbacMocks.isAdmin.mockResolvedValue(false)
    pgMocks.query.mockResolvedValue({ rows: [] })
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('department bindings list the acting organization\'s bindings (compatibility: default)', async () => {
    const strict = await call(adminDirectoryDepartmentBindingsRouter(STRICT), 'get', '/', { authenticatedTenantId: 'org-a' })
    expect(strict.statusCode).toBe(200)
    expect((strict.body as { data: { orgId: string } }).data.orgId).toBe('org-a')
    expect(pgMocks.query.mock.calls[0][1]).toEqual(['org-a'])
    pgMocks.query.mockClear()
    const compat = await call(adminDirectoryDepartmentBindingsRouter(), 'get', '/', { authenticatedTenantId: 'org-a' })
    expect((compat.body as { data: { orgId: string } }).data.orgId).toBe('default')
    expect(pgMocks.query.mock.calls[0][1]).toEqual(['default'])
  })

  it('the routing policy reads the acting organization\'s policies (compatibility: default)', async () => {
    const strict = await call(adminDirectoryRoutingPolicyRouter(STRICT), 'get', '/', { authenticatedTenantId: 'org-a' })
    expect(strict.statusCode).toBe(200)
    expect(pgMocks.query.mock.calls[0][1]).toEqual(['org-a'])
    pgMocks.query.mockClear()
    await call(adminDirectoryRoutingPolicyRouter(), 'get', '/', { authenticatedTenantId: 'org-a' })
    expect(pgMocks.query.mock.calls[0][1]).toEqual(['default'])
  })

  it('the local directory creates under the acting organization (compatibility: default)', async () => {
    localMocks.createLocalDepartment.mockResolvedValue({ id: 'd1', integrationId: 'i1', parentDepartmentId: null })
    await call(adminDirectoryLocalRouter(STRICT), 'post', '/departments', { authenticatedTenantId: 'org-a', body: { name: 'Dept' } })
    expect(localMocks.createLocalDepartment).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-a', name: 'Dept' }))
    await call(adminDirectoryLocalRouter(), 'post', '/departments', { authenticatedTenantId: 'org-a', body: { name: 'Dept' } })
    expect(localMocks.createLocalDepartment).toHaveBeenLastCalledWith(expect.objectContaining({ orgId: 'default' }))
  })

  it('all three refuse a strict session without an organization', async () => {
    for (const [router, method, path, body] of [
      [adminDirectoryDepartmentBindingsRouter(STRICT), 'get', '/', {}],
      [adminDirectoryRoutingPolicyRouter(STRICT), 'get', '/', {}],
      [adminDirectoryLocalRouter(STRICT), 'post', '/departments', { name: 'Dept' }],
    ] as const) {
      const res = await call(router, method, path, { body })
      expect({ path, status: res.statusCode, code: (res.body as { error?: { code?: string } })?.error?.code }).toEqual({ path, status: 403, code: 'SESSION_ORG_REQUIRED' })
    }
    expect(localMocks.createLocalDepartment).not.toHaveBeenCalled()
  })

  it('integration capabilities: another organization\'s integration is 404 on read and write, and the service is not called', async () => {
    const service = { isEnabled: () => true, read: vi.fn(async () => ({ kind: 'ok', view: { ok: true } })) }
    const writer = { isEnabled: () => true, write: vi.fn(async () => ({ kind: 'ok', view: { ok: true } })) }
    const router = createAdminDirectoryCapabilitiesRouter({ service: service as never, writer: writer as never, multiOrg: STRICT, orgQuery })
    for (const method of ['get', 'patch'] as const) {
      const foreign = await call(router, method, '/:integrationId', { authenticatedTenantId: 'org-a', params: { integrationId: FOREIGN }, body: {} })
      expect({ method, status: foreign.statusCode, code: (foreign.body as { error?: { code?: string } })?.error?.code })
        .toEqual({ method, status: 404, code: 'DIRECTORY_INTEGRATION_NOT_FOUND' })
    }
    expect(service.read).not.toHaveBeenCalled()
    expect(writer.write).not.toHaveBeenCalled()
    const own = await call(router, 'get', '/:integrationId', { authenticatedTenantId: 'org-a', params: { integrationId: OWN } })
    expect(own.statusCode).toBe(200)
    expect(service.read).toHaveBeenCalledWith(OWN)
  })

  it('notification verification: another organization\'s integration is 404 and the service is not called', async () => {
    const service = { verify: vi.fn(async () => ({ passed: true })) }
    const router = createAdminNotificationVerificationsRouter({ service: service as never, isEnabled: () => true, isDeliveryEnabled: () => true, multiOrg: STRICT, orgQuery })
    const foreign = await call(router, 'post', '/notification-verification', { authenticatedTenantId: 'org-a', body: { integrationId: FOREIGN, level: 'token' } })
    expect({ status: foreign.statusCode, code: (foreign.body as { error?: { code?: string } })?.error?.code }).toEqual({ status: 404, code: 'DIRECTORY_INTEGRATION_NOT_FOUND' })
    expect(service.verify).not.toHaveBeenCalled()
    const own = await call(router, 'post', '/notification-verification', { authenticatedTenantId: 'org-a', body: { integrationId: OWN, level: 'token' } })
    expect(own.statusCode).not.toBe(404)
  })
})
