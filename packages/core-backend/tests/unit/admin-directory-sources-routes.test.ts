/**
 * MO-A1a read-only directory-source routes: who may call them, and what the success responses may contain.
 * - no session: 401 and no database read;
 * - an organization-level administrator (not a platform administrator): 403 and no database read;
 * - a platform administrator: 200, and the readiness report carries counts and active plugin names (exact key sets asserted).
 * MO-A2a adds the registry and isolation sections to the readiness report: counts and modes only, no organization id;
 * null on a database the MO-A2a migration has not reached. MO-S1 adds the strict-mode switches section (its content
 * is pinned by strict-mode-readiness.test.ts).
 * The readiness shaping runs for real over a fake read-only transaction.
 */
import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pgMocks = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ pool: null, query: pgMocks.query, transaction: pgMocks.transaction, getPoolStats: vi.fn() }))
vi.mock('../../src/audit/audit', () => ({ auditLog: vi.fn() }))
const rbacMocks = vi.hoisted(() => ({ isAdmin: vi.fn() }))
vi.mock('../../src/rbac/service', async (importOriginal) => ({ ...(await importOriginal<object>()), isAdmin: rbacMocks.isAdmin }))
// MO-A1b: the two source services whose refusals the routes answer below; the real refusal class is kept.
const commandMocks = vi.hoisted(() => ({ unbindDirectorySource: vi.fn(), setDirectorySourcesEnforcement: vi.fn() }))
vi.mock('../../src/directory/org-directory-sources', async (importOriginal) => ({ ...(await importOriginal<object>()), ...commandMocks }))

// MO-H0: the scan has a connection of its own; its runner is replaced, its error classes are the real ones.
const scanMocks = vi.hoisted(() => ({ runHardRuleScan: vi.fn() }))
vi.mock('../../src/org/hard-rule-scan-run', async (importOriginal) => ({ ...(await importOriginal<object>()), ...scanMocks }))

import { adminDirectoryRouter } from '../../src/routes/admin-directory'
import { HardRuleScanBusyError, HardRuleScanCancelledError } from '../../src/org/hard-rule-scan-run'
import { DirectorySourceRefusedError, DirectorySourceNotFoundError } from '../../src/directory/org-directory-sources'

type Stub = {
  statusCode: number; body: unknown; destroyed?: boolean; writableEnded?: boolean; closers: Array<() => void>
  status(code: number): Stub; json(body: unknown): Stub; setHeader(): Stub
  on?(event: string, listener: () => void): Stub; off?(event: string, listener: () => void): Stub
}
type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: Request, res: Response, next: (e?: unknown) => void) => unknown }> } }

async function call(
  path: '/sources' | '/sources/readiness', user: Record<string, unknown> | undefined, params: Record<string, string> = {},
  observe: (res: Stub) => void = () => undefined,
): Promise<Stub> {
  const pluginStatus = new Map([
    ['plugin-attendance', { status: 'active' }],
    ['plugin-test-b', { status: 'failed', error: 'private failure' }],
    ['hello-world', { status: 'inactive' }],
    ['sample-basic', { status: 'active' }],
  ])
  const layer = (adminDirectoryRouter({ pluginStatus }) as unknown as { stack: Layer[] }).stack.find(l => l.route?.path === path && l.route.methods.get)
  if (!layer?.route) throw new Error(`GET ${path} is not registered`)
  const res: Stub = {
    statusCode: 200, body: undefined, destroyed: false, writableEnded: false, closers: [],
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; this.writableEnded = true; return this },
    setHeader() { return this },
    on(event, listener) { if (event === 'close') this.closers.push(listener); return this },
    off(_event, listener) { this.closers = this.closers.filter(one => one !== listener); return this },
  }
  observe(res)
  const req = { method: 'GET', url: path, headers: {}, params: {}, query: params, body: {}, user } as unknown as Request
  let failure: unknown
  await layer.route.stack[layer.route.stack.length - 1].handle(req, res as unknown as Response, e => { failure = e })
  if (failure) throw failure
  return res
}

// One read-only snapshot answering every statement the routes issue, as a migrated database would.
function fakeSnapshot(options: { registry?: boolean } = {}) {
  const registry = options.registry ?? true
  const statements: string[] = []
  const rule = (name: string, mode: string) => ({ rule: name, mode, revision: '3', changed_by: 'admin:someone', changed_at: new Date('2026-12-11T00:00:00Z') })
  const query = vi.fn(async (sql: string) => {
    statements.push(sql)
    if (/SET TRANSACTION/.test(sql)) return { rows: [] }
    if (/FROM org_isolation_rules/.test(sql)) {
      return { rows: registry
        ? [rule('directory_sources', 'shadow'), rule('isolation', 'shadow'), rule('multi_org_data', 'absent'), rule('registry', 'open'), rule('single_home', 'shadow')]
        : [rule('directory_sources', 'shadow')] }
    }
    if (/to_regclass\('public\.orgs'\)/.test(sql)) return { rows: [{ present: registry }] }
    if (/to_regclass\('public\.user_home_org'\)/.test(sql)) return { rows: [{ present: registry }] }
    if (/AS homeless/.test(sql)) return { rows: [{ dual: '1', outside: '2', homeless: '1', homeless_rights: '4', skipped: '3' }] }
    if (/AS only_business/.test(sql)) {
      return { rows: [{ malformed: '1', case_conflicts: '2', total: '5', backfill: '3', auto: '2', api: '0', active: '5', suspended: '0', closed: '0', only_business: '1' }] }
    }
    if (/mo\.mo_scoped_table_blockers\(\)/.test(sql)) return { rows: [{ scoped: '1', unchecked: '1', unattributed: '0', unresolved: '0', drift: '0' }] }
    if (/AS tenant_conflict/.test(sql)) return { rows: [{ tenant_conflict: '1', empty_key: '0', sync_split: '2', owner_split: '0' }] }
    if (/AS several_enterprises/.test(sql)) {
      return { rows: [{ several_enterprises: '1', unfinished_transfers: '0', never_synced: '4', total: '6', bound: '5', unbound: '1' }] }
    }
    if (/FROM org_directory_source_shadow_log/.test(sql)) return { rows: [{ rule: 'ods_tenant_one_org', count: '2', last_noted_at: new Date() }] }
    if (/FROM directory_web_login/.test(sql)) return { rows: [] }
    if (/FROM users u/.test(sql)) return { rows: [{ count: '0' }] }
    // The unique indexes of the member groups, the one over all organizations still among them.
    if (/platform_member_groups/.test(sql)) return { rows: [['id'], ['name'], ['name', 'org_id']].map(keys => ({ complete: true, keys })) }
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

  it('/sources/readiness: a platform administrator gets counts and active plugin names, no actor or timestamps', async () => {
    const { statements } = fakeSnapshot()
    const res = await call('/sources/readiness', PLATFORM_ADMIN)
    expect(res.statusCode).toBe(200)
    expect(statements[0]).toMatch(/SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY/)
    const data = (res.body as { ok: boolean; data: Record<string, unknown> }).data
    expect(Object.keys(data).sort()).toEqual(['blockers', 'hardRules', 'home', 'isolation', 'mode', 'neverSyncedSources',
      'organizationsWithSeveralEnterprises', 'ready', 'registry', 'shadowLog', 'sources', 'strictMode', 'unfinishedEnterpriseTransfers'])
    expect(data.hardRules).toBeNull()
    expect(data.strictMode).toMatchObject({ activePlugins: ['plugin-attendance', 'sample-basic'], pluginsToDisable: ['sample-basic'], ready: false,
      memberGroupNamesPerOrganization: { uniquePerOrganization: true, olderIndexRemoved: false, met: false } })
    expect(Object.keys(data.strictMode as object).sort())
      .toEqual(['activePlugins', 'closedSurfaces', 'loginSource', 'memberGroupNamesPerOrganization', 'platformAdministratorsWithoutOrganization', 'pluginsToDisable', 'ready', 'switches'])
    expect(Object.keys(data.blockers as object).sort()).toEqual(['accountsSplitAcrossConnections', 'emptyEnterpriseKey',
      'enterpriseInSeveralOrganizations', 'severalSyncConnections'])
    expect(Object.keys(data.sources as object).sort()).toEqual(['bound', 'total', 'unbound'])
    expect(data.shadowLog).toEqual([{ rule: 'ods_tenant_one_org', count: 2 }])
    for (const row of data.shadowLog as object[]) expect(Object.keys(row).sort()).toEqual(['count', 'rule'])
    expect(data).toMatchObject({ mode: 'shadow', ready: false, blockers: { enterpriseInSeveralOrganizations: 1, severalSyncConnections: 2 } })
    expect(JSON.stringify(res.body)).not.toMatch(/admin:someone|changedBy|changedAt|lastNotedAt|2026-12-11/)
  })

  it('/sources/readiness: the MO-A2a registry and isolation sections carry modes and counts only', async () => {
    fakeSnapshot()
    const res = await call('/sources/readiness', PLATFORM_ADMIN)
    expect(res.statusCode).toBe(200)
    const data = (res.body as { data: Record<string, Record<string, unknown>> }).data
    expect(Object.keys(data.registry).sort()).toEqual(['blockers', 'closeReady', 'enablingIsolationLatches', 'mode', 'onlyInBusinessTables', 'organizations'])
    expect(data.registry).toEqual({
      mode: 'open', closeReady: false, blockers: { malformedIds: 1, caseConflicts: 2 },
      organizations: { total: 5, backfill: 3, auto: 2, api: 0, active: 5, suspended: 0, closed: 0 },
      onlyInBusinessTables: 1, enablingIsolationLatches: true,
    })
    expect(data.isolation).toEqual({
      mode: 'shadow', multiOrgData: 'absent', scopedTables: 1,
      blockers: { uncheckedTables: 1, unattributedRows: 0, unresolvedEvidenceRows: 0, evidenceDriftRows: 0 },
    })
    expect(JSON.stringify(res.body)).not.toMatch(/admin:someone|changedBy|changedAt|2026-12-11/)
  })

  it('/sources/readiness: the MO-A3a home section carries the mode and counts only', async () => {
    fakeSnapshot()
    const res = await call('/sources/readiness', PLATFORM_ADMIN)
    const data = (res.body as { data: Record<string, unknown> }).data
    expect(data.home).toEqual({
      mode: 'shadow', ready: false, blockers: { activeInSeveralOrganizations: 1, activeOutsideHome: 2 },
      usersWithoutHome: 1, usersWithRightsWithoutHome: 4, syncMembersSkipped: 3,
    })
  })

  it('/sources/readiness: before the MO-A2a migration the two sections are null and nothing else is read', async () => {
    const { statements } = fakeSnapshot({ registry: false })
    const res = await call('/sources/readiness', PLATFORM_ADMIN)
    expect(res.statusCode).toBe(200)
    const data = (res.body as { data: Record<string, unknown> }).data
    expect(data).toMatchObject({ registry: null, isolation: null, home: null, mode: 'shadow' })
    // The switches section (MO-S1) is reported on any database. Its one count, of platform administrators without an
    // organization, reads the membership table, which is older than these sections; the registry it must not name.
    const count = statements.filter(sql => /FROM users u/.test(sql))
    expect(count).toHaveLength(1)
    expect(count[0]).not.toMatch(/\borgs\b/)
    expect(statements.filter(sql => sql !== count[0]).some(sql => /FROM orgs|mo_scoped_table_blockers|FROM user_orgs/.test(sql))).toBe(false)
  })

  const scanReport = { checks: 3, ran: 2, pending: { 'MO-H1': 1 }, partial: 0, incomplete: 0, clean: false,
    violations: 0, dangling: 0, unresolved: 0, listed: 0, findings: [] }

  it('/sources/readiness: the MO-H0 hard-rule scan runs only when asked for, and its counts join the report', async () => {
    scanMocks.runHardRuleScan.mockResolvedValue(scanReport)
    fakeSnapshot()
    await call('/sources/readiness', PLATFORM_ADMIN, { scan: 'something-else' })
    expect(scanMocks.runHardRuleScan).not.toHaveBeenCalled()

    fakeSnapshot()
    const res = await call('/sources/readiness', PLATFORM_ADMIN, { scan: 'hard-rules' })
    expect(res.statusCode).toBe(200)
    expect(scanMocks.runHardRuleScan).toHaveBeenCalledTimes(1)
    expect(scanMocks.runHardRuleScan.mock.calls[0][0].signal.aborted).toBe(false)
    expect((res.body as { data: { hardRules: unknown; mode: string } }).data).toMatchObject({ hardRules: scanReport, mode: 'shadow' })
    expect(res.closers).toEqual([])
  })

  it('/sources/readiness: a second scan while one runs is refused', async () => {
    scanMocks.runHardRuleScan.mockRejectedValue(new HardRuleScanBusyError())
    fakeSnapshot()
    const res = await call('/sources/readiness', PLATFORM_ADMIN, { scan: 'hard-rules' })
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ error: { code: 'HARD_RULE_SCAN_RUNNING' } })
  })

  it('/sources/readiness: a caller that goes away cancels the scan and is sent nothing', async () => {
    let stub: Stub | undefined
    let signal: AbortSignal | undefined
    scanMocks.runHardRuleScan.mockImplementation(async (options: { signal: AbortSignal }) => {
      signal = options.signal
      for (const close of [...stub!.closers]) close()
      throw new HardRuleScanCancelledError()
    })
    fakeSnapshot()
    const res = await call('/sources/readiness', PLATFORM_ADMIN, { scan: 'hard-rules' }, one => { stub = one })
    expect(signal?.aborted).toBe(true)
    expect(res.body).toBeUndefined()
  })

  it('/sources/readiness: the hard-rule scan is refused to an organization-level administrator before any read', async () => {
    const res = await call('/sources/readiness', ORG_ADMIN, { scan: 'hard-rules' })
    expect(res.statusCode).toBe(403)
    expect(pgMocks.transaction).not.toHaveBeenCalled()
    expect(scanMocks.runHardRuleScan).not.toHaveBeenCalled()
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

// MO-A1b (mutation run on cbe270615, gaps 1 and 2 and the route half of 3): what the source routes answer for each refusal
// status, and the expected revision a command accepts.
async function post(path: string, params: Record<string, string>, body: Record<string, unknown>): Promise<Stub> {
  const layer = (adminDirectoryRouter() as unknown as { stack: Layer[] }).stack.find(l => l.route?.path === path && l.route.methods.post)
  if (!layer?.route) throw new Error(`POST ${path} is not registered`)
  const res: Stub = {
    statusCode: 200, body: undefined, closers: [],
    status(code) { this.statusCode = code; return this },
    json(value) { this.body = value; return this },
    setHeader() { return this },
  }
  const req = { method: 'POST', url: path, headers: {}, params, query: {}, body, user: PLATFORM_ADMIN } as unknown as Request
  await layer.route.stack[layer.route.stack.length - 1].handle(req, res as unknown as Response, () => undefined)
  return res
}

describe('MO-A1b source routes: refusal statuses and the expected revision', () => {
  const SOURCE = '7b000000-0000-4000-8000-00000000000b'
  const prior = process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED = 'true'
  })
  afterEach(() => {
    if (prior === undefined) delete process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED
    else process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED = prior
  })

  it('answers each refusal with its own status: 422, 503 (the fixed sentence), 404 and 409', async () => {
    const cases: Array<[unknown, number, string]> = [
      [new DirectorySourceRefusedError(422, 'DIRECTORY_SOURCE_EMPTY_KEY', 'A directory source needs an enterprise key.'), 422, 'DIRECTORY_SOURCE_EMPTY_KEY'],
      [new DirectorySourceRefusedError(503, 'DIRECTORY_SOURCES_RULE_MISSING', 'any text'), 503, 'DIRECTORY_SOURCES_RULE_MISSING'],
      [new DirectorySourceRefusedError(404, 'ORG_NOT_FOUND', 'The organization is not in the registry.'), 404, 'ORG_NOT_FOUND'],
      [new DirectorySourceNotFoundError(), 404, 'DIRECTORY_SOURCE_NOT_FOUND'],
      [new DirectorySourceRefusedError(409, 'DIRECTORY_SOURCE_CHANGED', 'The directory source changed; reload before retrying.'), 409, 'DIRECTORY_SOURCE_CHANGED'],
    ]
    for (const [error, status, code] of cases) {
      commandMocks.unbindDirectorySource.mockRejectedValueOnce(error)
      const res = await post('/sources/:sourceId/unbind', { sourceId: SOURCE }, { expectedRevision: 1 })
      expect({ status: res.statusCode, code: (res.body as { error: { code: string } }).error.code }).toEqual({ status, code })
    }
    commandMocks.setDirectorySourcesEnforcement.mockRejectedValueOnce(new DirectorySourceRefusedError(503, 'DIRECTORY_SOURCES_RULE_MISSING', 'any text'))
    const missing = await post('/sources/enforcement', {}, { mode: 'enforcing' })
    expect(missing.statusCode).toBe(503)
    expect(missing.body).toMatchObject({ error: { code: 'DIRECTORY_SOURCES_RULE_MISSING', message: 'The directory source switch is missing from the database; nothing was changed.' } })
  })

  it('accepts only a positive integer as the expected revision, before calling the service', async () => {
    commandMocks.unbindDirectorySource.mockResolvedValue({ source: { revision: 2 }, changed: false })
    for (const expectedRevision of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
      const res = await post('/sources/:sourceId/unbind', { sourceId: SOURCE }, { expectedRevision })
      expect(res.statusCode, String(expectedRevision)).toBe(400)
      expect((res.body as { error: { code: string } }).error.code).toBe('DIRECTORY_SOURCE_REVISION_REQUIRED')
      const enforcement = await post('/sources/enforcement', {}, { mode: 'enforcing', expectedRevision })
      expect(enforcement.statusCode, `enforcement ${String(expectedRevision)}`).toBe(400)
    }
    expect(commandMocks.unbindDirectorySource).not.toHaveBeenCalled()
    expect(commandMocks.setDirectorySourcesEnforcement).not.toHaveBeenCalled()
    expect((await post('/sources/:sourceId/unbind', { sourceId: SOURCE }, { expectedRevision: 1 })).statusCode).toBe(200)
  })
})
