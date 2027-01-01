import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../src/integration/events/event-bus'
import { __resetDingTalkAppAccessTokenCacheForTests } from '../../src/integrations/dingtalk/client'
import {
  insertBatchNotification, resolveBatchRecipients, sendBatchDingTalk, sendBatchDingTalkGroup,
} from '../../src/multitable/automation-batch-channels'
import { DINGTALK_PERSON_RECIPIENT_STATUS_SQL } from '../../src/multitable/dingtalk-person-recipient-status'
import { evaluateWebhookOwnerSheetAccess } from '../../src/multitable/webhook-delivery-authority'

vi.mock('../../src/multitable/webhook-delivery-authority', () => ({
  evaluateWebhookOwnerSheetAccess: vi.fn(async () => ({ ok: true })),
}))
vi.mock('../../src/multitable/permission-service', () => ({
  loadSheetMemberUserIdSet: vi.fn(async () => new Set(['one'])),
}))
// Exercise the real send-tier classification with synthetic fetch responses and no database.
vi.mock('../../src/directory/connection-disable', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/directory/connection-disable')>(),
  withDingTalkConnectionOperation: (_key: string, perform: () => Promise<unknown>) => perform(),
}))

const audience = {
  ruleId: 'rule',
  sheetId: 'sheet',
  createdBy: 'author',
  type: 'send_dingtalk_person_message',
  config: {
    userIds: ['all'],
    memberGroupIds: ['everyone'],
    userIdFieldPaths: ['record.assignee', 'watcher'],
    memberGroupIdFieldPath: 'record.group',
  },
  rows: [
    { id: 'r1', data: { assignee: [{ userId: 'one' }], watcher: 'all', group: { subjectId: 'first' } } },
    { id: 'r2', data: { assignee: 'two', watcher: 'inactive', group: ['second'] } },
  ],
}

beforeEach(() => {
  vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'false')
  __resetDingTalkAppAccessTokenCacheForTests()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  __resetDingTalkAppAccessTokenCacheForTests()
})

describe('合并多行的接收范围', () => {
  it('checks current creator authority before reading recipients', async () => {
    vi.mocked(evaluateWebhookOwnerSheetAccess).mockResolvedValueOnce({ ok: false, reason: 'automation_not_manageable' })
    const query = vi.fn()
    expect(await resolveBatchRecipients(query, audience)).toEqual({ ok: false, reason: 'creator_unauthorized' })
    expect(evaluateWebhookOwnerSheetAccess).toHaveBeenCalledWith(query, 'author', 'sheet', {
      requireManageAutomation: true, refuseHiddenSheet: true,
    })
    expect(query).not.toHaveBeenCalled()
  })

  it('rejects the entire inbox audience when one user leaves the roster', async () => {
    const input = { ...audience, type: 'send_notification', config: { userIds: ['one', ' outsider '] } }
    expect(await resolveBatchRecipients(vi.fn(), input)).toEqual({ ok: false, reason: 'recipient_not_authorized' })
    input.config.userIds = [' one ', 'one']
    expect(await resolveBatchRecipients(vi.fn(), input)).toEqual({
      ok: true, recipients: [{ userId: 'one', recordIds: ['r1', 'r2'] }],
    })
  })

  it('resolves each robot once with the creator’s authority and assigns only matching records', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [
      { id: 'shared', enabled: true }, { id: 'red', enabled: true }, { id: 'disabled', enabled: false },
    ] })
    const result = await resolveBatchRecipients(query, {
      ...audience,
      type: 'send_dingtalk_group_message',
      config: { destinationId: ' shared ', destinationIds: ['shared'], destinationIdFieldPaths: ['record.robots'] },
      rows: [
        { id: 'r1', data: { robots: [{ destinationId: 'red' }, 'shared', 'red'] } },
        { id: 'r2', data: { robots: 'disabled, foreign' } },
      ],
    })
    expect(query).toHaveBeenCalledTimes(1)
    const [sql, params] = query.mock.calls[0]
    expect(params).toEqual([['shared', 'red', 'disabled', 'foreign'], 'sheet', 'author'])
    for (const clause of ['sheet_id = $2', 'org_id IS NULL AND created_by = $3', 'uo.org_id = dg.org_id',
      'uo.is_active = true', 'u.is_active = true', 'user_home_org']) expect(sql).toContain(clause)
    expect(result).toEqual({ ok: true, recipients: [
      { userId: 'shared', recordIds: ['r1', 'r2'], group: { id: 'shared', enabled: true } },
      { userId: 'red', recordIds: ['r1'], group: { id: 'red', enabled: true } },
      { userId: 'disabled', recordIds: [], failureReason: 'dingtalk_refused' },
      { userId: 'foreign', recordIds: [], failureReason: 'dingtalk_refused' },
    ] })
  })

  it('does not broaden a group selection when a referenced member group disappears', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: 'everyone' }, { id: 'first' }] })
    expect(await resolveBatchRecipients(query, audience)).toEqual({ ok: false, reason: 'member_group_missing' })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('partitions group memberships and person fields, deduplicates overlaps and keeps unreachable users visible', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM platform_member_groups ')) return { rows: ['everyone', 'first', 'second'].map((id) => ({ id })) }
      if (sql.includes('FROM platform_member_group_members')) return { rows: [
        { group_id: 'everyone', local_user_id: 'shared' },
        { group_id: 'first', local_user_id: 'one' },
        { group_id: 'first', local_user_id: 'reviewer' },
        { group_id: 'second', local_user_id: 'two' },
      ] }
      expect(sql).toBe(DINGTALK_PERSON_RECIPIENT_STATUS_SQL)
      return { rows: ['one', 'two', 'reviewer', 'shared', 'all', 'inactive'].map((userId) => ({
        local_user_id: userId, local_user_active: userId !== 'inactive',
        dingtalk_user_id: `dt-${userId}`, integration_id: userId === 'two' ? 'b' : 'a',
      })) }
    })
    const result = await resolveBatchRecipients(query, audience)
    if (result.ok === false) throw new Error(result.reason)
    expect(query).toHaveBeenCalledTimes(3)
    const byUser = Object.fromEntries(result.recipients.map((entry) => [entry.userId, entry]))
    expect(byUser).toMatchObject({
      all: { recordIds: ['r1', 'r2'] },
      shared: { recordIds: ['r1', 'r2'] },
      one: { recordIds: ['r1'], binding: { integrationId: 'a' } },
      two: { recordIds: ['r2'], binding: { integrationId: 'b' } },
      reviewer: { recordIds: ['r1'] },
      inactive: { recordIds: ['r2'], skipReason: 'dingtalk_not_linked' },
    })
    expect(byUser.inactive.binding).toBeUndefined()
  })

  it('defers realtime emission to the caller and suppresses the event on an idempotent conflict', async () => {
    const bus = new EventBus()
    const emit = vi.spyOn(bus, 'emit')
    const input = { batchId: 'b1', userId: 'one', sheetId: 'sheet', createdBy: 'author', message: '通知：有 1 行待处理' }
    const query = vi.fn().mockResolvedValueOnce({ rows: [], rowCount: 1 }).mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const first = await insertBatchNotification(query, input)
    expect(emit).not.toHaveBeenCalled()
    first(bus)
    const replay = await insertBatchNotification(query, { ...input, message: '改名：有 1 行待处理' })
    replay(bus)
    expect(query.mock.calls[0][0]).toContain('ON CONFLICT (id) DO NOTHING')
    const insertedIds = query.mock.calls.map(([, params]) => JSON.parse(params[0])[0].id)
    expect(insertedIds[0]).toBeTruthy()
    expect(insertedIds[0]).toBe(insertedIds[1])
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('automation.notification', expect.objectContaining({ userIds: ['one'], message: input.message }))
  })
})

describe('合并多行的钉钉发送结果', () => {
  const recipient = { localUserId: 'one', dingtalkUserId: 'dt-one', integrationId: 'a' }
  const path = '/multitable/s/v?batchRows=a.00000000-0000-4000-8000-000000000001'
  beforeEach(() => {
    vi.stubEnv('DINGTALK_APP_KEY', 'fixture')
    vi.stubEnv('DINGTALK_APP_SECRET', 'fixture')
    vi.stubEnv('DINGTALK_AGENT_ID', '1')
    vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
  })

  it('keeps the count and complete link within the rendered markdown limits even for oversized titles', async () => {
    const requests: string[] = []
    const fetchFn: typeof fetch = async (url, init) => {
      if (String(url).includes('gettoken')) return Response.json({ errcode: 0, access_token: 'fixture' })
      requests.push(String(init?.body))
      return Response.json({ errcode: 0, task_id: 1 })
    }
    const text = '📌'.repeat(15_000) + '：有 500 行待处理'
    expect(await sendBatchDingTalk(recipient, text, path, fetchFn)).toMatchObject({ status: 'sent' })
    const markdown = JSON.parse(requests[0]).msg.markdown
    expect(markdown.title.length).toBeLessThanOrEqual(128)
    expect(markdown.title).toMatch(/：有 500 行待处理$/)
    expect(markdown.text.length).toBeLessThanOrEqual(20_000)
    expect(markdown.text).toContain('：有 500 行待处理')
    expect(markdown.text).toContain(`[查看待处理行](https://example.invalid${path})`)
  })

  it.each([
    [{ errcode: 0, task_id: 1 }, 200, 'sent'],
    [{ errcode: 400001 }, 200, 'failed'],
    [{ errcode: 0 }, 200, 'unknown'],
    [{}, 200, 'unknown'],
    [{ errcode: 500 }, 500, 'unknown'],
  ] as const)('classifies %j (HTTP %i) as %s with a single send', async (response, status, outcome) => {
    const requests: string[] = []
    const fetchFn: typeof fetch = async (url, init) => {
      if (String(url).includes('gettoken')) return new Response(JSON.stringify({ errcode: 0, access_token: 'fixture' }))
      requests.push(String(init?.body))
      return new Response(JSON.stringify(response), { status })
    }
    const result = await sendBatchDingTalk(recipient, '领料：有 2 行待处理', path, fetchFn)
    expect(result.status).toBe(outcome)
    expect(requests).toHaveLength(1)
    const sent = JSON.parse(requests[0])
    expect(sent).toMatchObject({
      userid_list: 'dt-one',
      msg: { markdown: { title: '领料：有 2 行待处理', text: expect.stringContaining(`https://example.invalid${path}`) } },
    })
    expect(sent.msg.markdown.text).toContain('领料：有 2 行待处理')
  })
})

describe('合并钉钉群消息', () => {
  const robot = {
    id: 'red', name: 'Red', enabled: true,
    webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=fixture', secret: 'SECfixture',
  }
  const path = '/multitable/s/v?batchRows=a.00000000-0000-4000-8000-000000000001'
  const text = '入库：有一批记录待处理'
  beforeEach(() => {
    vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
  })

  it.each([
    [{ errcode: 0 }, 200, 'sent', null],
    [{ errcode: 310000, errmsg: 'synthetic refusal' }, 200, 'failed', 'dingtalk_refused'],
    [{ errcode: '0' }, 200, 'unknown', 'dingtalk_unknown'],
    [{}, 200, 'unknown', 'dingtalk_unknown'],
    [{ errcode: 0 }, 502, 'unknown', 'dingtalk_unknown'],
  ] as const)('records %j (HTTP %i) as %s without replaying or exposing the reply', async (answer, code, status, reason) => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const fetchFn: typeof fetch = async (url, init) => {
      requests.push({ url: String(url), init })
      return Response.json(answer, { status: code })
    }
    expect(await sendBatchDingTalkGroup(robot, text, path, fetchFn)).toEqual({ status, reason })
    expect(requests).toHaveLength(1)
    const { url, init } = requests[0]
    expect(new URL(url).searchParams.get('sign')).toBeTruthy()
    expect(init?.method).toBe('POST')
    expect(init?.signal).toBeTruthy()
    expect(JSON.parse(String(init?.body))).toEqual({
      msgtype: 'markdown',
      markdown: { title: text, text: `### ${text}\n\n[查看待处理行](https://example.invalid${path})` },
    })
  })

  it('refuses disabled or invalid destinations without attempting a request', async () => {
    const fetchFn = vi.fn()
    for (const change of [{ enabled: false }, { webhook_url: 'invalid' }, { secret: 'invalid' }]) {
      expect(await sendBatchDingTalkGroup({ ...robot, ...change }, text, path, fetchFn)).toEqual({
        status: 'failed', reason: 'dingtalk_refused',
      })
    }
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it.each([
    ['ENOTFOUND', 'failed', 'dingtalk_unavailable'],
    ['ECONNRESET', 'unknown', 'dingtalk_unknown'],
    ['ETIMEDOUT', 'unknown', 'dingtalk_unknown'],
  ])('distinguishes non-delivery from ambiguity after %s', async (code, status, reason) => {
    const fetchFn = vi.fn().mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code } }))
    expect(await sendBatchDingTalkGroup(robot, text, path, fetchFn)).toEqual({ status, reason })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
})
