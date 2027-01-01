import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Logger } from '../../src/core/logger'
import { DingTalkAttendanceDeliveryChannel } from '../../src/services/AttendanceNotificationDeliveryWorker'
import {
  __resetDingTalkAppAccessTokenCacheForTests,
  fetchDingTalkAppAccessToken,
  sendDingTalkWorkNotification,
} from '../../src/integrations/dingtalk/client'
import {
  getDingTalkWorkNotificationRuntimeStatusFromStore,
  readDingTalkIntegrationScopedMessageTuple,
  readDingTalkMessageConfigFromRuntime,
  testDingTalkWorkNotificationAgentId,
} from '../../src/integrations/dingtalk/work-notification-settings'
import { verifyDingTalkWorkNotificationIntegration } from '../../src/integrations/dingtalk/work-notification-verify'

const { query, mode } = vi.hoisted(() => ({ query: vi.fn(), mode: { strict: true } }))
vi.mock('../../src/db/pg', () => ({
  query, transaction: (fn: (client: { query: typeof query }) => Promise<unknown>) => fn({ query }),
}))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

function integration(org: string, n: number) {
  return {
    id: `00000000-0000-4000-8000-00000000000${n}`, name: 'Synthetic', org_id: org, corp_id: `corp-${org}`,
    status: 'active', config: { appKey: `application-${n}`, appSecret: `synthetic-${n}`, workNotificationAgentId: String(n) },
  }
}
const a = integration('a', 1)
const b = integration('b', 2)
const peer = integration('b', 3)
const delivery = {
  id: 'delivery', orgId: 'b', recipientUserId: 'user', recipientRole: 'employee',
  sourceType: 'reminder', sourceKey: 'reminder', sourceId: null, channel: 'dingtalk', payload: {},
}
const message = { title: 'Title', content: 'Message', userIds: ['recipient'] }
const requests: string[] = []
const sent: Array<{ recipient: string; ownAgent: boolean }> = []
let registered: typeof a[]
let bound: boolean
let active: boolean
let disabled: string | undefined

beforeEach(() => {
  mode.strict = true
  registered = [a, b, peer]
  active = bound = true
  disabled = undefined
  requests.length = sent.length = 0
  __resetDingTalkAppAccessTokenCacheForTests()
  vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'true')
  vi.stubEnv('DINGTALK_APP_KEY', a.config.appKey)
  vi.stubEnv('DINGTALK_APP_SECRET', a.config.appSecret)
  vi.stubEnv('DINGTALK_AGENT_ID', a.config.workNotificationAgentId)
  vi.stubEnv('ATTENDANCE_NOTIFICATION_DEEP_LINK_ENABLED', 'false')
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/gettoken')) {
      const app = registered.find(row => row.config.appKey === url.searchParams.get('appkey')
        && row.config.appSecret === url.searchParams.get('appsecret'))
      requests.push(app?.org_id ?? 'other')
      return Response.json({ errcode: 0, access_token: `issued-${requests.length}` })
    }
    const body = JSON.parse(String(init?.body))
    sent.push({ recipient: body.userid_list, ownAgent: String(body.agent_id) === b.config.workNotificationAgentId })
    return Response.json({ errcode: 0, task_id: 1 })
  })
  query.mockReset().mockImplementation(async (sql: string, params: unknown[] = []) => {
    const live = (!sql.includes('org_directory_sources') || bound) && (!sql.includes('JOIN orgs') || active)
    if (sql.includes('FROM directory_account_links')) {
      const row = registered.find(r => r.org_id === params[1])
      return { rows: row && live ? [{ integration_id: row.id, external_user_id: 'recipient-b' }] : [] }
    }
    if (sql.includes('org_has_active_integration')) return { rows: [{ org_has_active_integration: false }] }
    if (sql.includes('OR id = $2::uuid')) {
      return { rows: registered.filter(r => r.config.appKey === params[0] || r.id === params[1]) }
    }
    if (sql.includes('AS disabled')) return { rows: [{ disabled: params[0] === disabled }] }
    if (sql.includes('FOR SHARE')) {
      return { rows: registered.filter(r => live && r.id === params[1] && r.config.appKey === params[0]
        && (!sql.includes('org_directory_sources') || r.org_id === params[2])) }
    }
    if (sql.includes('FROM directory_integrations') && sql.includes('updated_at')) {
      const row = registered.find(r => (!params[0] || params[0] === 'dingtalk' || r.id === params[0])
        && (!sql.includes('org_directory_sources') || !params[1] || r.org_id === params[1]))
      return { rows: row && live ? [row] : [] }
    }
    return { rows: [] }
  })
})
// The fetch stand-in stays installed between the tests: work that outlives a failed test must not find the real one.
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  __resetDingTalkAppAccessTokenCacheForTests()
})

function send(row: typeof b, orgId?: string) {
  const config = { ...row.config, agentId: row.config.workNotificationAgentId, orgId, integrationId: row.id }
  return sendDingTalkWorkNotification('issued', message, config)
}

describe('DingTalk outbound organization', () => {
  it('delivers an attendance object with its own application and linked account even with an environment override', async () => {
    vi.stubEnv('DINGTALK_APP_KEY', b.config.appKey)
    expect(await new DingTalkAttendanceDeliveryChannel().send(delivery)).toEqual({ ok: true })
    expect(requests).toEqual(['b'])
    expect(sent).toEqual([{ recipient: 'recipient-b', ownAgent: true }])
  })

  it('does not substitute another organization or the environment when the object has no integration', async () => {
    registered = [a]
    await expect(readDingTalkMessageConfigFromRuntime(undefined, { orgId: 'b' })).rejects.toMatchObject({ code: 'integration_not_found' })
    expect(await new DingTalkAttendanceDeliveryChannel().send(delivery)).toMatchObject({ ok: false, error: 'dingtalk_org_integration_inactive' })
    expect([requests, sent]).toEqual([[], []])
  })

  it('treats a foreign named integration like an absent one, including for administrative verification', async () => {
    const input = { integrationId: a.id, orgId: 'b', recipientUserId: 'recipient', level: 'send' }
    expect(await verifyDingTalkWorkNotificationIntegration(input)).toMatchObject({
      passed: false, failure: { code: 'integration_not_found' }, notification: { attempted: false },
    })
    await expect(testDingTalkWorkNotificationAgentId(input)).rejects.toThrow('not found')
    await expect(readDingTalkMessageConfigFromRuntime(a.id, { orgId: 'b' })).rejects.toMatchObject({ code: 'integration_not_found' })
    expect([requests, sent]).toEqual([[], []])
  })

  it('uses the stored application for an administrative test and reports only its configuration', async () => {
    const input = { integrationId: b.id, orgId: 'b', recipientUserId: 'recipient' }
    expect(await testDingTalkWorkNotificationAgentId(input)).toMatchObject({ notificationSent: true, credentialResolution: 'integration' })
    expect(requests).toEqual(['b'])
    expect(sent).toEqual([{ recipient: 'recipient', ownAgent: true }])
    expect(await getDingTalkWorkNotificationRuntimeStatusFromStore(b.id, 'b')).toMatchObject({ source: 'directory_integration' })
    expect(await getDingTalkWorkNotificationRuntimeStatusFromStore(undefined, 'missing')).toMatchObject({ available: false, integration: null })
  })

  it('refuses an unscoped caller even with a named integration', async () => {
    await expect(readDingTalkMessageConfigFromRuntime(b.id)).rejects.toMatchObject({ code: 'integration_not_found' })
    await expect(send(b)).rejects.toMatchObject({ code: 'DIRECTORY_CONNECTION_SCOPE_REQUIRED' })
    expect([requests, sent]).toEqual([[], []])
  })

  it('finds no settings when neither a connection nor an organization is named', async () => {
    expect(await readDingTalkIntegrationScopedMessageTuple(b.id, { query })).toMatchObject({ sourceScope: { orgId: 'b' } })
    query.mockClear()
    for (const orgId of [undefined, ' ']) {
      await expect(readDingTalkIntegrationScopedMessageTuple('', { query }, orgId)).rejects.toMatchObject({ code: 'integration_not_found' })
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('checks the enterprise binding and organization again at send time', async () => {
    const config = await readDingTalkMessageConfigFromRuntime(b.id, { orgId: 'b' })
    bound = false
    await expect(sendDingTalkWorkNotification('issued', message, config)).rejects.toMatchObject({ code: 'DIRECTORY_CONNECTION_SCOPE_REQUIRED' })
    bound = true
    active = false
    await expect(sendDingTalkWorkNotification('issued', message, config)).rejects.toMatchObject({ code: 'DIRECTORY_CONNECTION_SCOPE_REQUIRED' })
    expect(sent).toHaveLength(0)
  })

  it('retains the individual connection stop inside a bound enterprise and refuses a foreign peer', async () => {
    disabled = b.id
    await expect(send(b, 'b')).rejects.toMatchObject({ code: 'DIRECTORY_CONNECTION_DISABLED' })
    await expect(send(peer, 'b')).resolves.toMatchObject({ taskId: '1' })
    await expect(send(peer, 'a')).rejects.toMatchObject({ code: 'DIRECTORY_CONNECTION_SCOPE_REQUIRED' })
    expect(sent).toHaveLength(1)
  })

  it('names no credential when the provider refuses the token or the message', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    vi.stubGlobal('fetch', async () => Response.json({ errcode: 40001, errmsg: 'refused' }, { status: 400 }))
    const config = await readDingTalkMessageConfigFromRuntime(b.id, { orgId: 'b' })
    for (const operation of [() => fetchDingTalkAppAccessToken(config), () => send(b, 'b')]) {
      const failure = await operation().then(() => null, error => error)
      expect(failure?.statusCode).toBe(400)
      expect(JSON.stringify([failure, failure.message, failure.stack, warn.mock.calls]).includes(b.config.appSecret)).toBe(false)
    }
    expect(warn).toHaveBeenCalled()
  })

  it('refuses unregistered applications even if no connection was stopped', async () => {
    registered = []
    await expect(sendDingTalkWorkNotification('issued', message, { ...b.config, agentId: '2', orgId: 'b' }))
      .rejects.toBeInstanceOf(Error)
    expect(sent).toHaveLength(0)
  })

  it('isolates cached and concurrent token requests by secret', async () => {
    const rotated = { ...b.config, appSecret: 'rotated' }
    const [first, second] = await Promise.all([fetchDingTalkAppAccessToken(b.config), fetchDingTalkAppAccessToken(rotated)])
    expect(first !== second).toBe(true)
    await fetchDingTalkAppAccessToken(rotated)
    await fetchDingTalkAppAccessToken(b.config)
    expect(requests).toHaveLength(2)
  })

  it('keeps the environment-first choice and shared cache only in compatibility mode', async () => {
    vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'false')
    const strict = await readDingTalkMessageConfigFromRuntime(b.id, { orgId: 'b' })
    expect(strict.appKey === b.config.appKey).toBe(true)
    mode.strict = false
    query.mockClear()
    const config = await readDingTalkMessageConfigFromRuntime(b.id)
    expect(config.appKey === a.config.appKey).toBe(true)
    expect(query).not.toHaveBeenCalled()
    await fetchDingTalkAppAccessToken(config)
    await fetchDingTalkAppAccessToken({ ...config, appSecret: 'rotated' })
    expect(requests).toEqual(['a'])
    vi.stubEnv('DINGTALK_APP_KEY', '')
    vi.stubEnv('DINGTALK_CLIENT_ID', '')
    expect((await readDingTalkMessageConfigFromRuntime()).appKey === a.config.appKey).toBe(true)
    expect(query.mock.calls[0][0]).toContain('ORDER BY CASE WHEN status')
  })
})
