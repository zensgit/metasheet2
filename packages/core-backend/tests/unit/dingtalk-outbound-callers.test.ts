import type { Request, Response as HttpResponse, Router } from 'express'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { deliverDirectoryInactiveLinkedAlert, deliverDirectorySyncFailureAlert } from '../../src/directory/directory-sync-alert-delivery'
import { ApprovalBreachDingTalkChannel } from '../../src/services/breach-channels/dingtalk-channel'
import { DingTalkTodoMirrorWorker, type TodoMirrorRow } from '../../src/services/dingtalk-todo-mirror-worker'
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

  function approvalMirror(status: 'sending' | 'completing', approval: 'owned' | 'foreign' | 'replaced' = 'owned') {
    const templateId = '02222222-2222-4222-8222-222222222222'
    const mirror = {
      id: 'mirror', org_id: orgId, instance_id: 'approval', template_id: templateId, request_no: 'STALE',
      node_key: 'review', entry_epoch: 1, recipient_user_id: 'member', source_key: 'seat', status, attempt_count: 1,
      recipient_union_id: status === 'completing' ? 'recipient' : null,
      integration_id: status === 'completing' ? integrationId : null,
      dingtalk_task_id: status === 'completing' ? 'task' : null,
    } satisfies TodoMirrorRow
    const readConfig = vi.fn(async () => ({ ...config, ...identity }))
    const resolveOperatorUnionId = vi.fn(async () => 'operator')
    const todo = vi.fn().mockResolvedValue({ taskId: 'task', raw: {} })
    const terminal = vi.fn()
    const worker = new DingTalkTodoMirrorWorker({
      query: async <T>(sql: string, params: unknown[] = []) => {
        const result = (rows: unknown[], rowCount = rows.length) => ({ rows: rows as T[], rowCount })
        if (sql.includes('WITH claim AS')) return result([mirror])
        if (sql.includes('LEFT JOIN approval_templates')) {
          expect(params).toEqual([mirror.instance_id, orgId])
          expect(sql).toContain('i.org_id = $2')
          expect(sql).toContain('t.org_id = i.org_id')
          return result(approval === 'foreign' ? [] : [{
            templateId: approval === 'replaced' ? '03333333-3333-4333-8333-333333333333' : templateId,
            templateName: 'Local template', requestNo: 'LOCAL-REQUEST',
          }])
        }
        if (sql.includes('FROM user_orgs')) {
          expect(params).toEqual([mirror.recipient_user_id, orgId])
          return result([{}])
        }
        if (sql.includes('FROM directory_account_links')) {
          expect(params).toEqual([mirror.recipient_user_id, orgId])
          return result([{ integration_id: integrationId, union_id: 'recipient' }])
        }
        if (sql.includes('AS seat_live')) return result([{ seat_live: true }])
        if (sql.includes('UPDATE dingtalk_todo_mirrors')) {
          if (sql.includes('SET status = $5')) terminal(...params.slice(4))
          return result([], 1)
        }
        throw new Error('Unexpected mirror query')
      },
      resolveOperatorUnionId, readConfig, createTodoTask: todo, completeTodoTask: todo,
    })
    return { worker, readConfig, resolveOperatorUnionId, todo, terminal }
  }

  it.each(['sending', 'completing'] as const)('uses the approval mirror row for %s', async (status) => {
    const { worker, readConfig, resolveOperatorUnionId, todo } = approvalMirror(status)
    const result = await worker.runBatch()
    expect(result).toMatchObject({ claimed: 1, [status === 'sending' ? 'created' : 'completed']: 1 })
    expect(resolveOperatorUnionId).toHaveBeenCalledWith(integrationId, orgId)
    expect(readConfig).toHaveBeenCalledWith(integrationId, { orgId })
    expect(stubs.token).toHaveBeenCalledTimes(1)
    expectScope(stubs.token.mock.calls[0]?.[0])
    expect(todo).toHaveBeenCalledTimes(1)
    expectScope(todo.mock.calls[0]?.[3])
    if (status === 'sending') {
      expect(todo.mock.calls[0][2]).toMatchObject({
        executorUnionIds: ['recipient'], subject: expect.stringContaining('Local template LOCAL-REQUEST'),
      })
    } else {
      expect(todo.mock.calls[0][2]).toBe('task')
    }
  })

  it.each([
    ['sending', 'foreign'], ['completing', 'foreign'],
    ['sending', 'replaced'], ['completing', 'replaced'],
  ] as const)('skips %s before reading credentials when the approval is %s', async (status, approval) => {
    const { worker, readConfig, resolveOperatorUnionId, todo, terminal } = approvalMirror(status, approval)
    expect(await worker.runBatch()).toMatchObject({ claimed: 1, skipped: 1, created: 0, completed: 0 })
    expect(terminal).toHaveBeenCalledWith('skipped', 'todo_approval_unavailable', false)
    expect(resolveOperatorUnionId).not.toHaveBeenCalled()
    expect(readConfig).not.toHaveBeenCalled()
    expect(stubs.token).not.toHaveBeenCalled()
    expect(todo).not.toHaveBeenCalled()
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
