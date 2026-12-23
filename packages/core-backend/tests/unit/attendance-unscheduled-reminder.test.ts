import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AttendanceScheduler,
  resolveUnscheduledReminderJob,
} from '../../src/services/AttendanceScheduler'
import type { AttendanceExpiryService } from '../../src/services/AttendanceExpiryService'
import {
  UnscheduledReminderService,
  clampLookaheadDays,
  type UnscheduledReminderQuery,
} from '../../src/services/UnscheduledReminderService'

const emptyQuery: UnscheduledReminderQuery = async () => ({ rows: [] })
const fixedNow = () => new Date('2026-06-04T23:30:00.000Z')

describe('clampLookaheadDays (⑤ window math)', () => {
  it('defaults non-finite/undefined to 1 and clamps to [1,14]', () => {
    expect(clampLookaheadDays(undefined)).toBe(1)
    expect(clampLookaheadDays(Number.NaN)).toBe(1)
    expect(clampLookaheadDays(0)).toBe(1)
    expect(clampLookaheadDays(-5)).toBe(1)
    expect(clampLookaheadDays(1)).toBe(1)
    expect(clampLookaheadDays(3)).toBe(3)
    expect(clampLookaheadDays(2.9)).toBe(2)
    expect(clampLookaheadDays(99)).toBe(14)
  })
})

describe('UnscheduledReminderService.computeTargetDate', () => {
  it("is today's UTC date + lookaheadDays (tz-agnostic, end-of-day UTC has no off-by-one)", () => {
    expect(new UnscheduledReminderService({ enforceSessionOrg: false, query: emptyQuery, now: fixedNow, lookaheadDays: 1 }).computeTargetDate()).toBe('2026-06-05')
    expect(new UnscheduledReminderService({ enforceSessionOrg: false, query: emptyQuery, now: fixedNow, lookaheadDays: 3 }).computeTargetDate()).toBe('2026-06-07')
    // default lookahead = 1
    expect(new UnscheduledReminderService({ enforceSessionOrg: false, query: emptyQuery, now: fixedNow }).computeTargetDate()).toBe('2026-06-05')
  })
})

describe('UnscheduledReminderService.run (claim + C5 outbox production)', () => {
  it('claims candidates and produces delivery rows for claimed dispatches', async () => {
    let insertCalls = 0
    let deliveryCalls = 0
    const query: UnscheduledReminderQuery = async (sql) => {
      if (sql.includes('INSERT INTO attendance_unscheduled_reminder_dispatch')) {
        insertCalls += 1
        return {
          rows: [
            { id: '00000000-0000-0000-0000-000000000001', org_id: 'default', user_id: 'u1', target_date: '2026-06-05', reminder_type: 'unscheduled' },
            { id: '00000000-0000-0000-0000-000000000002', org_id: 'default', user_id: 'u2', target_date: '2026-06-05', reminder_type: 'unscheduled' },
          ] as never,
        }
      }
      if (sql.includes('FROM attendance_unscheduled_reminder_dispatch d') && sql.includes('NOT EXISTS')) {
        return {
          rows: [
            { id: '00000000-0000-0000-0000-000000000001', org_id: 'default', user_id: 'u1', target_date: '2026-06-05', reminder_type: 'unscheduled' },
            { id: '00000000-0000-0000-0000-000000000002', org_id: 'default', user_id: 'u2', target_date: '2026-06-05', reminder_type: 'unscheduled' },
          ] as never,
        }
      }
      if (sql.includes('INSERT INTO attendance_notification_deliveries')) {
        deliveryCalls += 1
        return { rows: [{ id: `delivery-${deliveryCalls}-1` }, { id: `delivery-${deliveryCalls}-2` }] as never }
      }
      return { rows: [] }
    }
    const svc = new UnscheduledReminderService({ enforceSessionOrg: false, query, now: fixedNow, lookaheadDays: 1 })
    const result = await svc.run()
    expect(result).toEqual({ targetDate: '2026-06-05', claimed: 2, deliveries: 2 })
    expect(insertCalls).toBe(1)
    expect(deliveryCalls).toBe(1)
  })

  it('claims/reconciles nothing → produces no deliveries', async () => {
    const svc = new UnscheduledReminderService({ enforceSessionOrg: false, query: emptyQuery, now: fixedNow })
    expect(await svc.run()).toEqual({ targetDate: '2026-06-05', claimed: 0, deliveries: 0 })
  })

  it('re-entrancy guard: a second run while the first is in-flight is an immediate no-op', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const query: UnscheduledReminderQuery = async (sql) => {
      if (sql.includes('INSERT')) { await gate; return { rows: [{ org_id: 'default', user_id: 'u1' }] as never } }
      return { rows: [] }
    }
    const svc = new UnscheduledReminderService({ enforceSessionOrg: false, query, now: fixedNow })
    const first = svc.run()
    const second = await svc.run() // running guard → returns before touching the DB
    expect(second).toEqual({ targetDate: '2026-06-05', claimed: 0, deliveries: 0 })
    release()
    expect((await first).claimed).toBe(1)
  })
})

describe('AttendanceScheduler.runCycle (⑤ second job)', () => {
  afterEach(() => { delete process.env.ATTENDANCE_UNSCHEDULED_REMINDER_ENABLED })

  function expirySpy(): { service: AttendanceExpiryService; calls: () => number } {
    let calls = 0
    return {
      service: { async expireCompTimeBalances() { calls += 1; return [] } } as unknown as AttendanceExpiryService,
      calls: () => calls,
    }
  }

  it('runs expiry then the reminder job, and isolates a failing reminder from expiry', async () => {
    const exp = expirySpy()
    let reminderCalls = 0
    const reminderJob = { async run() { reminderCalls += 1; throw new Error('reminder boom') } }
    const scheduler = new AttendanceScheduler({ expiryService: exp.service, reminderJob })
    await expect(scheduler.runCycle()).resolves.toBeUndefined() // failure swallowed
    expect(exp.calls()).toBe(1)
    expect(reminderCalls).toBe(1)
  })

  it('without a reminderJob runs expiry only (④ unchanged)', async () => {
    const exp = expirySpy()
    const scheduler = new AttendanceScheduler({ expiryService: exp.service })
    await scheduler.runCycle()
    expect(exp.calls()).toBe(1)
  })
})

describe('resolveUnscheduledReminderJob (⑤ opt-in, default OFF)', () => {
  afterEach(() => { delete process.env.ATTENDANCE_UNSCHEDULED_REMINDER_ENABLED })

  it('returns null unless ATTENDANCE_UNSCHEDULED_REMINDER_ENABLED=true', () => {
    delete process.env.ATTENDANCE_UNSCHEDULED_REMINDER_ENABLED
    expect(resolveUnscheduledReminderJob(false)).toBeNull()
    process.env.ATTENDANCE_UNSCHEDULED_REMINDER_ENABLED = 'true'
    expect(resolveUnscheduledReminderJob(false)).not.toBeNull()
  })
})

describe('unscheduled reminder org isolation', () => {
  const org = 'org-a'
  const target = '2026-06-05'
  const memberships = [
    { kind: 'member', org, active: true, userActive: true },
    { kind: 'moved', org: 'org-b', active: true, userActive: true },
    { kind: 'inactive-membership', org, active: false, userActive: true },
    { kind: 'inactive-user', org, active: true, userActive: false },
    { kind: 'case-variant', org: 'ORG-A', active: true, userActive: true },
  ]
  const dispatches = memberships.map(({ kind }) => ({
    org_id: org, user_id: 'subject-' + kind, id: 'dispatch-' + kind, target_date: target, reminder_type: 'unscheduled',
  }))

  // Model the row-value IN in each SQL clause independently. PostgreSQL exercises the complete
  // INSERT/repair queries and their persisted JSON in the integration suite.
  function allowed(sql: string, clause: string, member: typeof memberships[number]) {
    const start = sql.indexOf(clause + ' IN (')
    if (start < 0) return true
    const subquery = sql.slice(start + clause.length + 5).split(')')[0].replace(/\s+/g, ' ').trim()
    expect(subquery).toContain('SELECT uo.org_id, uo.user_id FROM user_orgs uo JOIN users u ON u.id = uo.user_id')
    return member.org === org && (!subquery.includes('uo.is_active = true') || member.active)
      && (!subquery.includes('u.is_active = true') || member.userActive)
  }

  function fixture(enforceSessionOrg: boolean) {
    const deliveries: { subject: string; recipient: string; status: string }[] = []
    const query: UnscheduledReminderQuery = async <T>(sql: string, params?: unknown[]) => {
      if (sql.includes('FROM eligible e')) {
        return { rows: dispatches.filter((_, i) => allowed(sql, 'AND (e.org_id, e.user_id)', memberships[i])) as T[] }
      }
      if (sql.includes('ORDER BY d.created_at')) {
        return { rows: dispatches.filter((_, i) => allowed(sql, 'AND (d.org_id, d.user_id)', memberships[i])) as T[] }
      }
      if (sql.includes('INSERT INTO attendance_notification_deliveries')) {
        const ids = params?.[0] as string[]
        for (const [i, dispatch] of dispatches.entries()) {
          if (!ids.includes(dispatch.id) || !allowed(sql, 'AND (org_id, user_id)', memberships[i])) continue
          const recipients = [
            { id: dispatch.user_id, membership: memberships[i] },
            ...['owner', 'sub_owner'].flatMap(role => memberships.map(membership => ({ id: role + '-' + membership.kind, membership }))),
          ]
          for (const { id, membership } of recipients) {
            if (allowed(sql, 'WHERE (r.org_id, r.recipient_user_id)', membership)) {
              deliveries.push({ subject: dispatch.user_id, recipient: id, status: membership.userActive ? 'pending' : 'skipped' })
            }
          }
        }
        return { rows: deliveries.map((_, i) => ({ id: String(i) })) as T[] }
      }
      throw new Error('Unexpected unscheduled reminder query')
    }
    return { service: new UnscheduledReminderService({ query, enforceSessionOrg, now: fixedNow }), deliveries }
  }

  it.each([undefined, 'false', 'true', null])('refuses policy %j before querying', (policy) => {
    const query = vi.fn(async () => { throw new Error('Unexpected database access') })
    expect(() => new UnscheduledReminderService({ query, enforceSessionOrg: policy as unknown as boolean })).toThrow(/explicit membership policy/)
    expect(query).not.toHaveBeenCalled()
  })

  it('only scans, claims and repairs dispatches for active subjects in the exact org', async () => {
    const { service } = fixture(true)
    expect(await service.scanCandidates(target)).toEqual([{ orgId: org, userId: 'subject-member' }])
    expect(await service.claimDispatches(target)).toEqual([dispatches[0]])
    expect(await service.findDispatchesMissingDeliveries()).toEqual([dispatches[0]])
  })

  it('rechecks subjects at enqueue and writes only active subject, owner and sub-owner recipients', async () => {
    const { service, deliveries } = fixture(true)
    // Deliberately pass stale dispatch IDs, as if subjects had moved after repair selected them.
    expect(await service.produceDeliveriesForDispatches(dispatches)).toBe(3)
    expect(deliveries).toEqual(['subject-member', 'owner-member', 'sub_owner-member'].map(recipient => ({
      subject: 'subject-member', recipient, status: 'pending',
    })))
  })

  it('off keeps moved subjects and managers pending, and inactive recipients skipped', async () => {
    const { service, deliveries } = fixture(false)
    expect(await service.run()).toEqual({ targetDate: target, claimed: 5, deliveries: 55 })
    expect(deliveries).toContainEqual({ subject: 'subject-moved', recipient: 'owner-moved', status: 'pending' })
    expect(deliveries).toContainEqual({ subject: 'subject-member', recipient: 'sub_owner-inactive-user', status: 'skipped' })
  })

  it('off preserves scan, claim, repair and delivery SQL bytes and binds from 97f9ea83f', async () => {
    const calls: unknown[] = []
    const query: UnscheduledReminderQuery = async <T>(sql: string, params?: unknown[]) => {
      calls.push([createHash('sha256').update(sql).digest('hex'), params])
      return { rows: [{ id: 'dispatch-a' }] as T[] }
    }
    const service = new UnscheduledReminderService({ enforceSessionOrg: false, query, now: fixedNow })
    await service.scanCandidates(target)
    await service.run()
    expect(calls).toEqual([
      ['1e41a9b73d32dfa24cbfb0da322b528d56752aa2ce9d3df7e711315013c469ec', [target]],
      ['d46fc679d0a8e39d474fc1622a42bd139692123c6e6b16d6e128f9c242ff58cd', [target]],
      ['d8e57b51e717ec5641144b6d83d5ea9be90ed144a5944eee7737c2647c64f8a1', undefined],
      ['ada72fd56c16819446c0cf49dc758cd736eeb4dd11f90995bdce77ac5eb7c92d', [['dispatch-a']]],
    ])
  })
})
