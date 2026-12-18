import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readAttendanceSessionOrgEnforceFlagV1 } from '../../src/attendance/notification-membership'
import * as pg from '../../src/db/pg'
import { resolveAttendanceNotificationJobs } from '../../src/services/AttendanceScheduler'
import {
  AttendanceNotificationDeliveryWorker, DeterministicFakeAttendanceDeliveryChannel,
  DingTalkAttendanceDeliveryChannel, EmailAttendanceDeliveryChannel, WeComAttendanceDeliveryChannel,
  type AttendanceDeliveryChannel, type AttendanceNotificationDeliveryQuery,
} from '../../src/services/AttendanceNotificationDeliveryWorker'

const timestamp = '2026-06-15T12:00:00.000Z'
const recipient = 'manager'
const org = 'org-A'
const dingtalk = 'dingtalk_work_notification'
const wecom = 'wecom_work_notification'
const delivery = {
  id: 'delivery', org_id: org, recipient_user_id: recipient, recipient_role: 'owner',
  source_type: 'unscheduled_reminder', source_id: 'dispatch', source_key: 'source',
  attempt_count: 1, payload: { subjectUserId: 'subject' }, channel: dingtalk,
}

type Membership = { org: string; activeMembership: boolean; activeUser: boolean }
const member = { org, activeMembership: true, activeUser: true }
const cases = [
  ['moved', { ...member, org: 'org-B' }],
  ['inactive membership', { ...member, activeMembership: false }],
  ['inactive user', { ...member, activeUser: false }],
  ['case-variant org', { ...member, org: 'org-a' }],
] as const

function queryHarness(channel: string, membership: Membership | 'unavailable') {
  const calls: Array<{ sql: string; binds: unknown[] }> = []
  const query: AttendanceNotificationDeliveryQuery = async <T>(sql: string, binds: unknown[] = []) => {
    calls.push({ sql, binds })
    if (sql.includes('FOR UPDATE SKIP LOCKED')) return { rows: [{ ...delivery, channel } as T] }
    if (sql.includes('UPDATE attendance_notification_deliveries')) return { rows: [], rowCount: 1 }
    if (sql.includes('FROM user_orgs uo')) {
      if (membership === 'unavailable') throw new Error('test lookup unavailable')
      // Model the filters actually present in the SELECT and bind the row's recipient and org.
      const exactOrg = sql.includes('uo.org_id = $2')
      const qualifies = binds[0] === recipient
        && (exactOrg ? membership.org === binds[1] : membership.org.toLowerCase() === String(binds[1]).toLowerCase())
        && (!sql.includes('uo.is_active = true') || membership.activeMembership)
        && (!sql.includes('u.is_active = true') || membership.activeUser)
      return { rows: qualifies ? [{ org_id: membership.org, user_id: recipient } as T] : [] }
    }
    throw new Error('unexpected worker SQL')
  }
  return { calls, query }
}

function worker(enforceSessionOrg: boolean, channel: AttendanceDeliveryChannel, query: AttendanceNotificationDeliveryQuery) {
  return new AttendanceNotificationDeliveryWorker({
    enforceSessionOrg, channels: [channel], query, quietHours: null, now: () => new Date(timestamp), workerId: 'worker',
  })
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('attendance send-time org membership', () => {
  describe.each([dingtalk, wecom])('%s', (channelName) => {
    it.each(cases)('skips %s before directory, configuration, token or send', async (_kind, membership) => {
      const unreachable = vi.fn(async (): Promise<never> => { throw new Error('unexpected channel call') })
      const dependencies = { query: unreachable, readConfig: unreachable, fetchAccessToken: unreachable }
      const channel = channelName === dingtalk
        ? new DingTalkAttendanceDeliveryChannel({ ...dependencies, sendWorkNotification: unreachable, sendWorkNotificationActionCard: unreachable })
        : new WeComAttendanceDeliveryChannel({ ...dependencies, sendTextMessage: unreachable, sendTextCardMessage: unreachable })
      const send = vi.spyOn(channel, 'send')
      const { calls, query } = queryHarness(channelName, membership)
      expect(await worker(true, channel, query).runBatch()).toMatchObject({ claimed: 1, skipped: 1, failed: 0, sent: 0 })
      expect(calls).toHaveLength(3)
      expect(calls[1].binds).toEqual([recipient, org])
      expect(calls[1].sql).toContain('JOIN users u ON u.id = uo.user_id')
      expect(calls[1].sql).toContain('uo.user_id = $1')
      expect(calls[2].sql).toContain("SET status = 'skipped'")
      expect(calls[2].binds).toEqual(['delivery', 'recipient_inactive_or_missing', timestamp, 'worker', 1])
      expect(send).not.toHaveBeenCalled()
      expect(unreachable).not.toHaveBeenCalled()
    })

    it('sends an active member the claimed message unchanged', async () => {
      const channel = { name: channelName, send: vi.fn(async () => ({ ok: true as const })) }
      const { query } = queryHarness(channelName, member)
      expect(await worker(true, channel, query).runBatch()).toMatchObject({ sent: 1, skipped: 0 })
      expect(channel.send.mock.calls).toEqual([[
        { id: 'delivery', orgId: org, recipientUserId: recipient, recipientRole: 'owner', sourceType: 'unscheduled_reminder',
          sourceId: 'dispatch', sourceKey: 'source', payload: delivery.payload, channel: channelName },
      ]])
    })
  })

  it('policy off sends a moved manager through the deterministic fake with the base SQL and binds', async () => {
    const channel = new DeterministicFakeAttendanceDeliveryChannel()
    const send = vi.spyOn(channel, 'send')
    const { calls, query } = queryHarness(dingtalk, cases[0][1])
    expect(await worker(false, channel, query).runBatch()).toEqual({ claimed: 1, sent: 1, retrying: 0, failed: 0, skipped: 0 })
    expect(send).toHaveBeenCalledTimes(1)
    // SHA-256 of the complete claimDueDeliveries and markSent statements at 97f9ea83f.
    expect(calls.map(({ sql, binds }) => [createHash('sha256').update(sql).digest('hex'), binds])).toEqual([
      ['0c780071a124ed9a39311d915e046e9d8d821d0c81434e70f6d388cba6512824', [timestamp, 50, 60_000, 'worker']],
      ['a15ed1b5ee0040323daa30b55b14e5ccbdf9e7299173fb3073f5dd5834de9a74', ['delivery', timestamp, 'worker', 1]],
    ])
  })

  it.each([false, true])('leaves email membership and terminal status to its channel with enforce=%s', async (enforce) => {
    const emailQuery = vi.fn(async () => ({ rows: [] }))
    const transport = vi.fn()
    const channel = new EmailAttendanceDeliveryChannel({ query: emailQuery, createTransport: transport })
    const { calls, query } = queryHarness(channel.name, 'unavailable')
    expect(await worker(enforce, channel, query).runBatch()).toMatchObject({ failed: 1, sent: 0, skipped: 0 })
    expect(calls).toHaveLength(2)
    expect(calls[1].binds[1]).toContain('email_recipient_unresolved')
    expect(emailQuery).toHaveBeenCalledWith(expect.stringContaining('JOIN user_orgs'), [recipient, org])
    expect(transport).not.toHaveBeenCalled()
  })

  it('retries an unavailable membership lookup with a fixed reason before a send', async () => {
    const channel = new DeterministicFakeAttendanceDeliveryChannel()
    const send = vi.spyOn(channel, 'send')
    const { calls, query } = queryHarness(dingtalk, 'unavailable')
    expect(await worker(true, channel, query).runBatch()).toMatchObject({ retrying: 1, sent: 0, skipped: 0 })
    expect(calls.at(-1)?.binds).toContain('attendance_recipient_membership_lookup_failed')
    expect(send).not.toHaveBeenCalled()
  })

  it.each([undefined, null, 'true', 'false', 1])('refuses invalid policy %s before any query', (policy: unknown) => {
    const query = vi.fn()
    expect(() => new AttendanceNotificationDeliveryWorker({ query, enforceSessionOrg: policy as boolean })).toThrow(TypeError)
    expect(query).not.toHaveBeenCalled()
  })
})

describe('attendance notification job registration', () => {
  it.each([undefined, '', 'false', 'TRUE', 'True', ' true', 'true ', '1', 'true'])('reads the exact enforcement literal for %j', (value) => {
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', value)
    expect(readAttendanceSessionOrgEnforceFlagV1()).toBe(value === 'true')
  })

  it.each([true, false])('passes policy %s at construction to every job and retains it across ticks', async (enforce) => {
    vi.stubEnv('ATTENDANCE_UNSCHEDULED_REMINDER_ENABLED', 'true')
    vi.stubEnv('ATTENDANCE_COMP_TIME_EXPIRY_REMINDER_ENABLED', 'true')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_DELIVERY_WORKER_ENABLED', 'true')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_FAKE_CHANNEL_ENABLED', 'true')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED', 'false')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_WECOM_ENABLED', 'false')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_EMAIL_ENABLED', 'false')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_QUIET_HOURS', '')
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
    const trace: string[] = []
    vi.spyOn(pg, 'query').mockImplementation(async (sql) => {
      trace.push(sql)
      return { command: 'SELECT', rows: sql.includes('FOR UPDATE SKIP LOCKED') ? [delivery] : [], rowCount: 1, oid: 0, fields: [] }
    })
    const jobs = resolveAttendanceNotificationJobs()
    expect(jobs.map(job => job.name)).toEqual(['unscheduled-reminder', 'comp-time-expiry-reminder', 'attendance-notification-delivery'])
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(!enforce))
    for (const job of jobs) {
      trace.length = 0
      await job.run()
      expect(trace.some(sql => sql.includes('FROM user_orgs')), job.name).toBe(enforce)
    }
  })
})
