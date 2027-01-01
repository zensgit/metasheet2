import type { Request, Response as HttpResponse, Router } from 'express'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { deliverDirectoryInactiveLinkedAlert, deliverDirectorySyncFailureAlert } from '../../src/directory/directory-sync-alert-delivery'
import { ApprovalBreachDingTalkChannel } from '../../src/services/breach-channels/dingtalk-channel'
import { DingTalkTodoMirrorWorker } from '../../src/services/dingtalk-todo-mirror-worker'
import { prepareElearningDingTalkNotification } from '../../src/services/elearning-notification-dingtalk'
import { DingTalkTaskDeliveryChannel, classifyTaskDingTalkSendError, normalizeTaskDingTalkBaseUrl } from '../../src/services/task-notification-dingtalk'
import { DingTalkWorkNotificationAdapter } from '../../src/notifications/adapters/dingtalk-work-notification-adapter'
import { createNotificationTestSendService } from '../../src/notifications/test-send-service'
import { ProtectedAddress, type Db, type RecipientResolver, type ResolvedTarget } from '../../src/notifications/recipient-resolver'
import { createNotificationVerificationService } from '../../src/notifications/verification-service'
import { adminDirectoryRouter } from '../../src/routes/admin-directory'
import { createAdminNotificationVerificationsRouter } from '../../src/routes/admin-notification-verifications'

const stubs = vi.hoisted(() => ({ query: vi.fn(), token: vi.fn(), send: vi.fn() }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({ ...await original<object>(), isMultiOrgStrict: () => true }))
vi.mock('../../src/db/pg', () => ({ query: stubs.query, pool: { query: stubs.query }, transaction: vi.fn() }))
vi.mock('../../src/audit/audit', () => ({ auditLog: vi.fn() }))
vi.mock('../../src/integrations/dingtalk/client', async (original) => ({
  ...await original<object>(), fetchDingTalkAppAccessToken: stubs.token, fetchDingTalkAppAccessTokenFresh: stubs.token,
  sendDingTalkWorkNotification: stubs.send,
}))
vi.mock('../../src/integrations/dingtalk/robot', async (original) => ({
  ...await original<object>(), normalizeDingTalkRobotWebhookUrl: (url: string) => url,
}))

const orgId = 'org-b'
const integrationId = '01111111-1111-4111-8111-111111111111'
const identity = { orgId, integrationId }
const config = { appKey: 'synthetic', appSecret: 'synthetic', agentId: '123' }
const row = { id: integrationId, org_id: orgId, status: 'active', corp_id: 'enterprise-b', config, name: 'B', updated_at: '2026-01-01' }
const recipient = { integration_id: integrationId, integration_config: config, external_user_id: 'recipient', dingtalk_user_id: 'recipient' }

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unexpected network call') }))
  vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'true')
  stubs.token.mockReset().mockResolvedValue('synthetic')
  stubs.send.mockReset().mockResolvedValue({ taskId: 'task', raw: { errcode: 0, task_id: 'task' } })
  stubs.query.mockReset().mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM directory_integrations') && !sql.includes("org_id = 'default'") && params.includes(integrationId)) return { rows: [row] }
    return { rows: [] }
  })
})
// The fetch stand-in stays installed between the tests: work that outlives a failed test must not find the real one.
afterEach(() => { vi.unstubAllEnvs() })

function expectScope(config: { orgId?: string; integrationId?: string } | undefined) {
  expect({ orgId: config?.orgId, integrationId: config?.integrationId }).toEqual(identity)
}

describe('DingTalk workers carry the organization of the delivery', () => {
  it.each(['task', 'learning'])('uses the pinned %s integration for the token and the work notification', async (kind) => {
    const query = async () => ({ rows: [recipient], rowCount: 1 })
    const target = { orgId, recipientUserId: 'member' }
    if (kind === 'task') {
      const prepared = await new DingTalkTaskDeliveryChannel({ query }).prepare({ ...target, deliveryId: 'delivery' })
      if (!prepared.ok) throw new Error('task delivery not prepared')
      await prepared.send({ title: 'Title', content: 'Content' })
    } else {
      const prepared = await prepareElearningDingTalkNotification(query, { ...target, kind: 'assignment_reminder' })
      if (prepared.outcome !== 'prepared') throw new Error('reminder not prepared')
      await prepared.send()
    }
    expectScope(stubs.send.mock.calls[0]?.[2])
    expectScope(stubs.token.mock.calls[0]?.[0])
  })

  it.each(['sending', 'completing'])('uses the approval mirror row for %s', async (status) => {
    const readConfig = vi.fn(async () => config)
    const todo = vi.fn().mockResolvedValue({ taskId: 'task', raw: {} })
    const worker = new DingTalkTodoMirrorWorker({
      query: async <T>(sql: string) => {
        const rows = sql.includes('WITH claim AS') ? [{
          id: 'mirror', org_id: orgId, integration_id: integrationId, status, attempt_count: 1,
          dingtalk_task_id: 'task', instance_id: 'approval', recipient_user_id: 'member', source_key: 'seat',
        }] : sql.includes('FROM user_orgs') ? [{}]
          : sql.includes('FROM directory_account_links') ? [{ integration_id: integrationId, union_id: 'recipient' }]
          : sql.includes('AS seat_live') ? [{ seat_live: true }] : []
        return { rows: rows as T[], rowCount: 1 }
      },
      resolveOperatorUnionId: async () => 'operator', readConfig, createTodoTask: todo, completeTodoTask: todo,
    })
    await worker.runBatch()
    expect(readConfig).toHaveBeenCalledWith(integrationId, { orgId })
    expectScope(todo.mock.calls[0]?.[3])
  })

  it('keeps the verified endpoint organization through both adapter reads and the test send', async () => {
    const target: ResolvedTarget = {
      connectionId: integrationId, provider: 'dingtalk', transport: 'work_notification', addressKind: 'dingtalk_userid',
      proofKind: 'directory_link', proofId: 'proof', proofWitness: 'proof', addressWitness: 'address',
      tenantAddressWitness: 'tenant', boundTenant: 'enterprise-b', boundAppScope: 'app', address: new ProtectedAddress('recipient'),
    }
    const resolver = { verifyEndpoint: async () => ({ ok: true, target }) } as RecipientResolver
    const db: Db = { query: async (sql, params) => {
      if (sql.includes('FROM user_notification_endpoints')) return { rows: [{ status: 'active' }] }
      if (sql.includes('RETURNING id::text AS id')) return { rows: [{ id: 'ledger', state: params?.[1], outcome_code: params?.[2] }] }
      return { rows: [] }
    } }
    const adapter = new DingTalkWorkNotificationAdapter({
      normalizeBaseUrl: normalizeTaskDingTalkBaseUrl, classifySendError: classifyTaskDingTalkSendError,
    })
    const service = createNotificationTestSendService({
      resolver, db, transaction: async fn => fn(db), adapter: () => adapter, prepareBudgetMs: 5000,
      isPreferencesEnabled: () => true, isDeliveryEnabled: () => true, checkConnection: async () => ({ ok: true, witness: 'current' }),
    })
    const result = await service.send({ orgId, userId: 'member', endpointId: 'endpoint', idempotencyKey: 'once' })
    expect(result.outcome).toBe('accepted')
    expectScope(stubs.send.mock.calls[0]?.[2])
    expect(stubs.query.mock.calls.map(([, params]) => params.includes(orgId))).toEqual([true, true])
  })
})

describe('DingTalk robot channels with no organization-bound destination', () => {
  it.each(['sync failure', 'inactive linked', 'approval breach'])('skips the process-wide %s webhook', async (kind) => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ errcode: 0 })))
    const webhookUrl = 'synthetic'
    const options = { integrationId, integrationName: 'B' }
    const queryFn = vi.fn(async () => ({ rows: [{ total: 1 }] }))
    const deps = { fetchFn, config: { webhookUrl }, queryFn: queryFn as never }
    if (kind === 'approval breach') {
      const channel = new ApprovalBreachDingTalkChannel({ webhookUrl, fetchFn })
      expect(await channel.send({ instanceId: 'approval', title: 'T', body: 'B', link: '', severity: 'warning' }))
        .toEqual({ ok: false, error: 'webhook not configured' })
    } else if (kind === 'sync failure') {
      expect(await deliverDirectorySyncFailureAlert({ ...options, runId: 'run', message: 'failed' }, deps)).toBe(false)
    } else {
      expect(await deliverDirectoryInactiveLinkedAlert(options, { ...deps, thresholdDays: 1 })).toBe(false)
    }
    expect(fetchFn).not.toHaveBeenCalled()
    expect(queryFn).not.toHaveBeenCalled()
  })
})

async function adminRequest(router: Router, path: string, method: string, body: Record<string, unknown>) {
  const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method])!.route!
  const req = { authenticatedTenantId: orgId, user: { id: 'admin', role: 'admin' }, body, query: body, is: () => true } as unknown as Request
  const res = { statusCode: 200, status(code: number) { this.statusCode = code; return this }, json: vi.fn(), setHeader: vi.fn() }
  await route.stack.at(-1)!.handle(req, res as unknown as HttpResponse, () => undefined)
  return res.statusCode
}

describe('Platform admin DingTalk checks', () => {
  it('reads configuration status for the session organization', async () => {
    expect(await adminRequest(adminDirectoryRouter(), '/dingtalk/work-notification', 'get', { integrationId, orgId: 'org-a' })).toBe(200)
    expect(stubs.query.mock.calls.at(-1)?.[1]).toEqual([integrationId, orgId])
    expect(stubs.token).not.toHaveBeenCalled()
  })

  it.each(['test', 'verify', 'save', 'notification-verification'])('binds %s to the session organization', async (check) => {
    const body = { integrationId, recipientUserId: 'recipient', level: 'send' }
    let status: number
    if (check === 'notification-verification') {
      const db = { query: stubs.query }
      const service = createNotificationVerificationService({ db, transaction: async fn => fn(db) })
      status = await adminRequest(createAdminNotificationVerificationsRouter({
        service, isEnabled: () => true, isDeliveryEnabled: () => true,
      }), '/notification-verification', 'post', body)
    } else {
      const path = '/dingtalk/work-notification' + (check === 'save' ? '' : '/' + check)
      status = await adminRequest(adminDirectoryRouter(), path, check === 'save' ? 'put' : 'post', {
        ...body, agentId: config.agentId, orgId: 'org-a',
      })
    }
    expect(status).toBe(200)
    expectScope(stubs.token.mock.calls[0]?.[0])
    if (check === 'save') expect(stubs.send).not.toHaveBeenCalled()
    else expectScope(stubs.send.mock.calls[0]?.[2])
  })
})
