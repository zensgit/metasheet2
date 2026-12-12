/**
 * MO-A1a read-only directory-source routes: who may call them, and what the success responses may contain.
 * - no session: 401 and no database read;
 * - an organization-level administrator (not a platform administrator): 403 and no database read;
 * - a platform administrator: 200, and the readiness report carries counts only (exact key sets asserted).
 * The readiness shaping runs for real over a fake read-only transaction.
 */
import type { Request, Response } from 'express'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pgMocks = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ pool: null, query: pgMocks.query, transaction: pgMocks.transaction, getPoolStats: vi.fn() }))
vi.mock('../../src/audit/audit', () => ({ auditLog: vi.fn() }))
const rbacMocks = vi.hoisted(() => ({ isAdmin: vi.fn() }))
vi.mock('../../src/rbac/service', async (importOriginal) => ({ ...(await importOriginal<object>()), isAdmin: rbacMocks.isAdmin }))

import { adminDirectoryRouter } from '../../src/routes/admin-directory'

type Stub = { statusCode: number; body: unknown; status(code: number): Stub; json(body: unknown): Stub; setHeader(): Stub }
type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: Request, res: Response, next: (e?: unknown) => void) => unknown }> } }

async function call(path: '/sources' | '/sources/readiness', user: Record<string, unknown> | undefined): Promise<Stub> {
  const layer = (adminDirectoryRouter() as unknown as { stack: Layer[] }).stack.find(l => l.route?.path === path && l.route.methods.get)
  if (!layer?.route) throw new Error(`GET ${path} is not registered`)
  const res: Stub = {
    statusCode: 200, body: undefined,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
    setHeader() { return this },
  }
  const req = { method: 'GET', url: path, headers: {}, params: {}, query: {}, body: {}, user } as unknown as Request
  let failure: unknown
  await layer.route.stack[layer.route.stack.length - 1].handle(req, res as unknown as Response, e => { failure = e })
  if (failure) throw failure
  return res
}

// One read-only snapshot answering every statement the routes issue, as a migrated database would.
function fakeSnapshot() {
  const statements: string[] = []
  const query = vi.fn(async (sql: string) => {
    statements.push(sql)
    if (/SET TRANSACTION/.test(sql)) return { rows: [] }
    if (/FROM org_isolation_rules/.test(sql)) {
      return { rows: [{ rule: 'directory_sources', mode: 'shadow', revision: '3', changed_by: 'admin:someone', changed_at: new Date('2026-12-11T00:00:00Z') }] }
    }
    if (/AS tenant_conflict/.test(sql)) return { rows: [{ tenant_conflict: '1', empty_key: '0', sync_split: '2', owner_split: '0' }] }
    if (/AS several_enterprises/.test(sql)) {
      return { rows: [{ several_enterprises: '1', unfinished_transfers: '0', never_synced: '4', total: '6', bound: '5', unbound: '1' }] }
    }
    if (/FROM org_directory_source_shadow_log/.test(sql)) return { rows: [{ rule: 'ods_tenant_one_org', count: '2', last_noted_at: new Date() }] }
    if (/FROM org_directory_sources s/.test(sql)) {
      return { rows: [{ id: 'src-1', org_id: 'org-a', provider: 'dingtalk', tenant_key: 'corp-a', state: 'bound', slot: 0, tenant_claim: 0, first_synced_at: null, revision: '1', updated_at: new Date(), integration_count: '1' }] }
    }
    throw new Error(`unexpected statement: ${sql}`)
  })
  pgMocks.transaction.mockImplementation(async (handler: (client: { query: typeof query }) => unknown) => handler({ query }))
  return { query, statements }
}

const PLATFORM_ADMIN = { id: 'platform-admin', role: 'admin' }
// An organization's own administrator: a tenant-scoped role, no legacy admin claim, not an RBAC platform admin.
const ORG_ADMIN = { id: 'org-admin', role: 'user', roles: ['org_admin'], tenantId: 'org-a', permissions: ['directory:admin'] }

describe('MO-A1a GET /sources and GET /sources/readiness', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rbacMocks.isAdmin.mockImplementation(async (userId: string) => userId === 'rbac-platform-admin')
  })

  for (const path of ['/sources', '/sources/readiness'] as const) {
    it(`${path}: refuses a request without a session with 401 and reads nothing`, async () => {
      const res = await call(path, undefined)
      expect(res.statusCode).toBe(401)
      expect(res.body).toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
      expect(pgMocks.transaction).not.toHaveBeenCalled()
      expect(pgMocks.query).not.toHaveBeenCalled()
    })

    it(`${path}: refuses an organization-level administrator with 403 and reads nothing`, async () => {
      const res = await call(path, ORG_ADMIN)
      expect(res.statusCode).toBe(403)
      expect(res.body).toMatchObject({ error: { code: 'FORBIDDEN' } })
      expect(rbacMocks.isAdmin).toHaveBeenCalledWith('org-admin')
      expect(pgMocks.transaction).not.toHaveBeenCalled()
      expect(pgMocks.query).not.toHaveBeenCalled()
    })
  }

  it('/sources/readiness: a platform administrator gets counts only — no actor, no timestamps', async () => {
    const { statements } = fakeSnapshot()
    const res = await call('/sources/readiness', PLATFORM_ADMIN)
    expect(res.statusCode).toBe(200)
    expect(statements[0]).toMatch(/SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY/)
    const data = (res.body as { ok: boolean; data: Record<string, unknown> }).data
    expect(Object.keys(data).sort()).toEqual(['blockers', 'mode', 'neverSyncedSources', 'organizationsWithSeveralEnterprises',
      'ready', 'shadowLog', 'sources', 'unfinishedEnterpriseTransfers'])
    expect(Object.keys(data.blockers as object).sort()).toEqual(['accountsSplitAcrossConnections', 'emptyEnterpriseKey',
      'enterpriseInSeveralOrganizations', 'severalSyncConnections'])
    expect(Object.keys(data.sources as object).sort()).toEqual(['bound', 'total', 'unbound'])
    expect(data.shadowLog).toEqual([{ rule: 'ods_tenant_one_org', count: 2 }])
    for (const row of data.shadowLog as object[]) expect(Object.keys(row).sort()).toEqual(['count', 'rule'])
    expect(data).toMatchObject({ mode: 'shadow', ready: false, blockers: { enterpriseInSeveralOrganizations: 1, severalSyncConnections: 2 } })
    expect(JSON.stringify(res.body)).not.toMatch(/admin:someone|changedBy|changedAt|lastNotedAt|2026-12-11/)
  })

  it('/sources: a platform administrator gets the source rows and the switch mode, not who changed it', async () => {
    fakeSnapshot()
    const res = await call('/sources', PLATFORM_ADMIN)
    expect(res.statusCode).toBe(200)
    const data = (res.body as { data: Record<string, unknown> }).data
    expect(Object.keys(data).sort()).toEqual(['items', 'mode'])
    expect(data.mode).toBe('shadow')
    expect(JSON.stringify(res.body)).not.toMatch(/admin:someone|changedBy|changedAt/)
  })
})
