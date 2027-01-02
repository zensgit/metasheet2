import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DirectoryConnectionError, DirectorySendFinalizationError } from '../../src/directory/connection-disable'
import { DingTalkBusinessError } from '../../src/integrations/dingtalk/client'
import { notificationTupleFingerprint } from '../../src/integrations/dingtalk/notification-fingerprint'
import { __resetWeComAppAccessTokenCacheForTests } from '../../src/integrations/wecom/client'
import { prepareApprovalNotice } from '../../src/services/approval-personal-channels'
import type { ApprovalNoticeRow } from '../../src/services/approval-personal-policy'

const mocks = vi.hoisted(() => ({
  query: vi.fn(), transaction: vi.fn(), capability: vi.fn(), tuple: vi.fn(),
  fresh: vi.fn(), send: vi.fn(), fetch: vi.fn(),
}))
vi.mock('../../src/db/pg', () => ({ pool: null, query: mocks.query, transaction: mocks.transaction }))
vi.mock('../../src/integrations/integration-capability-resolve-background', () => ({
  resolveEffectiveNotificationCapabilityForBackground: mocks.capability,
}))
vi.mock('../../src/integrations/dingtalk/work-notification-settings', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/integrations/dingtalk/work-notification-settings')>(),
  readDingTalkIntegrationScopedMessageTuple: mocks.tuple,
}))
vi.mock('../../src/integrations/dingtalk/client', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/integrations/dingtalk/client')>(),
  fetchDingTalkAppAccessTokenFresh: mocks.fresh,
  sendDingTalkWorkNotification: mocks.send,
}))

const id = '00000000-0000-4000-8000-000000000001'
const row: ApprovalNoticeRow = {
  id: 'notice', org_id: 'org', instance_id: 'case/(a)?#', instance_version: 1, record_id: 'record',
  recipient_user_id: 'member', assignment_id: 'seat', kind: 'remind', channel: 'dingtalk', attempts: 1,
}
const wecom = { ...row, channel: 'wecom' as const }
const href = 'https://app.example.test/base/approvals/case%2F%28a%29%3F%23'
const refused = { ok: false, retryable: false }
const config = { appKey: 'application', appSecret: 'fixture', agentId: '123', integrationId: id }
const identity = { appKey: config.appKey, corpId: 'corp', appName: 'app', corpName: 'company' }
const fingerprint = notificationTupleFingerprint(config)
if (!fingerprint.ok) throw new Error('bad synthetic tuple')
const hash = fingerprint.value

function fixture() {
  return {
    bindings: [{
      link_id: 'link', account_id: 'account', address_conflict: false, app_conflict: false, connection_id: id, account_corp: 'corp', corp_id: 'corp',
      external_user_id: 'recipient', agent_id: '123',
      identity: {
        ...identity,
        identityVerification: {
          ...identity, appCorpId: 'corp', appCorpName: 'company', checkedBy: 'operator',
          source: 'admin_console', checkedAt: '2026-12-29T00:00:00Z',
        },
      },
    }],
    active: true,
    capability: { effective: true, integrationId: id, provider: 'dingtalk', orgId: 'org', witness: 'revision' },
    evidence: {
      provider: 'dingtalk', bound_tenant: 'corp', bound_app_scope: config.appKey, tuple_fingerprint: hash,
      reached_level: 'send', verified_at: new Date(), invalidated_at: null as Date | null,
    },
    tuple: {
      source: 'integration', config: { ...config }, sourceScope: { orgId: 'org', corpId: 'corp', appKey: config.appKey },
    },
  }
}

let state: ReturnType<typeof fixture>
let inTransaction = false

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mocks.fetch)
  mocks.fetch.mockRejectedValue(new Error('unexpected network'))
  vi.stubEnv('EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'true')
  vi.stubEnv('DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED', 'true')
  vi.stubEnv('USER_NOTIFICATION_PREFERENCES_ENABLED', 'true')
  vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'true')
  vi.stubEnv('APPROVAL_PERSONAL_WECOM_ENABLED', 'true')
  vi.stubEnv('PUBLIC_APP_URL', 'https://app.example.test/base/')
  vi.stubEnv('APP_BASE_URL', 'https://other.example.test/')
  state = fixture()
  mocks.transaction.mockImplementation(async work => {
    inTransaction = true
    try { return await work({ query: mocks.query }) } finally { inTransaction = false }
  })
  mocks.query.mockImplementation(async (sql: string, args: unknown[]) => {
    if (sql.startsWith('SET ')) return { rows: [] }
    if (sql.includes('AS link_id')) {
      expect(sql).toContain('i.org_id = $2')
      expect(sql).toContain("l.link_status = 'linked'")
      expect(sql).toContain('a.is_active AND a.provider = $3')
      expect(sql).toContain("i.provider = $3 AND i.status = 'active'")
      expect(sql).toContain("i.config->'connectionDisabled'")
      expect(sql).toContain("i.config->'enterpriseConnectionDisabled'")
      expect(sql).toContain('LIMIT 2')
      expect(args).toEqual(['member', 'org', expect.stringMatching(/^(dingtalk|wecom)$/)])
      return { rows: state.bindings }
    }
    if (sql.includes('WITH q AS')) {
      expect(args.slice(0, 3)).toEqual([['member'], [id], 'org'])
      const binding = state.bindings[0]
      return { rows: [{
        ...binding, n: 1, proof_id: binding.link_id, requested_user_id: 'member', link_status: 'linked',
        scope_config: { appKey: config.appKey }, org_id: 'org', provider: 'dingtalk',
        account_active: true, account_provider: 'dingtalk', account_corp_id: 'corp',
      }] }
    }
    if (sql.includes('FROM user_orgs uo')) {
      expect(args).toEqual(['org', ['member']])
      return { rows: state.active ? [{ user_id: 'member' }] : [] }
    }
    if (sql.includes('FROM notification_connection_verifications')) return { rows: [state.evidence] }
    throw new Error('unexpected query')
  })
  mocks.capability.mockImplementation(async () => ({ ...state.capability }))
  mocks.tuple.mockImplementation(async () => structuredClone(state.tuple))
  mocks.fresh.mockImplementation(async () => {
    expect(inTransaction).toBe(false)
    return 'token'
  })
  mocks.send.mockResolvedValue({ taskId: 'accepted', raw: { errcode: 0 } })
})

afterEach(() => {
  __resetWeComAppAccessTokenCacheForTests()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function ready(notice: ApprovalNoticeRow) {
  const prepared = await prepareApprovalNotice(notice)
  if (!prepared.ok) throw new Error('expected a prepared notice')
  return prepared.send
}

describe('approval notice prerequisites', () => {
  it.each(['http://app.example.test', 'https://name@app.example.test', 'https://example.test/?token=1',
    'https://example.test/sub/../other', 'https://example.test/./', 'https://example.test/#login', 'https://example.test\\evil', 'not a URL'])('refuses unsafe PUBLIC_APP_URL %s', async base => {
    vi.stubEnv('PUBLIC_APP_URL', base)
    expect(await prepareApprovalNotice(row)).toEqual(refused)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('refuses absent links, traversal and invalid event kinds before any read', async () => {
    expect(await prepareApprovalNotice({ ...row, instance_id: '..' })).toEqual(refused)
    expect(await prepareApprovalNotice({ ...row, kind: 'other' as never })).toEqual(refused)
    vi.stubEnv('PUBLIC_APP_URL', '')
    vi.stubEnv('APP_BASE_URL', '')
    expect(await prepareApprovalNotice(row)).toEqual(refused)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it.each(['metrics', 'Attendance', 'BATCH-TRANSFER'])('does not send a link to the reserved %s page', async instance_id => {
    expect(await prepareApprovalNotice({ ...row, instance_id })).toEqual(refused)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('never redirects an already queued event to the other channel', async () => {
    expect(await prepareApprovalNotice(wecom)).toEqual(refused)
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
    expect(await prepareApprovalNotice(row)).toEqual(refused)
    vi.stubEnv('EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'TRUE')
    expect(await prepareApprovalNotice(wecom)).toEqual(refused)
    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it.each([row, wecom])('requires an unambiguous active corporate recipient for $channel', async notice => {
    if (notice.channel === 'wecom') vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
    for (const address of ['@all', '@ALL', '*', 'one,two', 'one|two', 'one two', 'one\ntwo', '']) {
      state.bindings[0].external_user_id = address
      expect(await prepareApprovalNotice(notice)).toEqual(refused)
    }
    state = fixture()
    state.active = false
    expect(await prepareApprovalNotice(notice)).toEqual(refused)
    state = fixture()
    state.bindings[0].address_conflict = true
    expect(await prepareApprovalNotice(notice)).toEqual(refused)
    state.bindings[0].address_conflict = false
    state.bindings[0].account_corp = 'foreign'
    expect(await prepareApprovalNotice(notice)).toEqual(refused)
    state = fixture()
    state.bindings.push({ ...state.bindings[0], connection_id: 'another' })
    expect(await prepareApprovalNotice(notice)).toEqual(refused)
    state.bindings = []
    expect(await prepareApprovalNotice(notice)).toEqual(refused)
    expect(mocks.fresh).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
})

describe('DingTalk approval notices', () => {
  it('checks the event tenant, active recipient and verified credentials twice around token retrieval and sends once', async () => {
    const send = await ready(row)
    expect(mocks.transaction).toHaveBeenCalledTimes(2)
    expect(mocks.capability.mock.calls).toEqual(Array(2).fill([{ query: mocks.query }, { integrationId: id, eventOrgId: 'org' }]))
    expect(mocks.tuple.mock.calls).toEqual(Array(2).fill([id, { query: mocks.query }]))
    expect(mocks.fresh).toHaveBeenCalledOnce()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(await Promise.all([send(), send()])).toEqual(['sent', 'sent'])
    expect(mocks.send).toHaveBeenCalledOnce()
    expect(mocks.send).toHaveBeenCalledWith('token', {
      userIds: ['recipient'], title: '审批催办', content: `你有一项审批待处理。\n\n[查看审批](${href})`,
    }, expect.objectContaining(config), expect.objectContaining({ logUpstreamMessage: false, fetchFn: expect.any(Function) }))
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it.each(['approved', 'rejected', 'revoked', 'cancelled'] as const)('uses fixed %s text with the fallback login-protected route', async kind => {
    vi.stubEnv('PUBLIC_APP_URL', '')
    const send = await ready({ ...row, kind, instance_id: 'case', assignment_id: null })
    expect(await send()).toBe('sent')
    const status = { approved: '通过', rejected: '驳回', revoked: '撤回', cancelled: '取消' }[kind]
    expect(mocks.send.mock.calls[0][1]).toEqual({
      userIds: ['recipient'], title: '审批结果',
      content: `你发起的审批已${status}。\n\n[查看审批](https://other.example.test/approvals/case)`,
    })
  })

  it.each([
    ['app used in another tenant', () => { state.bindings[0].app_conflict = true }],
    ['token-only evidence', () => { state.evidence.reached_level = 'token' }],
    ['foreign organization', () => { state.capability.orgId = 'foreign' }],
    ['wrong provider', () => { state.capability.provider = 'wecom' }],
    ['capability disabled', () => { state.capability.effective = false }],
    ['mismatched owner', () => { state.bindings[0].identity.identityVerification.appCorpId = 'foreign' }],
    ['unverified owner', () => { state.bindings[0].identity.identityVerification.source = 'other' }],
    ['global credentials', () => { state.tuple.source = 'env_override' }],
    ['changed credentials', () => { state.tuple.config.appSecret = 'other' }],
    ['foreign tuple', () => { state.tuple.sourceScope.orgId = 'foreign' }],
    ['stale verification', () => { state.evidence.verified_at = new Date(0) }],
    ['revoked verification', () => { state.evidence.invalidated_at = new Date() }],
  ] as const)('refuses %s before token retrieval', async (_name, mutate) => {
    mutate()
    expect(await prepareApprovalNotice(row)).toEqual(refused)
    expect(mocks.fresh).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['changed capability', () => { state.capability.witness = 'new' }],
    ['new address', () => { state.bindings[0].external_user_id = 'other' }],
    ['relinked account', () => { state.bindings[0].account_id = 'other' }],
    ['suspended user', () => { state.active = false }],
    ['lost evidence', () => { state.evidence.invalidated_at = new Date() }],
  ] as const)('refuses %s during token retrieval', async (_name, mutate) => {
    mocks.fresh.mockImplementationOnce(async () => { mutate(); return 'token' })
    expect(await prepareApprovalNotice(row)).toEqual(refused)
    expect(mocks.fresh).toHaveBeenCalledOnce()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('aborts an unreadable authority transaction and only retries before the fence', async () => {
    mocks.capability.mockResolvedValueOnce({ effective: false, reason: 'read_failed' })
    expect(await prepareApprovalNotice(row)).toEqual({ ok: false, retryable: true })
    expect(mocks.transaction.mock.results[0]).toEqual({ type: 'throw', value: new Error('notification_capability_read_failed') })
    mocks.fresh.mockRejectedValueOnce(new Error('secret-provider-text'))
    expect(await prepareApprovalNotice(row)).toEqual({ ok: false, retryable: true })
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('distinguishes a local stop before sending from an uncertain completion', async () => {
    mocks.send.mockRejectedValueOnce(new DirectoryConnectionError('DIRECTORY_CONNECTION_DISABLED', 409))
      .mockRejectedValueOnce(new DirectorySendFinalizationError())
    expect(await (await ready(row))()).toBe('ineligible')
    expect(await (await ready(row))()).toBe('outcome_unknown')
  })

  it('rechecks the switch and conservatively classifies missing task IDs and unclassified errors', async () => {
    const stopped = await ready(row)
    vi.stubEnv('EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'false')
    expect(await stopped()).toBe('failed')
    expect(mocks.send).not.toHaveBeenCalled()
    vi.stubEnv('EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'true')
    mocks.send.mockResolvedValueOnce({ raw: {} })
      .mockRejectedValueOnce(new Error('secret-provider-text'))
      .mockRejectedValueOnce(new DingTalkBusinessError('secret-provider-text', { errcode: 40003 }))
    for (const expected of ['outcome_unknown', 'outcome_unknown', 'failed']) {
      expect(await (await ready(row))()).toBe(expected)
    }
    expect(mocks.send).toHaveBeenCalledTimes(3)
  })
})

const agent = { errcode: 0, agentid: 123, close: 0, allow_userinfos: { user: [] }, allow_partys: { partyid: [] }, allow_tags: { tagid: [] } }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('WeCom self-built application', () => {
  beforeEach(() => {
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
    vi.stubEnv('WECOM_CORP_ID', 'corp')
    vi.stubEnv('WECOM_AGENT_ID', '123')
    vi.stubEnv('WECOM_CORP_SECRET', 'synthetic')
    vi.stubEnv('WECOM_BASE_URL', '')
    mocks.fetch.mockResolvedValueOnce(json({ errcode: 0, access_token: 'token', expires_in: 7200 }))
  })

  it.each([undefined, '0', 'bad', null])('refuses unproven token or agent success (%s)', async errcode => {
    mocks.fetch.mockReset()
    mocks.fetch.mockResolvedValueOnce(json({ errcode, access_token: 'token', expires_in: 7200 })).mockResolvedValueOnce(json(agent))
    expect((await prepareApprovalNotice(wecom)).ok).toBe(false)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    mocks.fetch.mockReset()
    mocks.fetch.mockResolvedValueOnce(json({ errcode: 0, access_token: 'token', expires_in: 7200 }))
      .mockResolvedValueOnce(json({ ...agent, errcode }))
    expect((await prepareApprovalNotice(wecom)).ok).toBe(false)
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
  })

  it('sends exactly one card to the same corporate user, forbidding redirects', async () => {
    mocks.fetch.mockResolvedValueOnce(json(agent)).mockResolvedValueOnce(json({ errcode: 0, msgid: 'message' }))
    const send = await ready(wecom)
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(await Promise.all([send(), send()])).toEqual(['sent', 'sent'])
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
    for (const [, init] of mocks.fetch.mock.calls) expect(init.redirect).toBe('error')
    expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toEqual({
      touser: 'recipient', agentid: 123, msgtype: 'textcard',
      textcard: { title: '审批催办', description: '你有一项审批待处理。', url: href, btntxt: '查看审批' },
    })
    expect(mocks.capability).not.toHaveBeenCalled()
    expect(mocks.fresh).not.toHaveBeenCalled()
  })

  it.each([['WECOM_CORP_ID', 'elsewhere'], ['WECOM_AGENT_ID', '456'], ['WECOM_AGENT_ID', ''], ['WECOM_BASE_URL', 'https://other.example.test']])(
    'refuses incompatible %s before any request', async (key, value) => {
      vi.stubEnv(key, value)
      expect(await prepareApprovalNotice(wecom)).toEqual(refused)
      expect(mocks.fetch).not.toHaveBeenCalled()
    },
  )

  it.each([{ close: 1 }, { customized_publish_status: 0 }, { agentid: 456 }])('refuses the wrong application %j', async changes => {
    mocks.fetch.mockResolvedValueOnce(json({ ...agent, ...changes }))
    expect(await prepareApprovalNotice(wecom)).toEqual(refused)
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['rebound member', () => { state.bindings[0].link_id = 'changed' }],
    ['changed application', () => { state.bindings[0].agent_id = '456' }],
    ['rotated credentials', () => { vi.stubEnv('WECOM_CORP_SECRET', 'rotated') }],
    ['lost membership', () => { state.active = false }],
  ] as const)('rejects %s while fetching app details', async (_name, mutate) => {
    mocks.fetch.mockImplementationOnce(async () => { mutate(); return json(agent) })
    expect(await prepareApprovalNotice(wecom)).toEqual(refused)
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    [{ msgid: 'fake' }, 200, 'outcome_unknown'],
    [{ errcode: 0 }, 200, 'outcome_unknown'],
    [{ errcode: 0, msgid: 'fake', invaliduser: 'recipient' }, 200, 'failed'],
    [{ errcode: 0, msgid: 'fake', unlicenseduser: 'recipient' }, 200, 'failed'],
    [{ errcode: 42001 }, 200, 'failed'],
    [{ errmsg: 'secret-provider-text' }, 401, 'failed'],
    [{ errmsg: 'secret-provider-text' }, 503, 'outcome_unknown'],
  ] as const)('never retries ambiguous or rejected replies (%j, %i)', async (body, status, expected) => {
    mocks.fetch.mockResolvedValueOnce(json(agent)).mockResolvedValueOnce(json(body, status))
    const send = await ready(wecom)
    expect(await send()).toBe(expected)
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
  })

  it('does not replay a send after a network failure', async () => {
    mocks.fetch.mockResolvedValueOnce(json(agent)).mockRejectedValueOnce(new Error('secret-provider-text'))
    const send = await ready(wecom)
    expect(await send()).toBe('outcome_unknown')
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
  })
})
