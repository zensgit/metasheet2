/**
 * MO-A2b, directory administration by acting organization, on a real database (review round 6: the strict-mode checks
 * were unit-tested on mocks only, and the negative review found routes keyed by an account, an alert, a deprovision
 * event, or an integration id in the query or body that still reached another organization's rows).
 *
 * The census below is closed: every route of adminDirectoryRouter is enumerated from the router itself and must be
 * classified here, so a new route without a strict-mode decision fails this file. Each classified route is then called
 * in strict mode from a session of organization A with the ids of organization B: it must answer its own not-found (or
 * 403 without a session organization) and write nothing. The side routers (local directory, department bindings,
 * routing policy, integration capabilities, notification verification) are checked to work in the acting organization.
 * Organization A's own ids pass the same checks (the control).
 */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import express, { type Router } from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { query } from '../../src/db/pg'
import { adminDirectoryRouter } from '../../src/routes/admin-directory'
import { adminDirectoryCapabilitiesRouter } from '../../src/routes/admin-directory-capabilities'
import { adminDirectoryDepartmentBindingsRouter } from '../../src/routes/admin-directory-department-bindings'
import { adminDirectoryLocalRouter } from '../../src/routes/admin-directory-local'
import { adminDirectoryRoutingPolicyRouter } from '../../src/routes/admin-directory-routing-policy'
import { adminNotificationVerificationsRouter } from '../../src/routes/admin-notification-verifications'

if (!process.env.DATABASE_URL && process.env.EXPECT_DB === '1') throw new Error('directory-acting-org.db.test.ts: DATABASE_URL is required')
const suite = process.env.DATABASE_URL ? describe : describe.skip
const STRICT = { buildCompleteOverride: true }
const uid = () => randomUUID().slice(0, 8)
const ENV_KEYS = ['MULTI_ORG_ENABLED', 'MULTI_ORG_DIRECTORY_SOURCES_ENABLED', 'RBAC_BYPASS', 'RBAC_TOKEN_TRUST', 'USER_NOTIFICATION_PREFERENCES_ENABLED', 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED'] as const

type Ids = Record<'intA' | 'intB' | 'accA' | 'accB' | 'accBBound' | 'alertA' | 'alertB' | 'eventB' | 'runB' | 'userB' | 'userA', string>
type Call = { method: 'get' | 'post' | 'put' | 'patch' | 'delete'; path: string; body?: Record<string, unknown> }
/** How strict mode answers a call naming organization B's rows: the route's own not-found, or the B rows left out. */
type Census =
  | { kind: 'not-found'; code: string; call?: (ids: Ids) => Call }
  | { kind: 'acting-list'; call: (ids: Ids) => Call; leaks: (body: string, ids: Ids) => boolean }
  | { kind: 'acting-create' }
  | { kind: 'platform'; reason: string }

const NF_INTEGRATION: Census = { kind: 'not-found', code: 'DIRECTORY_INTEGRATION_NOT_FOUND' }
const EVENT: Census = { kind: 'not-found', code: 'EVENT_NOT_FOUND' }

/** Every route of adminDirectoryRouter, by `METHOD path`. Path ids are filled from organization B unless `call` says. */
const CENSUS: Record<string, Census> = {
  'GET /integrations/:integrationId/web-login': NF_INTEGRATION,
  'PUT /integrations/:integrationId/web-login': NF_INTEGRATION,
  'GET /dingtalk/work-notification': { kind: 'not-found', code: 'DIRECTORY_INTEGRATION_NOT_FOUND', call: ids => ({ method: 'get', path: `/dingtalk/work-notification?integrationId=${ids.intB}` }) },
  'POST /dingtalk/work-notification/test': { kind: 'not-found', code: 'DIRECTORY_INTEGRATION_NOT_FOUND', call: ids => ({ method: 'post', path: '/dingtalk/work-notification/test', body: { integrationId: ids.intB, agentId: '99990000' } }) },
  'PUT /dingtalk/work-notification': { kind: 'not-found', code: 'DIRECTORY_INTEGRATION_NOT_FOUND', call: ids => ({ method: 'put', path: '/dingtalk/work-notification', body: { integrationId: ids.intB, agentId: '99990000' } }) },
  'GET /integrations/:integrationId/disable-preview': NF_INTEGRATION,
  'POST /integrations/:integrationId/disable': NF_INTEGRATION,
  'POST /dingtalk/work-notification/verify': { kind: 'not-found', code: 'DIRECTORY_INTEGRATION_NOT_FOUND', call: ids => ({ method: 'post', path: '/dingtalk/work-notification/verify', body: { integrationId: ids.intB, level: 'config' } }) },
  'GET /integrations': { kind: 'acting-list', call: () => ({ method: 'get', path: '/integrations' }), leaks: (body, ids) => body.includes(ids.intB) },
  'GET /sources': { kind: 'platform', reason: 'platform-organization endpoint (exempt from the fence): every organization\'s sources for the platform administrator' },
  'GET /sources/readiness': { kind: 'platform', reason: 'platform-organization endpoint: counts only' },
  // MO-A1b's source commands: platform-organization commands behind MULTI_ORG_DIRECTORY_SOURCES_ENABLED (409
  // MULTI_ORG_DISABLED before any read otherwise), on the /sources prefix the fence serves to a platform administrator.
  // A source is named by its own id and may be any organization's: moving an enterprise between organizations (unbind
  // in one, bind in another) is the platform's step (ADR v5 B.2), so the acting organization does not narrow them.
  'POST /sources/enforcement': { kind: 'platform', reason: 'the persisted directory_sources switch of the whole database, no organization data' },
  'POST /sources/:sourceId/unbind': { kind: 'platform', reason: 'platform command on a source of any organization (ADR v5 B.2), behind MULTI_ORG_DIRECTORY_SOURCES_ENABLED' },
  'POST /sources/:sourceId/rebind': { kind: 'platform', reason: 'platform command on a source of any organization (ADR v5 B.2), behind MULTI_ORG_DIRECTORY_SOURCES_ENABLED' },
  'DELETE /sources/:sourceId': { kind: 'platform', reason: 'platform command: discards a source of any organization that never synced, behind MULTI_ORG_DIRECTORY_SOURCES_ENABLED' },
  'POST /integrations': { kind: 'acting-create' },
  'PUT /integrations/:integrationId': NF_INTEGRATION,
  'PUT /integrations/:integrationId/identity': NF_INTEGRATION,
  'GET /integrations/:integrationId/approval-card-config': NF_INTEGRATION,
  'POST /integrations/:integrationId/approval-card-config/secret/generate': NF_INTEGRATION,
  'PUT /integrations/:integrationId/approval-card-config': NF_INTEGRATION,
  'POST /integrations/test': { kind: 'not-found', code: 'DIRECTORY_INTEGRATION_NOT_FOUND', call: ids => ({ method: 'post', path: '/integrations/test', body: { integrationId: ids.intB } }) },
  'POST /integrations/:integrationId/sync': NF_INTEGRATION,
  'POST /integrations/:integrationId/sync/preview': NF_INTEGRATION,
  'GET /integrations/:integrationId/member-comparison': NF_INTEGRATION,
  'POST /integrations/:integrationId/member-batch': NF_INTEGRATION,
  'POST /integrations/:integrationId/single-member-intake': NF_INTEGRATION,
  'GET /integrations/:integrationId/runs': NF_INTEGRATION,
  'GET /integrations/:integrationId/runs/:runId': NF_INTEGRATION,
  'GET /integrations/:integrationId/runs/:runId/ownership-conflicts': NF_INTEGRATION,
  'POST /integrations/:integrationId/runs/:runId/ownership-conflicts/:accountId/retain': NF_INTEGRATION,
  'GET /integrations/:integrationId/schedule': NF_INTEGRATION,
  'GET /integrations/:integrationId/alerts': NF_INTEGRATION,
  'GET /integrations/:integrationId/review-items': NF_INTEGRATION,
  'GET /integrations/:integrationId/accounts': NF_INTEGRATION,
  'GET /integrations/:integrationId/departments': NF_INTEGRATION,
  'GET /integrations/:integrationId/manager-coverage': NF_INTEGRATION,
  'GET /integrations/:integrationId/inactive-linked': NF_INTEGRATION,
  'GET /accounts/:accountId': { kind: 'not-found', code: 'DIRECTORY_ACCOUNT_NOT_FOUND' },
  'GET /accounts/:accountId/review-item': { kind: 'not-found', code: 'DIRECTORY_REVIEW_ITEM_NOT_FOUND' },
  'POST /accounts/:accountId/bind': { kind: 'not-found', code: 'DIRECTORY_BIND_FAILED', call: ids => ({ method: 'post', path: `/accounts/${ids.accB}/bind`, body: { localUserRef: ids.userA } }) },
  'POST /accounts/:accountId/admit-user': { kind: 'not-found', code: 'DIRECTORY_ADMISSION_FAILED', call: ids => ({ method: 'post', path: `/accounts/${ids.accB}/admit-user`, body: { name: 'X', email: `x-${uid()}@a.test` } }) },
  'POST /accounts/batch-bind': { kind: 'not-found', code: 'DIRECTORY_BATCH_BIND_FAILED', call: ids => ({ method: 'post', path: '/accounts/batch-bind', body: { bindings: [{ accountId: ids.accB, localUserRef: ids.userA }] } }) },
  'POST /accounts/batch-admit-users': { kind: 'not-found', code: 'DIRECTORY_BATCH_ADMISSION_FAILED', call: ids => ({ method: 'post', path: '/accounts/batch-admit-users', body: { accountIds: [ids.accB] } }) },
  'POST /accounts/:accountId/unbind': { kind: 'not-found', code: 'DIRECTORY_UNBIND_FAILED', call: ids => ({ method: 'post', path: `/accounts/${ids.accBBound}/unbind`, body: {} }) },
  'POST /accounts/batch-unbind': { kind: 'not-found', code: 'DIRECTORY_BATCH_UNBIND_FAILED', call: ids => ({ method: 'post', path: '/accounts/batch-unbind', body: { accountIds: [ids.accBBound] } }) },
  'POST /alerts/:alertId/ack': { kind: 'not-found', code: 'DIRECTORY_ALERT_NOT_FOUND' },
  'GET /deprovision/flags': { kind: 'platform', reason: 'process runtime flags, no organization data' },
  'GET /deprovision/preview/:userId': { kind: 'not-found', code: 'INTEGRATION_NOT_FOUND', call: ids => ({ method: 'get', path: `/deprovision/preview/${ids.userB}?integrationId=${ids.intB}` }) },
  'GET /deprovision/events': { kind: 'acting-list', call: () => ({ method: 'get', path: '/deprovision/events' }), leaks: (body, ids) => body.includes(ids.eventB) },
  'GET /integrations/:integrationId/deprovision-events': NF_INTEGRATION,
  'GET /deprovision-events/:eventId/effects': EVENT,
  'GET /deprovision/events/:eventId/effects': EVENT,
  'POST /deprovision/events/:eventId/restore': { kind: 'not-found', code: 'EVENT_NOT_FOUND', call: ids => ({ method: 'post', path: `/deprovision/events/${ids.eventB}/restore`, body: { mode: 'rehire' } }) },
  'POST /deprovision-events/:eventId/reactivate': EVENT,
  'POST /deprovision-events/:eventId/force-reactivate': { kind: 'not-found', code: 'EVENT_NOT_FOUND', call: ids => ({ method: 'post', path: `/deprovision-events/${ids.eventB}/force-reactivate`, body: { confirm: true, note: 'n' } }) },
  'POST /deprovision-events/:eventId/compensate-orphan-deny': { kind: 'not-found', code: 'EVENT_NOT_FOUND', call: ids => ({ method: 'post', path: `/deprovision-events/${ids.eventB}/compensate-orphan-deny`, body: { confirm: true, note: 'n' } }) },
}

function routesOf(router: Router): string[] {
  return (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack
    .filter(layer => layer.route)
    .flatMap(layer => Object.keys(layer.route!.methods).filter(m => layer.route!.methods[m]).map(m => `${m.toUpperCase()} ${layer.route!.path}`))
}

function fill(path: string, ids: Ids): string {
  return path.replace(':integrationId', ids.intB).replace(':runId', ids.runB).replace(':accountId', ids.accB)
    .replace(':alertId', ids.alertB).replace(':eventId', ids.eventB).replace(':userId', ids.userB)
}

suite('MO-A2b directory administration by acting organization (real database, strict mode)', () => {
  const orgA = `dao-a-${uid()}`, orgB = `dao-b-${uid()}`
  const ids = {} as Ids
  let dualUser = ''
  let saved: Record<string, string | undefined> = {}

  async function app(strict: boolean): Promise<Server> {
    const a = express()
    a.use(express.json())
    a.use((req, _res, next) => {
      const user = req.header('x-test-user')
      if (user) (req as unknown as { user: Record<string, unknown> }).user = { id: user, role: 'admin', roles: ['admin'] }
      const org = req.header('x-test-org')
      if (org !== undefined) (req as unknown as { authenticatedTenantId?: string }).authenticatedTenantId = org
      next()
    })
    const o = strict ? STRICT : {}
    a.use('/api/admin/directory/local', adminDirectoryLocalRouter(o))
    a.use('/api/admin/directory/department-bindings', adminDirectoryDepartmentBindingsRouter(o))
    a.use('/api/admin/directory/routing-policy', adminDirectoryRoutingPolicyRouter(o))
    a.use('/api/admin/directory/integration-capabilities', adminDirectoryCapabilitiesRouter(o))
    a.use('/api/admin/directory', adminDirectoryRouter(o))
    a.use('/api/admin/directory', adminNotificationVerificationsRouter(o))
    // Keep each case on one loopback listener, including the route census.
    const server = a.listen(0, '127.0.0.1')
    await once(server, 'listening')
    onTestFinished(() => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    }))
    return server
  }
  function send(a: Server, call: Call, org: string | null = orgA) {
    let r = request(a)[call.method](`/api/admin/directory${call.path}`).set('x-test-user', ids.userA)
    if (org !== null) r = r.set('x-test-org', org)
    return call.body ? r.send(call.body) : r
  }
  async function user(id: string, org: string, role: 'admin' | 'user' = 'user'): Promise<string> {
    await query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
      VALUES ($1, $1, $2, $1, 'synthetic-hash', $3, $4, true, 'activated')`, [id, `${id}@dao.test`, role, role === 'admin'])
    await query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, role])
    await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, org])
    return id
  }
  async function integration(org: string, config: Record<string, unknown> = {}): Promise<string> {
    return String((await query(`INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled, config)
      VALUES ($1, 'dingtalk', $2, $3, 'active', false, $4::jsonb) RETURNING id`, [org, `int-${uid()}`, `corp-${uid()}`, JSON.stringify(config)])).rows[0].id)
  }
  async function account(integrationId: string, name: string): Promise<string> {
    const corp = String((await query('SELECT corp_id FROM directory_integrations WHERE id = $1', [integrationId])).rows[0].corp_id)
    const ext = `ext-${uid()}`
    return String((await query(`INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, union_id, external_key, name, email, is_active, raw)
      VALUES ($1, 'dingtalk', $2, $3, $4, $3, $5, $6, true, '{}'::jsonb) RETURNING id`, [integrationId, corp, ext, `union-${uid()}`, name, `${ext}@dao.test`])).rows[0].id)
  }

  beforeAll(async () => {
    saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
    process.env.MULTI_ORG_ENABLED = 'true'
    process.env.RBAC_BYPASS = 'false'
    process.env.RBAC_TOKEN_TRUST = 'false'
    process.env.USER_NOTIFICATION_PREFERENCES_ENABLED = 'true'
    process.env.DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED = 'true'
    await query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin'), ('user', 'User') ON CONFLICT DO NOTHING`)
    ids.userA = await user(`dao_admin_${uid()}`, orgA, 'admin')
    ids.userB = await user(`dao_user_b_${uid()}`, orgB)
    dualUser = await user(`dao_dual_${uid()}`, orgA)
    await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [dualUser, orgB])
    ids.intA = await integration(orgA)
    ids.intB = await integration(orgB, { workNotificationAgentId: '11112222' })
    ids.accA = await account(ids.intA, 'A person')
    ids.accB = await account(ids.intB, 'B person')
    ids.accBBound = await account(ids.intB, 'B bound person')
    await query(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
      VALUES ($1, $2, 'linked', 'manual')`, [ids.accBBound, ids.userB])
    // A person of both organizations, with a department and a title in each: the routing preview must not show B's.
    const dualA = await account(ids.intA, 'Dual in A'), dualB = await account(ids.intB, 'Dual in B')
    await query(`UPDATE directory_accounts SET title = CASE id WHEN $1::uuid THEN 'Title-In-A' ELSE 'Secret-Title-In-B' END WHERE id IN ($1::uuid, $2::uuid)`, [dualA, dualB])
    const deptA = String((await query(`INSERT INTO directory_departments (integration_id, provider, external_department_id, name, is_active, raw)
      VALUES ($1, 'dingtalk', $2, 'Dept-In-A', true, '{}'::jsonb) RETURNING id`, [ids.intA, `d-${uid()}`])).rows[0].id)
    const deptB = String((await query(`INSERT INTO directory_departments (integration_id, provider, external_department_id, name, is_active, raw)
      VALUES ($1, 'dingtalk', $2, 'Secret-Dept-In-B', true, '{}'::jsonb) RETURNING id`, [ids.intB, `d-${uid()}`])).rows[0].id)
    await query(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
      VALUES ($1, $2, 'linked', 'manual'), ($3, $2, 'linked', 'manual')`, [dualA, dualUser, dualB])
    await query(`INSERT INTO directory_account_departments (directory_account_id, directory_department_id, is_primary)
      VALUES ($1, $2, true), ($3, $4, true)`, [dualA, deptA, dualB, deptB])
    await query(`INSERT INTO org_directory_routing_policy (org_id, purpose, canonical_integration_id) VALUES ($1, 'approval_routing', $2)`, [orgB, ids.intB])
    ids.runB = randomUUID()
    const runA = randomUUID()
    await query(`INSERT INTO directory_sync_runs (id, integration_id, status, triggered_by, trigger_source)
      VALUES ($1, $2, 'completed', 'test', 'manual'), ($3, $4, 'completed', 'test', 'manual')`, [runA, ids.intA, ids.runB, ids.intB])
    ids.alertA = randomUUID()
    ids.alertB = randomUUID()
    await query(`INSERT INTO directory_sync_alerts (id, integration_id, run_id, level, code, message)
      VALUES ($1, $2, $3, 'error', 'A_ALERT', 'a'), ($4, $5, $6, 'error', 'B_ALERT', 'b')`, [ids.alertA, ids.intA, runA, ids.alertB, ids.intB, ids.runB])
    ids.eventB = randomUUID()
    await query(`INSERT INTO directory_deprovision_events (id, org_id, integration_id, directory_account_id, local_user_id, run_id,
        triggered_by, event_origin, access_generation_at_apply, status, link_witness_account_id, link_witness_local_user_id, policy, globally_clear)
      VALUES ($1, $2, $3, $4, $5, $6, 'system', 'sync', 0, 'applied', $4, $5, 'mark_inactive', true)`, [ids.eventB, orgB, ids.intB, ids.accBBound, ids.userB, ids.runB])
    await query(`INSERT INTO directory_deprovision_effects (event_id, local_user_id, org_id, effect_type, before_active, after_active, access_generation_at_apply, status)
      VALUES ($1, $2, $3, 'membership_changed', true, false, 0, 'applied')`, [ids.eventB, ids.userB, orgB])
  })

  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  })

  it('classifies every route of the directory router (a new route needs a strict-mode decision here)', () => {
    const routes = routesOf(adminDirectoryRouter(STRICT))
    expect(routes.filter(route => !(route in CENSUS)), 'routes without a census entry').toEqual([])
    expect(Object.keys(CENSUS).filter(route => !routes.includes(route)), 'census entries without a route').toEqual([])
  })

  it('keeps the source commands behind their switch in strict mode too: 409 MULTI_ORG_DISABLED before any read', async () => {
    const strict = await app(true)
    delete process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED
    const source = randomUUID()
    const wrong: string[] = []
    for (const call of [
      { method: 'post', path: '/sources/enforcement', body: { mode: 'enforcing' } },
      { method: 'post', path: `/sources/${source}/unbind`, body: { expectedRevision: 1 } },
      { method: 'post', path: `/sources/${source}/rebind`, body: { expectedRevision: 1 } },
      { method: 'delete', path: `/sources/${source}`, body: { expectedRevision: 1 } },
    ] as Call[]) {
      for (const org of [orgA, orgB, null]) {
        const res = await send(strict, call, org)
        if (res.status !== 409 || res.body?.error?.code !== 'MULTI_ORG_DISABLED') wrong.push(`${call.method} ${call.path} (${org}) -> ${res.status} ${res.body?.error?.code ?? ''}`)
      }
    }
    expect(wrong).toEqual([])
    expect(Object.entries(CENSUS).filter(([route]) => /^(POST|DELETE) \/sources/.test(route)).map(([, c]) => c.kind)).toEqual(['platform', 'platform', 'platform', 'platform'])
  })

  it('answers every route naming organization B\'s rows with its own not-found, from a session of organization A', async () => {
    const strict = await app(true)
    // Every route is called before anything is asserted, so a route that answers gets its write in (the next case checks).
    const wrong: string[] = []
    let called = 0
    for (const [route, census] of Object.entries(CENSUS)) {
      if (census.kind !== 'not-found') continue
      const [method, path] = route.split(' ')
      const call = census.call ? census.call(ids) : { method: method.toLowerCase() as Call['method'], path: fill(path, ids), body: {} }
      const res = await send(strict, call)
      called += 1
      if (res.status !== 404 || res.body?.error?.code !== census.code) wrong.push(`${route} -> ${res.status} ${res.body?.error?.code ?? ''}`)
    }
    expect(called).toBe(Object.values(CENSUS).filter(c => c.kind === 'not-found').length)
    expect(wrong, 'routes that did not answer their own not-found').toEqual([])
  }, 120_000)

  it('wrote nothing of organization B on the way', async () => {
    const config = (await query('SELECT config FROM directory_integrations WHERE id = $1', [ids.intB])).rows[0].config as Record<string, unknown>
    expect(config.workNotificationAgentId).toBe('11112222')
    expect((await query(`SELECT count(*)::int AS n FROM directory_account_links WHERE directory_account_id = $1`, [ids.accB])).rows[0].n).toBe(0)
    expect((await query(`SELECT link_status FROM directory_account_links WHERE directory_account_id = $1`, [ids.accBBound])).rows[0].link_status).toBe('linked')
    expect((await query('SELECT acknowledged_at FROM directory_sync_alerts WHERE id = $1', [ids.alertB])).rows[0].acknowledged_at).toBeNull()
    expect((await query('SELECT status FROM directory_deprovision_events WHERE id = $1', [ids.eventB])).rows[0].status).toBe('applied')
    expect((await query('SELECT status FROM directory_integrations WHERE id = $1', [ids.intB])).rows[0].status).toBe('active')
  })

  it('reads an integration id given in any other shape the way the service does, and checks that one (round 6 recheck A2B-5a/5b)', async () => {
    const strict = await app(true)
    const wrong: string[] = []
    for (const shape of [[ids.intB], [` ${ids.intB} `], { id: ids.intB }, 12345] as unknown[]) {
      for (const call of [
        { method: 'put', path: '/dingtalk/work-notification', body: { integrationId: shape, agentId: '77776666' } },
        { method: 'post', path: '/dingtalk/work-notification/test', body: { integrationId: shape, agentId: '77776666' } },
        { method: 'post', path: '/integrations/test', body: { integrationId: shape } },
      ] as Call[]) {
        const res = await send(strict, call)
        if (res.status !== 404 || res.body?.error?.code !== 'DIRECTORY_INTEGRATION_NOT_FOUND') wrong.push(`${call.method} ${call.path} ${JSON.stringify(shape)} -> ${res.status} ${res.body?.error?.code ?? ''}`)
      }
    }
    expect(wrong, 'calls that reached the service with another organization\'s integration').toEqual([])
    const config = (await query('SELECT config FROM directory_integrations WHERE id = $1', [ids.intB])).rows[0].config as Record<string, unknown>
    expect(config.workNotificationAgentId).toBe('11112222')
    // The acting organization's own id in the same shape passes the check (the service then decides).
    const own = await send(strict, { method: 'put', path: '/dingtalk/work-notification', body: { integrationId: [ids.intA], agentId: '77776666' } })
    expect(own.body?.error?.code).not.toBe('DIRECTORY_INTEGRATION_NOT_FOUND')
  })

  it('leaves organization B out of the lists, and creates in organization A', async () => {
    const strict = await app(true)
    for (const census of Object.values(CENSUS)) {
      if (census.kind !== 'acting-list') continue
      const res = await send(strict, census.call(ids))
      expect(res.status).toBe(200)
      expect(census.leaks(JSON.stringify(res.body), ids)).toBe(false)
    }
    const created = await send(strict, { method: 'post', path: '/integrations', body: { provider: 'dingtalk', name: `made-${uid()}`, corpId: `corp-made-${uid()}`, appKey: 'k', appSecret: 's' } })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    expect((await query('SELECT org_id FROM directory_integrations WHERE id = $1', [created.body.data.integration.id])).rows[0].org_id).toBe(orgA)
    // The body never overrides the session: naming organization B (or A spelled any other way) is refused before any
    // write, also with the switch that lets a platform administrator name an organization in compatibility mode.
    const before = Number((await query('SELECT count(*)::int AS n FROM directory_integrations WHERE org_id IN ($1, $2, $3)', [orgA, orgB, 'default'])).rows[0].n)
    process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED = 'true'
    try {
      for (const orgId of [orgB, 'default', ` ${orgA}`, orgA.toUpperCase()]) {
        const named = await send(strict, { method: 'post', path: '/integrations', body: { provider: 'dingtalk', name: `named-${uid()}`, corpId: `corp-named-${uid()}`, appKey: 'k', appSecret: 's', orgId } })
        expect({ orgId, status: named.status, code: named.body?.error?.code }).toEqual({ orgId, status: 409, code: 'DIRECTORY_ORG_MISMATCH' })
      }
    } finally {
      delete process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED
    }
    expect(Number((await query('SELECT count(*)::int AS n FROM directory_integrations WHERE org_id IN ($1, $2, $3)', [orgA, orgB, 'default'])).rows[0].n)).toBe(before)
    const own = await send(strict, { method: 'post', path: '/integrations', body: { provider: 'dingtalk', name: `own-${uid()}`, corpId: `corp-own-${uid()}`, appKey: 'k', appSecret: 's', orgId: orgA } })
    expect(own.status, JSON.stringify(own.body)).toBe(200)
    expect((await query('SELECT org_id FROM directory_integrations WHERE id = $1', [own.body.data.integration.id])).rows[0].org_id).toBe(orgA)
  })

  it('refuses a strict session without an organization on every route that reads or writes organization data', async () => {
    const strict = await app(true)
    const wrong: string[] = []
    for (const [route, census] of Object.entries(CENSUS)) {
      if (census.kind === 'platform') continue
      const [method, path] = route.split(' ')
      const call = census.kind === 'not-found' && census.call ? census.call(ids)
        : census.kind === 'acting-list' ? census.call(ids)
          : { method: method.toLowerCase() as Call['method'], path: fill(path, ids), body: census.kind === 'acting-create' ? { name: 'x' } : {} }
      const res = await send(strict, call, null)
      if (res.status !== 403 || res.body?.error?.code !== 'SESSION_ORG_REQUIRED') wrong.push(`${route} -> ${res.status} ${res.body?.error?.code ?? ''}`)
    }
    expect(wrong, 'routes that did not refuse a session without an organization').toEqual([])
  }, 120_000)

  it('lets organization A\'s own ids through the same checks (control)', async () => {
    const strict = await app(true)
    expect((await send(strict, { method: 'get', path: `/accounts/${ids.accA}` })).status).toBe(200)
    expect((await send(strict, { method: 'get', path: `/integrations/${ids.intA}/accounts` })).status).toBe(200)
    const ack = await send(strict, { method: 'post', path: `/alerts/${ids.alertA}/ack` })
    expect(ack.status).toBe(200)
    // No integration named: the acting organization's preferred one, not the store's preferred row of any organization.
    const status = await send(strict, { method: 'get', path: '/dingtalk/work-notification' })
    expect(status.status).not.toBe(404)
    expect(JSON.stringify(status.body)).not.toContain(ids.intB)
  })

  it('runs the side routers in the acting organization', async () => {
    const strict = await app(true)
    const bindings = await request(strict).get('/api/admin/directory/department-bindings').set('x-test-user', ids.userA).set('x-test-org', orgA)
    expect(bindings.status).toBe(200)
    expect(bindings.body.data.orgId).toBe(orgA)
    const policies = await request(strict).get('/api/admin/directory/routing-policy').set('x-test-user', ids.userA).set('x-test-org', orgA)
    expect(policies.status).toBe(200)
    expect(JSON.stringify(policies.body)).not.toContain(ids.intB)
    // The routing preview: both legs resolve inside organization A for the person of both organizations.
    const preview = await request(strict).get(`/api/admin/directory/routing-policy/approval_routing/preview?candidate=${ids.intA}`)
      .set('x-test-user', ids.userA).set('x-test-org', orgA)
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    const text = JSON.stringify(preview.body)
    expect(text).not.toContain('Secret-Dept-In-B')
    expect(text).not.toContain('Secret-Title-In-B')
    // A local department is created under organization A's local anchor.
    const department = await request(strict).post('/api/admin/directory/local/departments').set('x-test-user', ids.userA).set('x-test-org', orgA)
      .send({ name: `local-${uid()}` })
    expect(department.status, JSON.stringify(department.body)).toBeLessThan(300)
    const departmentId = String(department.body.data?.department?.id ?? department.body.data?.id)
    expect((await query(`SELECT i.org_id FROM directory_departments d JOIN directory_integrations i ON i.id = d.integration_id WHERE d.id = $1`, [departmentId])).rows[0].org_id).toBe(orgA)
    // Integration capabilities and notification verification: another organization's integration is 404.
    for (const method of ['get', 'patch'] as const) {
      const res = await request(strict)[method](`/api/admin/directory/integration-capabilities/${ids.intB}`).set('x-test-user', ids.userA).set('x-test-org', orgA).send({})
      expect({ method, status: res.status, code: res.body?.error?.code }).toEqual({ method, status: 404, code: 'DIRECTORY_INTEGRATION_NOT_FOUND' })
    }
    const verify = await request(strict).post('/api/admin/directory/notification-verification').set('x-test-user', ids.userA).set('x-test-org', orgA)
      .send({ integrationId: ids.intB, level: 'token' })
    expect({ status: verify.status, code: verify.body?.error?.code }).toEqual({ status: 404, code: 'DIRECTORY_INTEGRATION_NOT_FOUND' })
  })

  it('compatibility mode reads nothing more: organization B\'s rows answer as today (control)', async () => {
    const compat = await app(false)
    expect((await send(compat, { method: 'get', path: `/accounts/${ids.accB}` })).status).toBe(200)
    expect((await send(compat, { method: 'get', path: `/integrations/${ids.intB}/accounts` })).status).toBe(200)
    expect((await send(compat, { method: 'get', path: `/deprovision-events/${ids.eventB}/effects` })).status).toBe(200)
    const bindings = await request(compat).get('/api/admin/directory/department-bindings').set('x-test-user', ids.userA)
    expect(bindings.body.data.orgId).toBe('default')
  })
})
