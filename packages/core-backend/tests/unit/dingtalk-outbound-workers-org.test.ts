import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { NotificationServiceImpl } from '../../src/services/NotificationService'
import { DingTalkInteractiveCardStreamWorker } from '../../src/integrations/dingtalk/interactive-card-stream'
import { executeDingTalkApprovalCardCallback } from '../../src/integrations/dingtalk/interactive-card-callback'
import { __resetDingTalkAppAccessTokenCacheForTests } from '../../src/integrations/dingtalk/client'

const state = vi.hoisted(() => ({ strict: true, query: vi.fn() }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => state.strict,
}))
vi.mock('../../src/db/pg', () => ({ query: state.query }))
vi.mock('../../src/directory/connection-disable', () => ({
  withDingTalkConnectionOperation: (_key: string, perform: () => Promise<unknown>) => perform(),
}))

// The fetch stand-ins stay installed between the tests: work that outlives a failed test must not find the real one.
afterEach(() => {
  state.strict = true
  state.query.mockReset()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  __resetDingTalkAppAccessTokenCacheForTests()
})

it('cancels a scheduled robot notification without an organization-owned destination', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn(async () => Response.json({ errcode: 0 }))
  vi.stubGlobal('fetch', fetch)
  const service = new NotificationServiceImpl()
  const delivered = vi.fn()
  service.on('notification:scheduled:sent', delivered)
  const send = () => service.send({
    channel: 'dingtalk', subject: 'Reminder', content: 'Due today', recipients: [{ type: 'group', id: 'group' }],
    metadata: { orgId: 'org-b' }, scheduledAt: new Date(Date.now() + 1_000),
  })

  expect((await send()).status).toBe('pending')
  await vi.advanceTimersByTimeAsync(1_000)
  expect(fetch).not.toHaveBeenCalled()
  expect(delivered.mock.calls[0][0].result).toMatchObject({ status: 'cancelled', metadata: { reason: 'recipients_not_bound' } })

  state.strict = false
  await send()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(delivered.mock.calls[1][0].result.status).toBe('sent')
})

it.each(['a matching integration', 'a missing approval', 'a moved recipient', 'a foreign integration', 'a different Stream connection', 'a different Stream application'])(
  'uses only the approval organization for a Stream card update with %s',
  async (scenario) => {
    const deliveryId = randomUUID()
    const integrationId = randomUUID()
    const appKey = randomUUID()
    const appSecret = randomUUID()
    vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'true')
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_STREAM_ENABLED', 'true')
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_STREAM_INTEGRATION_ID', scenario === 'a different Stream connection' ? randomUUID() : integrationId)
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_CLIENT_ID', scenario === 'a different Stream application' ? randomUUID() : appKey)
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_CLIENT_SECRET', randomUUID())
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_TEMPLATE_ID', 'card')
    state.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('approval_instances') && sql.includes('dingtalk_approval_card_deliveries')) {
        const member = scenario !== 'a moved recipient' || !(sql.includes('user_orgs') && sql.includes('recipient_user_id'))
        const found = scenario !== 'a missing approval' && member && params.includes(deliveryId) && params.includes(integrationId)
        return { rows: found ? [{ org_id: 'org-b' }] : [] }
      }
      if (sql.includes('directory_integrations')) {
        const org = scenario === 'a foreign integration' ? 'org-a' : 'org-b'
        const row = { id: integrationId, org_id: org, corp_id: 'corp', status: 'active', config: { appKey, appSecret, workNotificationAgentId: '1' } }
        return { rows: params.includes(org) && params.includes(integrationId) ? [row] : [] }
      }
      throw new Error('unexpected card update query')
    })
    const requests: string[] = []
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const url = new URL(input)
      if (url.pathname === '/gettoken') {
        requests.push(url.searchParams.get('appsecret') === appSecret ? 'stored' : 'other')
        return Response.json({ errcode: 0, access_token: randomUUID(), expires_in: 7200 })
      }
      requests.push(init.method === 'PUT' && JSON.parse(String(init.body)).outTrackId === deliveryId ? 'updated' : 'unexpected')
      return Response.json({ success: true })
    })

    const worker = new DingTalkInteractiveCardStreamWorker({
      clientFactory: (_config, handlers) => ({
        start: () => handlers.onEvent({ payload: { outTrackId: deliveryId, action: 'approve', userId: 'user', corpId: 'corp' } }),
        close: async () => {},
      }),
      callbackExecutor: payload => executeDingTalkApprovalCardCallback({
        query: async sql => {
          if (sql.includes('dingtalk_approval_card_deliveries')) return { rows: [{ id: deliveryId, integration_id: integrationId }] }
          if (sql.includes('SELECT corp_id')) return { rows: [{ corp_id: 'corp' }] }
          return { rows: [] }
        },
        approvals: { dispatchAction: vi.fn() },
      }, payload),
    })
    expect(await worker.initialize()).toEqual({ state: 'active' })
    await worker.shutdown()
    expect(requests).toEqual(scenario === 'a matching integration' ? ['stored', 'updated'] : [])
  },
)
