/**
 * MO-A2b: the directory administration surfaces work in the acting organization in strict mode, and exactly as before in
 * compatibility mode (src/org/directory-acting-org.ts).
 * - compatibility: `default`, nothing the client sent is read, no extra statement runs, the services are called as
 *   before; with the switch off the request is not looked at at all;
 * - strict (a router factory's options, or a strict server's record on the request): the verified session organization
 *   only — never a header
 *   or `req.user.tenantId`; a session without one is 403 SESSION_ORG_REQUIRED; an integration (or a transfer) of another
 *   organization named by id is 404, like a missing one, and the service is never called — on every enterprise
 *   transfer route, each checked on its own (final review of 1d6223dd4, item 1: removing the check from scan, apply,
 *   cancel, source-sync-freeze or from the source side of create left every test green);
 * - strict create: the body may name only the session's organization, compared exactly (else 409 DIRECTORY_ORG_MISMATCH,
 *   nothing created); the body never overrides the session.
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
const transferMocks = vi.hoisted(() => {
  const transfer = { id: 't', provider: 'dingtalk', status: 'draft', freezeSourceSync: false }
  return {
    createOrgTransfer: vi.fn(async () => ({ ...transfer, sourceIntegrationId: 's', targetIntegrationId: 't' })),
    getOrgTransfer: vi.fn(async () => ({ id: 't' })),
    scanOrgTransfer: vi.fn(async () => ({ transfer, decisionCounts: { total: 0, pending: 0 } })),
    dryRunOrgTransfer: vi.fn(async () => ({ transfer, stats: { bindings: 0, pending: 0 } })),
    applyOrgTransfer: vi.fn(async () => transfer),
    cancelOrgTransfer: vi.fn(async () => transfer),
    setOrgTransferSourceSyncFreeze: vi.fn(async () => transfer),
  }
})
vi.mock('../../src/directory/org-transfer-service', async (importOriginal) => ({ ...(await importOriginal<object>()), ...transferMocks }))

import { adminDirectoryRouter } from '../../src/routes/admin-directory'
import { adminDirectoryOrgTransfersRouter } from '../../src/routes/admin-directory-org-transfers'
import { directoryActingOrgOf, integrationInActingOrg } from '../../src/org/directory-acting-org'
import { markRequestStrict } from '../../src/org/multi-org-mode'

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

async function call(router: unknown, method: 'get' | 'post' | 'patch', path: string, req: Partial<Request> & { authenticatedTenantId?: string }): Promise<Stub> {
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

  it('is default in compatibility mode without reading what the client sent, and the verified session organization in strict mode', () => {
    const untouchable = new Proxy({}, { get: () => { throw new Error('the request was read') } }) as Request
    // MO-S1: the routers are mounted without options, so a strict server's mode can only reach them as the record its
    // fence puts on the request. With the switch on that one record may be read; everything else still may not be.
    const serverModeOnly = new Proxy({}, {
      get: (_target, key) => {
        if (typeof key === 'symbol' && key.description === 'multiOrgStrict') return undefined
        throw new Error('the request was read')
      },
    }) as Request
    expect(directoryActingOrgOf(serverModeOnly)).toEqual({ ok: true, orgId: 'default', strict: false })
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    expect(directoryActingOrgOf(untouchable, STRICT)).toEqual({ ok: true, orgId: 'default', strict: false })
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    const req = (authenticatedTenantId?: string) => ({ authenticatedTenantId, headers: { 'x-tenant-id': 'org-header' }, user: { tenantId: 'org-header' } }) as unknown as Request
    expect(directoryActingOrgOf(req(' org-a '), STRICT)).toEqual({ ok: true, orgId: 'org-a', strict: true })
    expect(directoryActingOrgOf(req(undefined), STRICT)).toEqual({ ok: false })
    expect(directoryActingOrgOf(req('  '), STRICT)).toEqual({ ok: false })
    // A strict server's requests, on a router that was given no options.
    const marked = (strict: boolean, authenticatedTenantId?: string) => {
      const request = req(authenticatedTenantId)
      markRequestStrict(request, strict)
      return request
    }
    expect(directoryActingOrgOf(marked(true, 'org-a'))).toEqual({ ok: true, orgId: 'org-a', strict: true })
    expect(directoryActingOrgOf(marked(true))).toEqual({ ok: false })
    expect(directoryActingOrgOf(marked(false, 'org-a'))).toEqual({ ok: true, orgId: 'default', strict: false })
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

  // Final review of 1d6223dd4, item 1: each transfer route's own check, one test each, so removing any one turns it red.
  const LIFECYCLE: Array<{ name: string; method: 'post' | 'patch'; path: string; body?: Record<string, unknown>; query?: Record<string, unknown>; service: keyof typeof transferMocks }> = [
    { name: 'scan', method: 'post', path: '/:transferId/scan', service: 'scanOrgTransfer' },
    { name: 'apply', method: 'post', path: '/:transferId/apply', service: 'applyOrgTransfer' },
    { name: 'apply (dry run)', method: 'post', path: '/:transferId/apply', query: { dryRun: 'true' }, service: 'dryRunOrgTransfer' },
    { name: 'cancel', method: 'post', path: '/:transferId/cancel', service: 'cancelOrgTransfer' },
    { name: 'source-sync-freeze', method: 'patch', path: '/:transferId/source-sync-freeze', body: { freezeSourceSync: true }, service: 'setOrgTransferSourceSyncFreeze' },
  ]
  for (const route of LIFECYCLE) {
    it(`strict mode: ${route.name} of another organization's transfer is 404 and never reaches the service; its own transfer does`, async () => {
      orgRows()
      const router = adminDirectoryOrgTransfersRouter(STRICT)
      const foreign = await call(router, route.method, route.path, { authenticatedTenantId: 'org-a', params: { transferId: FOREIGN }, body: route.body ?? {}, query: route.query ?? {} })
      expect({ status: foreign.statusCode, body: foreign.body }).toMatchObject({ status: 404, body: { error: { code: 'ORG_TRANSFER_NOT_FOUND' } } })
      for (const service of LIFECYCLE.map(r => r.service)) expect(transferMocks[service], service).not.toHaveBeenCalled()
      const sessionless = await call(router, route.method, route.path, { params: { transferId: OWN }, body: route.body ?? {}, query: route.query ?? {} })
      expect({ status: sessionless.statusCode, body: sessionless.body }).toMatchObject({ status: 403, body: { error: { code: 'SESSION_ORG_REQUIRED' } } })
      expect(transferMocks[route.service]).not.toHaveBeenCalled()
      const own = await call(router, route.method, route.path, { authenticatedTenantId: 'org-a', params: { transferId: OWN }, body: route.body ?? {}, query: route.query ?? {} })
      expect(own.statusCode, JSON.stringify(own.body)).toBe(200)
      expect(transferMocks[route.service]).toHaveBeenCalledTimes(1)
      expect((transferMocks[route.service].mock.calls[0] as unknown[])[0]).toBe(OWN)
      // Compatibility mode reads nothing more and calls the service as before.
      pgMocks.query.mockClear()
      transferMocks[route.service].mockClear()
      await call(adminDirectoryOrgTransfersRouter(), route.method, route.path, { authenticatedTenantId: 'org-a', params: { transferId: FOREIGN }, body: route.body ?? {}, query: route.query ?? {} })
      expect(pgMocks.query).not.toHaveBeenCalled()
      expect(transferMocks[route.service]).toHaveBeenCalledTimes(1)
    })
  }

  it('strict mode: creating a transfer whose source integration is another organization\'s is 404 (the target alone is not enough)', async () => {
    orgRows()
    const router = adminDirectoryOrgTransfersRouter(STRICT)
    const create = await call(router, 'post', '/', { authenticatedTenantId: 'org-a', body: { provider: 'dingtalk', sourceIntegrationId: FOREIGN, targetIntegrationId: OWN } })
    expect({ status: create.statusCode, body: create.body }).toMatchObject({ status: 404, body: { error: { code: 'DIRECTORY_INTEGRATION_NOT_FOUND' } } })
    expect(transferMocks.createOrgTransfer).not.toHaveBeenCalled()
    // Both of the acting organization: created.
    const own = await call(router, 'post', '/', { authenticatedTenantId: 'org-a', body: { provider: 'dingtalk', sourceIntegrationId: OWN, targetIntegrationId: OWN } })
    expect(own.statusCode, JSON.stringify(own.body)).toBe(200)
    expect(transferMocks.createOrgTransfer).toHaveBeenCalledWith(expect.objectContaining({ sourceIntegrationId: OWN, targetIntegrationId: OWN }))
  })

  it('strict mode: the create takes the session organization; a body naming another organization, exactly or not, is refused before any write', async () => {
    orgRows()
    const router = adminDirectoryRouter(STRICT)
    const body = { name: 'x', corpId: 'c', appKey: 'k', appSecret: 's' }
    for (const orgId of ['org-b', 'default', ' org-a', 'org-a ', 'ORG-A', 'org-a\u00a0']) {
      const res = await call(router, 'post', '/integrations', { authenticatedTenantId: 'org-a', body: { ...body, orgId } })
      expect({ orgId, status: res.statusCode, body: res.body }).toMatchObject({ orgId, status: 409, body: { error: { code: 'DIRECTORY_ORG_MISMATCH' } } })
    }
    for (const orgId of ['', 7, {}]) {
      const res = await call(router, 'post', '/integrations', { authenticatedTenantId: 'org-a', body: { ...body, orgId } })
      expect({ status: res.statusCode, body: res.body }).toMatchObject({ status: 400, body: { error: { code: 'DIRECTORY_ORG_ID_INVALID' } } })
    }
    expect(syncMocks.createDirectoryIntegration).not.toHaveBeenCalled()
    expect(pgMocks.query).not.toHaveBeenCalled()
    // The switch variable for naming an organization does not open strict mode to the body either.
    vi.stubEnv('MULTI_ORG_DIRECTORY_SOURCES_ENABLED', 'true')
    const named = await call(router, 'post', '/integrations', { authenticatedTenantId: 'org-a', body: { ...body, orgId: 'org-b' } })
    expect(named.statusCode).toBe(409)
    expect(syncMocks.createDirectoryIntegration).not.toHaveBeenCalled()
    // Naming the session's own organization exactly, or nothing: created there.
    for (const extra of [{ orgId: 'org-a' }, {}, { orgId: null }]) {
      syncMocks.createDirectoryIntegration.mockClear()
      const res = await call(router, 'post', '/integrations', { authenticatedTenantId: 'org-a', body: { ...body, ...extra } })
      expect(res.statusCode, JSON.stringify(res.body)).toBe(200)
      expect(syncMocks.createDirectoryIntegration).toHaveBeenCalledWith(expect.anything(), { actorId: 'platform-admin', orgId: 'org-a' })
    }
  })
})
