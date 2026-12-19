/**
 * MO-A2b: the directory administration surfaces work in the acting organization in strict mode, and exactly as before in
 * compatibility mode (src/org/directory-acting-org.ts).
 * - compatibility: `default`, the request is not read, no extra statement runs, the services are called as before;
 * - strict (reached only through a router factory's options): the verified session organization only — never a header
 *   or `req.user.tenantId`; a session without one is 403 SESSION_ORG_REQUIRED; an integration (or a transfer) of another
 *   organization named by id is 404, like a missing one, and the service is never called.
 */
import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pgMocks = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ pool: null, query: pgMocks.query, transaction: pgMocks.transaction, getPoolStats: vi.fn() }))
vi.mock('../../src/audit/audit', () => ({ auditLog: vi.fn() }))
const rbacMocks = vi.hoisted(() => ({ isAdmin: vi.fn() }))
vi.mock('../../src/rbac/service', async (importOriginal) => ({ ...(await importOriginal<object>()), isAdmin: rbacMocks.isAdmin }))
const syncMocks = vi.hoisted(() => ({
  listDirectoryIntegrations: vi.fn(async () => []),
  createDirectoryIntegration: vi.fn(async () => ({ id: 'new-int' })),
  listDirectorySyncRuns: vi.fn(async () => ({ items: [], total: 0 })),
}))
vi.mock('../../src/directory/directory-sync', async (importOriginal) => ({ ...(await importOriginal<object>()), ...syncMocks }))
vi.mock('../../src/directory/directory-sync-scheduler', async (importOriginal) => ({ ...(await importOriginal<object>()), refreshDirectoryIntegrationSchedule: vi.fn(async () => undefined) }))
const transferMocks = vi.hoisted(() => ({ createOrgTransfer: vi.fn(), getOrgTransfer: vi.fn(async () => ({ id: 't' })) }))
vi.mock('../../src/directory/org-transfer-service', async (importOriginal) => ({ ...(await importOriginal<object>()), ...transferMocks }))

import { adminDirectoryRouter } from '../../src/routes/admin-directory'
import { adminDirectoryOrgTransfersRouter } from '../../src/routes/admin-directory-org-transfers'
import { directoryActingOrgOf, integrationInActingOrg } from '../../src/org/directory-acting-org'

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

async function call(router: unknown, method: 'get' | 'post', path: string, req: Partial<Request> & { authenticatedTenantId?: string }): Promise<Stub> {
  const layer = (router as { stack: Layer[] }).stack.find(l => l.route?.path === path && l.route.methods[method])
  if (!layer?.route) throw new Error(`${method} ${path} is not registered`)
  const res = stub()
  const full = { method: method.toUpperCase(), url: path, headers: { 'x-tenant-id': 'org-header' }, params: {}, query: {}, body: {}, user: ADMIN, ...req } as unknown as Request
  let failure: unknown
  await layer.route.stack[layer.route.stack.length - 1].handle(full, res as unknown as Response, e => { failure = e })
  if (failure) throw failure
  return res
}

/** The integration and transfer rows the strict lookups find. */
function orgRows() {
  pgMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (/FROM directory_integrations WHERE id = \$1/.test(sql)) return { rows: params?.[0] === OWN ? [{ org_id: 'org-a' }] : params?.[0] === FOREIGN ? [{ org_id: 'org-b' }] : [] }
    if (/FROM provider_org_transfers WHERE id = \$1/.test(sql)) return { rows: params?.[0] === OWN ? [{ org_id: 'org-a' }] : [{ org_id: 'org-b' }] }
    return { rows: [] }
  })
}

describe('MO-A2b directory acting organization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rbacMocks.isAdmin.mockResolvedValue(false)
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('is default in compatibility mode without reading the request, and the verified session organization in strict mode', () => {
    const untouchable = new Proxy({}, { get: () => { throw new Error('the request was read') } }) as Request
    expect(directoryActingOrgOf(untouchable)).toEqual({ ok: true, orgId: 'default', strict: false })
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    expect(directoryActingOrgOf(untouchable, STRICT)).toEqual({ ok: true, orgId: 'default', strict: false })
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    const req = (authenticatedTenantId?: string) => ({ authenticatedTenantId, headers: { 'x-tenant-id': 'org-header' }, user: { tenantId: 'org-header' } }) as unknown as Request
    expect(directoryActingOrgOf(req(' org-a '), STRICT)).toEqual({ ok: true, orgId: 'org-a', strict: true })
    expect(directoryActingOrgOf(req(undefined), STRICT)).toEqual({ ok: false })
    expect(directoryActingOrgOf(req('  '), STRICT)).toEqual({ ok: false })
  })

  it('checks an integration\'s organization in strict mode only', async () => {
    orgRows()
    const req = { authenticatedTenantId: 'org-a' } as unknown as Request
    const q = vi.fn(async (sql: string, params?: unknown[]) => pgMocks.query(sql, params))
    expect(await integrationInActingOrg(req, stub() as unknown as Response, FOREIGN, q)).toBe(true)
    expect(q).not.toHaveBeenCalled()
    expect(await integrationInActingOrg(req, stub() as unknown as Response, OWN, q, STRICT)).toBe(true)
    for (const id of [FOREIGN, '44444444-4444-4444-8444-444444444444']) {
      const res = stub()
      expect(await integrationInActingOrg(req, res as unknown as Response, id, q, STRICT)).toBe(false)
      expect(res.statusCode).toBe(404)
      expect(res.body).toMatchObject({ error: { code: 'DIRECTORY_INTEGRATION_NOT_FOUND' } })
    }
    const sessionless = stub()
    q.mockClear()
    expect(await integrationInActingOrg({} as Request, sessionless as unknown as Response, OWN, q, STRICT)).toBe(false)
    expect(sessionless.statusCode).toBe(403)
    expect(sessionless.body).toMatchObject({ error: { code: 'SESSION_ORG_REQUIRED' } })
    expect(q).not.toHaveBeenCalled()
  })

  it('compatibility mode: the list and the create call the services exactly as before, and an id route reads nothing more', async () => {
    orgRows()
    const router = adminDirectoryRouter()
    await call(router, 'get', '/integrations', { authenticatedTenantId: 'org-a' })
    expect(syncMocks.listDirectoryIntegrations).toHaveBeenCalledWith()
    await call(router, 'post', '/integrations', { authenticatedTenantId: 'org-a', body: { name: 'x', corpId: 'c', appKey: 'k', appSecret: 's' } })
    expect(syncMocks.createDirectoryIntegration).toHaveBeenCalledWith(expect.anything(), { actorId: 'platform-admin' })
    await call(router, 'get', '/integrations/:integrationId/runs', { authenticatedTenantId: 'org-a', params: { integrationId: FOREIGN } })
    expect(syncMocks.listDirectorySyncRuns).toHaveBeenCalledWith(FOREIGN, expect.anything())
    expect(pgMocks.query).not.toHaveBeenCalled()
  })

  it('strict mode: the list and the create work in the session organization; another organization\'s integration is 404', async () => {
    orgRows()
    const router = adminDirectoryRouter(STRICT)
    await call(router, 'get', '/integrations', { authenticatedTenantId: 'org-a' })
    expect(syncMocks.listDirectoryIntegrations).toHaveBeenCalledWith('org-a')
    await call(router, 'post', '/integrations', { authenticatedTenantId: 'org-a', body: { name: 'x', corpId: 'c', appKey: 'k', appSecret: 's' } })
    expect(syncMocks.createDirectoryIntegration).toHaveBeenCalledWith(expect.anything(), { actorId: 'platform-admin', orgId: 'org-a' })
    const foreign = await call(router, 'get', '/integrations/:integrationId/runs', { authenticatedTenantId: 'org-a', params: { integrationId: FOREIGN } })
    expect(foreign.statusCode).toBe(404)
    expect(foreign.body).toMatchObject({ error: { code: 'DIRECTORY_INTEGRATION_NOT_FOUND' } })
    expect(syncMocks.listDirectorySyncRuns).not.toHaveBeenCalled()
    await call(router, 'get', '/integrations/:integrationId/runs', { authenticatedTenantId: 'org-a', params: { integrationId: OWN } })
    expect(syncMocks.listDirectorySyncRuns).toHaveBeenCalledWith(OWN, expect.anything())
    const sessionless = await call(router, 'get', '/integrations', {})
    expect(sessionless.statusCode).toBe(403)
    expect(sessionless.body).toMatchObject({ error: { code: 'SESSION_ORG_REQUIRED' } })
  })

  it('strict mode: an enterprise transfer between another organization\'s integrations, or another organization\'s transfer, is 404', async () => {
    orgRows()
    const router = adminDirectoryOrgTransfersRouter(STRICT)
    const create = await call(router, 'post', '/', { authenticatedTenantId: 'org-a', body: { provider: 'dingtalk', sourceIntegrationId: OWN, targetIntegrationId: FOREIGN } })
    expect(create.statusCode).toBe(404)
    expect(transferMocks.createOrgTransfer).not.toHaveBeenCalled()
    const read = await call(router, 'get', '/:transferId', { authenticatedTenantId: 'org-a', params: { transferId: FOREIGN } })
    expect(read.statusCode).toBe(404)
    expect(read.body).toMatchObject({ error: { code: 'ORG_TRANSFER_NOT_FOUND' } })
    expect(transferMocks.getOrgTransfer).not.toHaveBeenCalled()
    await call(router, 'get', '/:transferId', { authenticatedTenantId: 'org-a', params: { transferId: OWN } })
    expect(transferMocks.getOrgTransfer).toHaveBeenCalledWith(OWN)
    // Compatibility mode reads nothing more.
    pgMocks.query.mockClear()
    await call(adminDirectoryOrgTransfersRouter(), 'get', '/:transferId', { authenticatedTenantId: 'org-a', params: { transferId: FOREIGN } })
    expect(pgMocks.query).not.toHaveBeenCalled()
  })
})
