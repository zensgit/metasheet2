import { describe, expect, it, vi } from 'vitest'
import * as directory from '../../src/directory/connection-disable'
import { dispatchElearningNotification, isElearningNotificationDispatchEnabled } from '../../src/services/elearning-notification-dispatch'
import { prepareElearningDingTalkNotification } from '../../src/services/elearning-notification-dingtalk'
import type { ElearningNotificationDeliveryDb } from '../../src/services/elearning-notification-delivery'

const env = {
  ELEARNING_ENABLED: 'true', ELEARNING_CONTENT_ENABLED: 'true',
  ELEARNING_ASSIGNMENT_ENABLED: 'true', ELEARNING_NOTIFICATIONS_ENABLED: 'true',
  ELEARNING_ENROLLMENT_ENABLED: 'true',
  ELEARNING_NOTIFICATIONS_SINCE: '2026-09-08T00:00:00.000Z',
}
const input = {
  orgId: 'synthetic-org', deliveryId: '11111111-1111-4111-8111-111111111111',
  workerId: 'synthetic-worker', claimAttempt: 2,
  assignmentMemberId: '22222222-2222-4222-8222-222222222222',
  idempotencyKey: 'delivery:11111111-1111-4111-8111-111111111111',
  recipientUserId: 'synthetic-user', kind: 'assignment_reminder' as const, payload: {},
}
const onboardingEnv = {
  ...env, ELEARNING_ONBOARDING_ENABLED: 'true', ELEARNING_MEDIA_ENABLED: 'true', ELEARNING_ASSESSMENT_ENABLED: 'true',
}
const learner = { ...input, kind: 'onboarding_due' as const }
const owner = { ...input, kind: 'onboarding_late' as const, assignmentMemberId: null }

function fixture() {
  let state = 'idle'
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes(':load')) return { rows: [{ dispatch_state: state, status: 'sending', due_at: env.ELEARNING_NOTIFICATIONS_SINCE }], rowCount: 1 }
    if (sql.includes(':claim')) {
      if (state !== 'idle') return { rows: [], rowCount: 0 }
      state = 'claimed'
    }
    if (sql.includes(':lease')) return { rows: [{ remaining_ms: '60000' }], rowCount: 1 }
    if (sql.includes(':finalize')) state = String(params?.[4])
    return { rows: [{ id: input.deliveryId }], rowCount: 1 }
  })
  const db: ElearningNotificationDeliveryDb = { query, transaction: (fn) => fn(db) }
  const send = vi.fn(async () => ({ outcome: 'sent' as const }))
  const prepare = vi.fn(async () => ({ outcome: 'prepared' as const, send }))
  const eligible = vi.fn(async () => true)
  return { db, query, send, prepare, eligible, options: { env: { ...env }, prepare, eligible }, state: () => state }
}

describe('e-learning personal notification effect fence', () => {
  it('an advanced cutoff cannot overwrite sent or uncertain recorded outcomes', async () => {
    for (const state of ['sent', 'claimed']) {
      const f = fixture()
      f.query.mockResolvedValueOnce({ rows: [{ dispatch_state: state, status: 'sending', due_at: '2026-09-07T23:59:59.999Z' }], rowCount: 1 })
      expect(await dispatchElearningNotification(f.db, input, f.options)).toEqual(state === 'sent'
        ? { outcome: 'sent' }
        : { outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' })
      expect(f.prepare).not.toHaveBeenCalled()
    }
  })
  it('rejects historical pending deliveries and missing cutoff without provider calls', async () => {
    const f = fixture()
    f.query.mockResolvedValueOnce({ rows: [{ dispatch_state: 'idle', status: 'sending', due_at: '2026-09-07T23:59:59.999Z' }], rowCount: 1 })
    expect(await dispatchElearningNotification(f.db, input, f.options))
      .toEqual({ outcome: 'failed', code: 'NOTIFICATION_BEFORE_CUTOFF' })
    expect(f.prepare).not.toHaveBeenCalled()
    const missing = fixture()
    missing.options.env.ELEARNING_NOTIFICATIONS_SINCE = ''
    expect(await dispatchElearningNotification(missing.db, input, missing.options))
      .toEqual({ outcome: 'retryable', code: 'NOTIFICATION_CUTOFF_REQUIRED' })
    expect(missing.query).not.toHaveBeenCalled()
  })
  it('requires every exact gate and performs no SQL/network while disabled', async () => {
    for (const key of ['ELEARNING_ENABLED', 'ELEARNING_CONTENT_ENABLED', 'ELEARNING_NOTIFICATIONS_ENABLED']) {
      for (const value of [undefined, '', 'false', 'TRUE', '1']) {
        const f = fixture()
        const flags = { ...env, [key]: value }
        expect(isElearningNotificationDispatchEnabled(flags)).toBe(false)
        expect(await dispatchElearningNotification(f.db, input, { ...f.options, env: flags }))
          .toEqual({ outcome: 'retryable', code: 'NOTIFICATION_DISABLED' })
        expect(f.query).not.toHaveBeenCalled()
        expect(f.prepare).not.toHaveBeenCalled()
      }
    }
  })

  it('fences before send, persists success and replays without another effect', async () => {
    const f = fixture()
    f.send.mockImplementation(async () => {
      expect(f.state()).toBe('claimed')
      return { outcome: 'sent' }
    })
    expect(await dispatchElearningNotification(f.db, input, f.options)).toEqual({ outcome: 'sent' })
    expect(await dispatchElearningNotification(f.db, input, f.options)).toEqual({ outcome: 'sent' })
    expect(f.send).toHaveBeenCalledTimes(1)
    expect(f.eligible).toHaveBeenCalledTimes(2)
    expect(f.query.mock.calls[0]?.[1]).toEqual([
      input.orgId, input.deliveryId, input.workerId, input.claimAttempt,
      input.assignmentMemberId, input.recipientUserId, input.kind, 'learner',
    ])
  })

  it.each([learner, owner])('requires all onboarding capabilities for $kind, including after claim', async notice => {
    for (const flag of ['ELEARNING_ONBOARDING_ENABLED', 'ELEARNING_ASSIGNMENT_ENABLED',
      'ELEARNING_MEDIA_ENABLED', 'ELEARNING_ASSESSMENT_ENABLED', 'ELEARNING_NOTIFICATIONS_ENABLED']) {
      const f = fixture()
      expect(await dispatchElearningNotification(f.db, notice, { ...f.options, env: { ...onboardingEnv, [flag]: 'TRUE' } }))
        .toEqual({ outcome: 'retryable', code: 'NOTIFICATION_DISABLED' })
      expect(f.query).not.toHaveBeenCalled()
      expect(f.prepare).not.toHaveBeenCalled()
    }
    const f = fixture()
    const flags = { ...onboardingEnv }
    const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async (sql, params) => {
      const result = await original(sql, params)
      if (sql.includes(':claim')) flags.ELEARNING_ONBOARDING_ENABLED = 'false'
      return result
    })
    expect(await dispatchElearningNotification(f.db, notice, { ...f.options, env: flags }))
      .toEqual({ outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' })
    expect(f.state()).toBe('claimed')
    expect(f.send).not.toHaveBeenCalled()
  })

  it('rejects onboarding deliveries with an incorrect assignment basis or nonempty payload before SQL', async () => {
    for (const notice of [
      { ...owner, assignmentMemberId: input.assignmentMemberId },
      { ...learner, assignmentMemberId: null },
      { ...owner, payload: { learner: 'synthetic' } },
      { ...learner, payload: { url: 'synthetic' } },
    ]) {
      const f = fixture()
      expect(await dispatchElearningNotification(f.db, notice, { ...f.options, env: onboardingEnv }))
        .toEqual({ outcome: 'failed', code: 'NOTIFICATION_INPUT_INVALID' })
      expect(f.query).not.toHaveBeenCalled()
    }
  })

  it.each([learner, owner, { ...input, kind: 'training_available' as const }])(
    'binds $kind to its stored role and rechecks eligibility after the last directory read', async notice => {
      const f = fixture()
      const lookup = vi.fn(async () => ({ rows: [{
        integration_id: 'synthetic', dingtalk_user_id: 'synthetic',
        integration_config: { appKey: 'synthetic', appSecret: 'synthetic', workNotificationAgentId: '123' },
      }], rowCount: 1 }))
      const sendWorkNotification = vi.fn()
      f.eligible.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      const result = await dispatchElearningNotification(f.db, notice, {
        env: onboardingEnv,
        eligible: f.eligible,
        prepare: (_query, value, guards) => prepareElearningDingTalkNotification(lookup, value, {
          ...guards, fetchAccessToken: async () => 'synthetic', sendWorkNotification,
        }),
      })
      expect(result).toEqual({ outcome: 'failed', code: 'NOTIFICATION_INELIGIBLE' })
      expect(f.query.mock.calls[0][0]).toContain('recipient_role = $8')
      expect(f.query.mock.calls[0][1]?.[7]).toBe(notice.kind === owner.kind ? 'owner' : 'learner')
      expect(lookup).toHaveBeenCalledTimes(3)
      expect(f.eligible.mock.invocationCallOrder[2]).toBeGreaterThan(lookup.mock.invocationCallOrder[2])
      expect(sendWorkNotification).not.toHaveBeenCalled()
      expect(f.state()).toBe('failed')
    },
  )

  it('two reclaimed workers cannot both send the same effect', async () => {
    const f = fixture()
    const results = await Promise.all([
      dispatchElearningNotification(f.db, input, f.options),
      dispatchElearningNotification(f.db, input, f.options),
    ])
    expect(f.send).toHaveBeenCalledTimes(1)
    expect(results).toContainEqual({ outcome: 'sent' })
    expect(results).toContainEqual({ outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' })
  })

  it.each(['lease', 'authority', 'binding', 'takeover', 'unchanged'])('revalidates under the app lock with %s', async change => {
    const transport = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, task_id: 'synthetic' })))
    vi.stubGlobal('fetch', transport)
    const f = fixture()
    const now = vi.spyOn(performance, 'now').mockReturnValue(1)
    const destination = {
      integration_id: 'synthetic', dingtalk_user_id: 'synthetic',
      integration_config: { appKey: 'synthetic', appSecret: 'synthetic', workNotificationAgentId: '123' },
    }
    const lookup = async () => ({ rows: [destination], rowCount: 1 })
    const lockedQuery = vi.fn(async (sql: string) => {
      if (sql.includes(':lease')) return change === 'takeover'
        ? { rows: [], rowCount: 0 } : { rows: [{ remaining_ms: '30000' }], rowCount: 1 }
      return change === 'binding'
        ? { rows: [{ ...destination, dingtalk_user_id: 'changed' }], rowCount: 1 } : lookup()
    })
    const lock = vi.spyOn(directory, 'withDingTalkConnectionOperation').mockImplementation(async (_app, perform) => {
      if (change === 'lease') now.mockReturnValue(60_002)
      if (change === 'authority') f.eligible.mockResolvedValue(false)
      return perform(lockedQuery)
    })
    try {
      const result = await dispatchElearningNotification(f.db, learner, {
        env: onboardingEnv, eligible: f.eligible,
        prepare: (_query, value, guards) => prepareElearningDingTalkNotification(lookup, value,
          { ...guards, fetchAccessToken: async () => 'synthetic' }),
      })
      if (change === 'unchanged' || change === 'takeover') {
        expect(lockedQuery.mock.calls.at(-1)?.[0]).toContain(':lease')
      }
      if (change === 'unchanged') {
        expect(result.outcome).toBe('sent')
        expect(f.state()).toBe('sent')
        expect(transport.mock.invocationCallOrder[0]).toBeGreaterThan(lockedQuery.mock.invocationCallOrder.at(-1)!)
      } else if (change === 'lease' || change === 'takeover') {
        expect(result.outcome).toBe('outcome_unknown')
        expect(f.state()).toBe('claimed')
      } else {
        expect(result).toEqual({ outcome: 'failed',
          code: change === 'binding' ? 'RECIPIENT_IDENTITY_CHANGED' : 'NOTIFICATION_INELIGIBLE' })
        expect(f.state()).toBe('failed')
      }
      expect(lock).toHaveBeenCalledOnce()
      expect(transport).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0)
    } finally {
      now.mockRestore()
      lock.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('turning the kind gate OFF while claim is in flight prevents sending and keeps the fence', async () => {
    const f = fixture()
    const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async (sql, params) => {
      const result = await original(sql, params)
      if (sql.includes(':claim')) f.options.env.ELEARNING_ASSIGNMENT_ENABLED = 'false'
      return result
    })
    expect(await dispatchElearningNotification(f.db, input, f.options))
      .toEqual({ outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' })
    expect(f.state()).toBe('claimed')
    expect(f.send).not.toHaveBeenCalled()
  })

  it('enrollment messages do not depend on the unrelated assessment or assignment gates', async () => {
    const f = fixture()
    f.options.env.ELEARNING_ASSIGNMENT_ENABLED = 'false'
    expect(await dispatchElearningNotification(f.db, {
      ...input, assignmentMemberId: null, kind: 'training_available',
    }, f.options)).toEqual({ outcome: 'sent' })
  })

  it('training messages enforce their source capability before SQL and after claim', async () => {
    for (const assignmentMemberId of [input.assignmentMemberId, null]) {
      const key = assignmentMemberId === null ? 'ELEARNING_ENROLLMENT_ENABLED' : 'ELEARNING_ASSIGNMENT_ENABLED'
      const training = { ...input, assignmentMemberId, kind: 'training_available' as const }
      const disabled = fixture()
      disabled.options.env[key] = 'false'
      expect(await dispatchElearningNotification(disabled.db, training, disabled.options))
        .toEqual({ outcome: 'retryable', code: 'NOTIFICATION_DISABLED' })
      expect(disabled.query).not.toHaveBeenCalled()
      const f = fixture()
      const original = f.query.getMockImplementation()!
      f.query.mockImplementation(async (sql, params) => {
        const result = await original(sql, params)
        if (sql.includes(':claim')) f.options.env[key] = 'false'
        return result
      })
      expect(await dispatchElearningNotification(f.db, training, f.options))
        .toEqual({ outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' })
      expect(f.send).not.toHaveBeenCalled()
    }
  })

  it('never retries an uncertain send even when a worker is reclaimed', async () => {
    const f = fixture()
    f.send.mockRejectedValue(new Error('private provider response'))
    expect(await dispatchElearningNotification(f.db, input, f.options))
      .toEqual({ outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' })
    expect(await dispatchElearningNotification(f.db, input, f.options))
      .toEqual({ outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' })
    expect(f.send).toHaveBeenCalledTimes(1)
  })

  it('preflight failure remains safely retryable before claiming', async () => {
    const f = fixture()
    const prepare = vi.fn(async () => ({ outcome: 'retryable' as const, code: 'NOTIFICATION_CONFIG_UNAVAILABLE' }))
    expect(await dispatchElearningNotification(f.db, input, { ...f.options, prepare }))
      .toEqual({ outcome: 'retryable', code: 'NOTIFICATION_CONFIG_UNAVAILABLE' })
    expect(f.state()).toBe('idle')
    expect(await dispatchElearningNotification(f.db, input, f.options)).toEqual({ outcome: 'sent' })
    expect(f.send).toHaveBeenCalledTimes(1)
  })
  it('a database read failure before the effect fence is safe to retry', async () => {
    const f = fixture()
    f.query.mockRejectedValueOnce(new Error('private diagnostics'))
    expect(await dispatchElearningNotification(f.db, input, f.options))
      .toEqual({ outcome: 'retryable', code: 'NOTIFICATION_DISPATCH_UNAVAILABLE' })
    expect(f.send).not.toHaveBeenCalled()
    expect(await dispatchElearningNotification(f.db, input, f.options)).toEqual({ outcome: 'sent' })
  })

  it('ends a reminder of an assignment that is not the recipient\'s at once, and tries one it cannot read again', async () => {
    const assigned = {
      member_id: input.assignmentMemberId, assignment_id: input.deliveryId, course_version_id: input.deliveryId, user_id: input.recipientUserId,
      revoked_at: null, deadline: '2026-09-09T00:00:00.000Z', course_head_status: 'active', video_status: 'in_progress', exam_status: 'started', passed: false,
    }
    const dispatched = async (rows: () => object[]) => {
      const f = fixture()
      const query = f.query.getMockImplementation()!
      f.query.mockImplementation(async (sql, params) => sql.includes('load-candidate') ? { rows: rows(), rowCount: 1 } as never : query(sql, params))
      const outcome = await dispatchElearningNotification(f.db, input, { env: f.options.env, prepare: f.prepare })
      return [outcome, f.send.mock.calls.length]
    }
    const ineligible = { outcome: 'failed', code: 'NOTIFICATION_INELIGIBLE' }
    expect(await dispatched(() => [assigned])).toEqual([{ outcome: 'sent' }, 1])
    expect(await dispatched(() => [{ ...assigned, user_id: 'somebody-else' }])).toEqual([ineligible, 0])
    expect(await dispatched(() => [])).toEqual([ineligible, 0])
    expect(await dispatched(() => { throw new Error('unavailable') })).toEqual([{ outcome: 'retryable', code: 'NOTIFICATION_DISPATCH_UNAVAILABLE' }, 0])
  })

  it('rechecks eligibility after slow configuration/token preparation', async () => {
    const f = fixture()
    f.eligible.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await dispatchElearningNotification(f.db, input, f.options))
      .toEqual({ outcome: 'failed', code: 'NOTIFICATION_INELIGIBLE' })
    expect(f.state()).toBe('idle')
    expect(f.send).not.toHaveBeenCalled()
  })

  it('cross-org/recipient or nonexistent delivery never reaches the provider', async () => {
    const f = fixture()
    f.query.mockResolvedValue({ rows: [], rowCount: 0 })
    expect(await dispatchElearningNotification(f.db, input, f.options))
      .toEqual({ outcome: 'failed', code: 'NOTIFICATION_NOT_FOUND' })
    expect(f.prepare).not.toHaveBeenCalled()
  })

  it('rejects invalid effect keys, kinds and lease identities before SQL', async () => {
    for (const changed of [
      { idempotencyKey: 'other' }, { kind: 'unknown' }, { workerId: undefined }, { workerId: ' ' },
      { claimAttempt: undefined }, { claimAttempt: 0 }, { claimAttempt: 1.5 }, { claimAttempt: '2' },
    ]) {
      const f = fixture()
      expect(await dispatchElearningNotification(f.db, { ...input, ...changed } as typeof input, f.options))
        .toEqual({ outcome: 'failed', code: 'NOTIFICATION_INPUT_INVALID' })
      expect(f.query).not.toHaveBeenCalled()
    }
  })

  it('an unknown finalize outcome cannot make a sent message resendable', async () => {
    const f = fixture()
    const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async (sql, params) => {
      if (sql.includes(':finalize')) throw new Error('private database diagnostic')
      return original(sql, params)
    })
    expect(await dispatchElearningNotification(f.db, input, f.options))
      .toEqual({ outcome: 'outcome_unknown', code: 'NOTIFICATION_DISPATCH_UNAVAILABLE' })
    expect(await dispatchElearningNotification(f.db, input, f.options))
      .toEqual({ outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' })
    expect(f.send).toHaveBeenCalledTimes(1)
  })
})
