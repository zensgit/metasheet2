import { DirectoryConnectionError } from '../../src/directory/connection-disable'
import { describe, expect, it, vi } from 'vitest'

import {
  DingTalkBusinessError,
  DingTalkRequestError,
  type DingTalkMessageConfig,
  type DingTalkWorkNotificationInput,
} from '../../src/integrations/dingtalk/client'
import {
  prepareElearningDingTalkNotification,
  type ElearningDingTalkNotificationQuery,
} from '../../src/services/elearning-notification-dingtalk'

const ORG_ID = 'org-elearning-notification'
const RECIPIENT_USER_ID = 'user-elearning-notification'
const DINGTALK_USER_ID = 'dingtalk-user-notification'
const INTEGRATION_ID = 'integration-elearning-notification'

function dbResult(rows: Array<Record<string, unknown>>) {
  return { rows, rowCount: rows.length }
}

function recipientRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    integration_id: INTEGRATION_ID,
    dingtalk_user_id: DINGTALK_USER_ID,
    integration_config: {
      appKey: 'app-key',
      appSecret: 'app-secret',
      workNotificationAgentId: '123456789',
      baseUrl: 'https://oapi.dingtalk.test',
    },
    ...overrides,
  }
}

function queryReturning(
  rows: Array<Record<string, unknown>>,
): ElearningDingTalkNotificationQuery {
  return vi.fn(async () => dbResult(rows))
}

function validInput() {
  return {
    orgId: ORG_ID,
    recipientUserId: RECIPIENT_USER_ID,
    kind: 'assignment_reminder' as const,
  }
}

const onboarding = { ...validInput(), kind: 'onboarding_due' as const }
const guards = { enabled: () => true, recheckEligibility: async () => true, recheckLease: async () => true }

describe('e-learning DingTalk notification adapter', () => {
  it('preflights one same-org active mapping and obtains the token before returning prepared', async () => {
    const order: string[] = []
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      order.push('query')
      expect(params).toEqual([ORG_ID, RECIPIENT_USER_ID])
      expect(sql).toContain('membership.org_id = $1')
      expect(sql).toContain('membership.user_id = $2')
      expect(sql).toContain('membership.is_active = TRUE')
      expect(sql).toContain("tenant.org_id = membership.org_id AND tenant.status = 'active'")
      expect(sql).toContain("SELECT NULL, NULL, NULL, true FROM orgs WHERE org_id = $1 AND status = 'suspended'")
      expect(sql).toContain('local_user.is_active = TRUE')
      expect(sql).toContain("link.link_status = 'linked'")
      expect(sql).toContain("account.provider = 'dingtalk'")
      expect(sql).toContain('account.is_active = TRUE')
      expect(sql).toContain('integration.org_id = membership.org_id')
      expect(sql).toContain("integration.status = 'active'")
      expect(sql).toContain('LIMIT 2')
      return dbResult([recipientRow()])
    })
    const fetchAccessToken = vi.fn(async (config: DingTalkMessageConfig) => {
      order.push('token')
      expect(config).toEqual({
        appKey: 'app-key',
        appSecret: 'app-secret',
        agentId: '123456789',
        baseUrl: 'https://oapi.dingtalk.test',
      })
      return 'access-token'
    })
    const sendWorkNotification = vi.fn(async () => ({
      taskId: 'task-1',
      raw: { errcode: 0, task_id: 1 },
    }))

    const prepared = await prepareElearningDingTalkNotification(
      query,
      validInput(),
      { fetchAccessToken, sendWorkNotification },
    )

    expect(prepared.outcome).toBe('prepared')
    expect(order).toEqual(['query', 'token', 'query'])
    expect(sendWorkNotification).not.toHaveBeenCalled()
  })

  it.each([1, 2, 3])('preserves a suspension only before dispatch (destination lookup %i)', async pausedAt => {
    let reads = 0
    const query = vi.fn(async () => dbResult([++reads === pausedAt ? { org_suspended: true } : recipientRow()]))
    const fetchAccessToken = vi.fn(async () => 'synthetic')
    const sendWorkNotification = vi.fn()
    const prepared = await prepareElearningDingTalkNotification(query, validInput(), {
      fetchAccessToken, sendWorkNotification,
    })
    if (pausedAt < 3) {
      expect(prepared).toEqual({ outcome: 'failed', code: 'ELEARNING_ORG_SUSPENDED' })
    } else {
      if (prepared.outcome !== 'prepared') throw new Error('expected prepared')
      await expect(prepared.send()).resolves.toEqual({ outcome: 'failed', code: 'RECIPIENT_IDENTITY_CHANGED' })
    }
    expect(fetchAccessToken).toHaveBeenCalledTimes(pausedAt === 1 ? 0 : 1)
    expect(sendWorkNotification).not.toHaveBeenCalled()
  })

  it('fails preparation without sending when a delayed token exposes a rebind', async () => {
    let releaseToken: ((token: string) => void) | undefined
    const token = new Promise<string>((resolve) => {
      releaseToken = resolve
    })
    let lookupCount = 0
    const query = vi.fn(async () => {
      lookupCount += 1
      return dbResult([
        lookupCount === 1
          ? recipientRow()
          : recipientRow({ dingtalk_user_id: 'rebound-user' }),
      ])
    })
    const sendWorkNotification = vi.fn(async () => ({
      taskId: 'task-1',
      raw: { errcode: 0, task_id: 1 },
    }))
    const preparing = prepareElearningDingTalkNotification(query, validInput(), {
      fetchAccessToken: async () => token,
      sendWorkNotification,
    })
    await vi.waitFor(() => expect(lookupCount).toBe(1))
    releaseToken?.('access-token')

    await expect(preparing).resolves.toEqual({
      outcome: 'failed',
      code: 'RECIPIENT_IDENTITY_CHANGED',
    })
    expect(query).toHaveBeenCalledTimes(2)
    expect(sendWorkNotification).not.toHaveBeenCalled()
  })

  it('fails without HTTP when the destination is rebound between prepare and send', async () => {
    let lookupCount = 0
    const query = vi.fn(async () => {
      lookupCount += 1
      return dbResult([
        lookupCount < 3
          ? recipientRow()
          : recipientRow({ integration_id: 'rebound-integration' }),
      ])
    })
    const sendWorkNotification = vi.fn(async () => ({
      taskId: 'task-1',
      raw: { errcode: 0, task_id: 1 },
    }))
    const prepared = await prepareElearningDingTalkNotification(
      query,
      validInput(),
      { fetchAccessToken: async () => 'access-token', sendWorkNotification },
    )
    if (prepared.outcome !== 'prepared') throw new Error('expected prepared')

    await expect(prepared.send()).resolves.toEqual({
      outcome: 'failed',
      code: 'RECIPIENT_IDENTITY_CHANGED',
    })
    expect(query).toHaveBeenCalledTimes(3)
    expect(sendWorkNotification).not.toHaveBeenCalled()
  })

  it('sends one constant values-free individual notification', async () => {
    const sendWorkNotification = vi.fn(async (
      _token: string,
      _message: DingTalkWorkNotificationInput,
      _config: DingTalkMessageConfig,
    ) => ({ taskId: 'task-1', raw: { errcode: 0, task_id: 1 } }))
    const prepared = await prepareElearningDingTalkNotification(
      queryReturning([recipientRow()]),
      validInput(),
      {
        fetchAccessToken: async () => 'access-token',
        sendWorkNotification,
      },
    )
    if (prepared.outcome !== 'prepared') throw new Error('expected prepared')

    await expect(prepared.send()).resolves.toEqual({ outcome: 'sent' })
    expect(sendWorkNotification).toHaveBeenCalledTimes(1)
    expect(sendWorkNotification).toHaveBeenCalledWith(
      'access-token',
      {
        userIds: [DINGTALK_USER_ID],
        title: 'MetaSheet 学习提醒',
        content: '你有待完成的学习任务，请前往 MetaSheet 学习中心查看。',
      },
      expect.objectContaining({ agentId: '123456789' }),
    )
    const serializedMessage = JSON.stringify(sendWorkNotification.mock.calls[0]?.[1])
    expect(serializedMessage).not.toContain(ORG_ID)
    expect(serializedMessage).not.toContain(RECIPIENT_USER_ID)
    expect(serializedMessage).not.toContain('score')
    expect(serializedMessage).not.toContain('answer')
    expect(serializedMessage).not.toContain('http')
  })

  it.each([
    [
      'training_available',
      '你有新的培训任务/报名课程，请前往 MetaSheet 学习中心查看。',
    ],
    [
      'result_published',
      '考试成绩已公布，请登录学习中心查看成绩及通过情况。',
    ],
    ['onboarding_due', '你还有未完成的新人培训任务，请前往 MetaSheet 学习中心查看。'],
    ['onboarding_overdue', '你的新人培训任务已逾期，请尽快前往 MetaSheet 学习中心完成。'],
    ['onboarding_retake', '你有可参加的新人培训补考，请前往 MetaSheet 学习中心查看。'],
    ['onboarding_complete', '已有学员完成新人培训，请在 MetaSheet 查看培训记录。'],
    ['onboarding_late', '有学员逾期未完成新人培训，请在 MetaSheet 查看培训记录。'],
    ['onboarding_exception', '有学员的新人培训考试需要跟进，请在 MetaSheet 查看培训记录。'],
    ['onboarding_rule_error', '新人培训规则执行异常，请在 MetaSheet 检查课程和规则设置。'],
    ['onboarding_delivery_error', '新人培训钉钉通知发送失败或结果待确认，请在 MetaSheet 检查通知配置和培训记录。'],
  ] as const)('uses the closed generic message for %s', async (kind, content) => {
    const sendWorkNotification = vi.fn(async (_token: string, _message: DingTalkWorkNotificationInput) => ({
      taskId: 'task-1',
      raw: { errcode: 0, task_id: 1 },
    }))
    const prepared = await prepareElearningDingTalkNotification(
      queryReturning([recipientRow()]),
      { ...validInput(), kind },
      {
        ...guards,
        fetchAccessToken: async () => 'access-token',
        sendWorkNotification,
      },
    )
    if (prepared.outcome !== 'prepared') throw new Error('expected prepared')

    await expect(prepared.send()).resolves.toEqual({ outcome: 'sent' })
    expect(sendWorkNotification.mock.calls[0]?.[1]).toEqual({
      userIds: [DINGTALK_USER_ID],
      title: 'MetaSheet 学习提醒',
      content,
    })
  })

  it('refuses onboarding without live guards, a single binding and an enabled organization integration', async () => {
    const fetchAccessToken = vi.fn(async () => 'synthetic')
    const query = queryReturning([recipientRow()])
    for (const deps of [{}, { enabled: guards.enabled }, { ...guards, recheckLease: undefined }, { ...guards, enabled: () => false }]) {
      await expect(prepareElearningDingTalkNotification(query, onboarding, { ...deps, fetchAccessToken }))
        .resolves.toEqual({ outcome: 'retryable', code: 'NOTIFICATION_DISABLED' })
    }
    expect(query).not.toHaveBeenCalled()
    for (const row of [
      recipientRow({ dingtalk_user_id: 'one,two' }),
      recipientRow({ integration_config: { connectionDisabled: true } }),
    ]) {
      await expect(prepareElearningDingTalkNotification(queryReturning([row]), onboarding, { ...guards, fetchAccessToken }))
        .resolves.toMatchObject({ outcome: 'failed' })
    }
    expect(fetchAccessToken).not.toHaveBeenCalled()
  })

  it('checks the live gate again before token acquisition', async () => {
    let enabled = true
    const fetchAccessToken = vi.fn(async () => 'synthetic')
    const result = await prepareElearningDingTalkNotification(async () => {
      enabled = false
      return dbResult([recipientRow()])
    }, onboarding, { ...guards, enabled: () => enabled, fetchAccessToken })
    expect(result).toEqual({ outcome: 'retryable', code: 'NOTIFICATION_DISABLED' })
    expect(fetchAccessToken).not.toHaveBeenCalled()
  })

  it('stops at the final organization check if it fails or the onboarding gate closes', async () => {
    for (const failure of ['error', 'disabled']) {
      let enabled = true
      const sendWorkNotification = vi.fn()
      const prepared = await prepareElearningDingTalkNotification(queryReturning([recipientRow()]), onboarding, {
        ...guards, enabled: () => enabled, fetchAccessToken: async () => 'synthetic', sendWorkNotification,
        recheckEligibility: async () => {
          if (failure === 'error') throw new Error('synthetic')
          enabled = false
          return true
        },
      })
      if (prepared.outcome !== 'prepared') throw new Error('expected prepared')
      await expect(prepared.send(() => true)).resolves.toEqual({
        outcome: 'failed', code: failure === 'error' ? 'NOTIFICATION_ELIGIBILITY_UNAVAILABLE' : 'NOTIFICATION_DISABLED',
      })
      expect(sendWorkNotification).not.toHaveBeenCalled()
    }
  })

  it.each(['success', 'string errcode', 'busy', 'throttled', 'rebound', 'ineligible', 'disabled', 'uncertain', 'lease lost'])(
    'permits one guarded attempt after a definite throttle and handles %s', async scenario => {
      vi.useFakeTimers()
      try {
        let enabled = true
        let lookups = 0
        const query = vi.fn(async () => {
          lookups += 1
          return dbResult([lookups === 4 && scenario === 'rebound'
            ? recipientRow({ dingtalk_user_id: 'other' }) : recipientRow()])
        })
        const recheckEligibility = vi.fn(async () => lookups < 4 || scenario !== 'ineligible')
        const recheckLease = vi.fn(async () => lookups < 4 || scenario !== 'lease lost')
        const sendWorkNotification = vi.fn(async () => {
          if (lookups === 3) {
            if (scenario === 'disabled') enabled = false
            if (scenario === 'busy') throw new DirectoryConnectionError('DIRECTORY_CONNECTION_BUSY', 409)
            throw new DingTalkBusinessError('synthetic', { errcode: scenario === 'string errcode' ? '90018' : 90018 })
          }
          if (scenario === 'throttled') throw new DingTalkRequestError('synthetic', 429, { code: '429' })
          if (scenario === 'uncertain') throw new Error('synthetic')
          return { taskId: 'synthetic', raw: {} }
        })
        const prepared = await prepareElearningDingTalkNotification(query, onboarding, {
          enabled: () => enabled, recheckEligibility, recheckLease, fetchAccessToken: async () => 'synthetic', sendWorkNotification,
        })
        if (prepared.outcome !== 'prepared') throw new Error('expected prepared')
        const sending = prepared.send()
        await vi.advanceTimersByTimeAsync(999)
        expect(sendWorkNotification).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        const result = await sending
        const uncertain = ['uncertain', 'lease lost'].includes(scenario)
        expect(result.outcome).toBe(['success', 'string errcode', 'busy'].includes(scenario) ? 'sent' : uncertain ? 'outcome_unknown' : 'failed')
        const blocked = ['disabled', 'ineligible', 'rebound'].includes(scenario)
        expect(sendWorkNotification).toHaveBeenCalledTimes(blocked || scenario === 'lease lost' ? 1 : 2)
        expect(recheckLease).toHaveBeenCalledTimes(blocked ? 1 : 2)
        expect(query).toHaveBeenCalledTimes(scenario === 'disabled' ? 3 : 4)
        expect(recheckEligibility).toHaveBeenCalledTimes(['disabled', 'rebound'].includes(scenario) ? 1 : 2)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('does not retry a bare 429, a conflicting receipt or any uncertain transport result', async () => {
    for (const error of [
      new DingTalkRequestError('synthetic', 429, null),
      new DingTalkRequestError('synthetic', 503, { errcode: 90018 }),
      new DingTalkRequestError('synthetic', 408, null),
      new DingTalkBusinessError('synthetic', { errcode: 90018, task_id: 'synthetic' }),
      new DingTalkBusinessError('synthetic', { errcode: 90018, result: { taskId: 'synthetic' } }),
      Object.assign(new DingTalkBusinessError('synthetic', { errcode: 90018 }), { outcomeUnknown: true }),
    ]) {
      const sendWorkNotification = vi.fn(async () => { throw error })
      const prepared = await prepareElearningDingTalkNotification(queryReturning([recipientRow()]), onboarding, {
        ...guards, fetchAccessToken: async () => 'synthetic', sendWorkNotification,
      })
      if (prepared.outcome !== 'prepared') throw new Error('expected prepared')
      await expect(prepared.send()).resolves.toEqual({ outcome: 'outcome_unknown', code: 'DINGTALK_SEND_OUTCOME_UNKNOWN' })
      expect(sendWorkNotification).toHaveBeenCalledTimes(1)
    }
  })

  it('rejects unsupported kinds without an implicit fallback or query', async () => {
    const query = queryReturning([recipientRow()])
    const result = await prepareElearningDingTalkNotification(
      query,
      { ...validInput(), kind: 'exam_start' as 'assignment_reminder' },
    )

    expect(result).toEqual({ outcome: 'failed', code: 'INVALID_INPUT' })
    expect(query).not.toHaveBeenCalled()
  })

  it('returns a non-retryable identity failure for no active mapping', async () => {
    await expect(prepareElearningDingTalkNotification(
      queryReturning([]),
      validInput(),
    )).resolves.toEqual({
      outcome: 'failed',
      code: 'RECIPIENT_IDENTITY_UNAVAILABLE',
    })
  })

  it('returns a non-retryable identity failure for ambiguous mappings', async () => {
    await expect(prepareElearningDingTalkNotification(
      queryReturning([
        recipientRow(),
        recipientRow({ dingtalk_user_id: 'other-dingtalk-user' }),
      ]),
      validInput(),
    )).resolves.toEqual({
      outcome: 'failed',
      code: 'RECIPIENT_IDENTITY_AMBIGUOUS',
    })
  })

  it('returns retryable when the directory query, pinned config, or token is unavailable', async () => {
    const queryFailure: ElearningDingTalkNotificationQuery = vi.fn(async () => {
      throw new Error('database detail must not escape')
    })
    await expect(prepareElearningDingTalkNotification(
      queryFailure,
      validInput(),
    )).resolves.toEqual({ outcome: 'retryable', code: 'DIRECTORY_UNAVAILABLE' })

    await expect(prepareElearningDingTalkNotification(
      queryReturning([recipientRow({ integration_config: {} })]),
      validInput(),
    )).resolves.toEqual({ outcome: 'retryable', code: 'DINGTALK_CONFIG_UNAVAILABLE' })
    await expect(prepareElearningDingTalkNotification(
      queryReturning([recipientRow({ integration_config: '{invalid' })]),
      validInput(),
    )).resolves.toEqual({ outcome: 'retryable', code: 'DINGTALK_CONFIG_UNAVAILABLE' })

    const sendWorkNotification = vi.fn(async () => ({
      taskId: 'task-1',
      raw: { errcode: 0, task_id: 1 },
    }))
    await expect(prepareElearningDingTalkNotification(
      queryReturning([recipientRow()]),
      validInput(),
      {
        fetchAccessToken: async () => {
          throw new Error('token detail must not escape')
        },
        sendWorkNotification,
      },
    )).resolves.toEqual({ outcome: 'retryable', code: 'DINGTALK_TOKEN_UNAVAILABLE' })
    expect(sendWorkNotification).not.toHaveBeenCalled()
  })

  it('rechecks the external-write gate after the final destination read', async () => {
    let enabled = true
    let lookups = 0
    const query = vi.fn(async () => {
      lookups += 1
      if (lookups === 3) enabled = false
      return dbResult([recipientRow()])
    })
    const sendWorkNotification = vi.fn(async () => ({ taskId: 'synthetic-task', raw: {} }))
    const prepared = await prepareElearningDingTalkNotification(query, validInput(), {
      fetchAccessToken: async () => 'synthetic-token', sendWorkNotification,
    })
    if (prepared.outcome !== 'prepared') throw new Error('expected prepared')
    expect(await prepared.send(() => enabled)).toEqual({ outcome: 'failed', code: 'NOTIFICATION_DISABLED' })
    expect(sendWorkNotification).not.toHaveBeenCalled()
  })

  it('maps definite DingTalk rejections to failed', async () => {
    for (const error of [
      new DingTalkBusinessError('rejected detail', { errcode: 40035 }),
      new DingTalkRequestError('rejected detail', 400, null),
    ]) {
      const sendWorkNotification = vi.fn(async () => {
        throw error
      })
      const prepared = await prepareElearningDingTalkNotification(
        queryReturning([recipientRow()]),
        validInput(),
        {
          fetchAccessToken: async () => 'access-token',
          sendWorkNotification,
        },
      )
      if (prepared.outcome !== 'prepared') throw new Error('expected prepared')

      await expect(prepared.send()).resolves.toEqual({
        outcome: 'failed',
        code: 'DINGTALK_SEND_REJECTED',
      })
      expect(sendWorkNotification).toHaveBeenCalledTimes(1)
    }
  })

  it('maps uncertain send failures to outcome_unknown and never retries', async () => {
    for (const error of [
      Object.assign(new Error('network detail'), { outcomeUnknown: true }),
      new DingTalkRequestError('server detail', 503, null),
      new Error('unclassified send detail'),
    ]) {
      const sendWorkNotification = vi.fn(async () => {
        throw error
      })
      const prepared = await prepareElearningDingTalkNotification(
        queryReturning([recipientRow()]),
        validInput(),
        {
          fetchAccessToken: async () => 'access-token',
          sendWorkNotification,
        },
      )
      if (prepared.outcome !== 'prepared') throw new Error('expected prepared')

      await expect(prepared.send()).resolves.toEqual({
        outcome: 'outcome_unknown',
        code: 'DINGTALK_SEND_OUTCOME_UNKNOWN',
      })
      expect(sendWorkNotification).toHaveBeenCalledTimes(1)
    }
  })

  it('does not report sent when the client response has no task id', async () => {
    const sendWorkNotification = vi.fn(async () => ({ raw: { errcode: 0 } }))
    const prepared = await prepareElearningDingTalkNotification(
      queryReturning([recipientRow()]),
      validInput(),
      {
        fetchAccessToken: async () => 'access-token',
        sendWorkNotification,
      },
    )
    if (prepared.outcome !== 'prepared') throw new Error('expected prepared')

    await expect(prepared.send()).resolves.toEqual({
      outcome: 'outcome_unknown',
      code: 'DINGTALK_SEND_RESPONSE_INVALID',
    })
    expect(sendWorkNotification).toHaveBeenCalledTimes(1)
  })
})
