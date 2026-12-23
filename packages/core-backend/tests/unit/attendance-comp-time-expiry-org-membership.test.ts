import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  CompTimeExpiryReminderService,
  type CompTimeExpiryReminderQuery,
} from '../../src/services/CompTimeExpiryReminderService'

vi.mock('../../src/services/AttendanceNotificationDeliveryWorker', () => ({
  resolveAttendanceDefaultDeliveryChannel: () => 'dingtalk_work_notification',
}))

const org = 'org-a'
const now = () => new Date('2026-07-01T00:00:00.000Z')
const members = {
  member: { org, membershipActive: true, userActive: true },
  moved: { org: 'org-b', membershipActive: true, userActive: true },
  inactiveMembership: { org, membershipActive: false, userActive: true },
  inactiveUser: { org, membershipActive: true, userActive: false },
  caseVariant: { org: 'Org-A', membershipActive: true, userActive: true },
}
type Kind = keyof typeof members

const activePairs = [
  'SELECT uo.org_id, uo.user_id FROM user_orgs uo',
  'JOIN users u ON u.id = uo.user_id WHERE uo.is_active = true AND u.is_active = true',
].join(' ')
const subjectFilter = ` AND (b.org_id, b.user_id) IN (${activePairs})`
const recipientFilter = ` WHERE (c.org_id, c.recipient_user_id) IN (${activePairs})`
const compact = (sql: string) => sql.replace(/\s+/g, ' ').trim()

// Model the two relations separately so a missing subject guard still exposes that
// subject's identity to a valid manager, even with the recipient guard in place.
function fixture(subjectKind: Kind, managerKind: Kind, enforceSessionOrg: boolean) {
  const queries: Array<{ sql: string; params?: unknown[] }> = []
  const deliveries: Array<{ recipient: string; status: string; subjectUserId: string }> = []
  const query: CompTimeExpiryReminderQuery = async <T>(sql: string, params?: unknown[]) => {
    queries.push({ sql, params })
    const subjectId = `subject-${subjectKind}`
    const recipientId = `manager-${managerKind}`
    const balance = { user_id: subjectId, org_id: org, remaining_minutes: 60, balance_id: 'lot-a' }
    const member = (kind: Kind) => {
      const row = members[kind]
      return row.org === org && row.membershipActive && row.userActive
    }
    const statement = compact(sql)
    const guardedSubject = statement.includes(subjectFilter)
    const guardedRecipient = statement.includes(recipientFilter)
    if (guardedSubject && !member(subjectKind)) return { rows: [] }
    if (!sql.includes('INSERT INTO attendance_notification_deliveries')) return { rows: [balance] as T[] }
    for (const [id, kind] of [[subjectId, subjectKind], [recipientId, managerKind]] as const) {
      if (guardedRecipient && !member(kind)) continue
      deliveries.push({ recipient: id, status: members[kind].userActive ? 'pending' : 'skipped', subjectUserId: subjectId })
    }
    return { rows: deliveries.map((_, i) => ({ id: String(i) })) as T[] }
  }
  const service = new CompTimeExpiryReminderService({ query, now, enforceSessionOrg })
  return { service, queries, deliveries }
}

describe('comp-time expiry outbox org membership', () => {
  const nonMembers: Kind[] = ['moved', 'inactiveMembership', 'inactiveUser', 'caseVariant']

  it('keeps the pending deliveries and subject payload for active members', async () => {
    const on = fixture('member', 'member', true)
    const off = fixture('member', 'member', false)
    expect(await on.service.run()).toEqual({ candidates: 1, deliveries: 2 })
    await off.service.run()
    expect(on.queries.map(({ sql }) => compact(sql).replace(subjectFilter, '').replace(recipientFilter, '')))
      .toEqual(off.queries.map(({ sql }) => compact(sql)))
    expect(on.deliveries).toEqual(off.deliveries)
    expect(on.deliveries).toEqual([
      { recipient: 'subject-member', status: 'pending', subjectUserId: 'subject-member' },
      { recipient: 'manager-member', status: 'pending', subjectUserId: 'subject-member' },
    ])
  })

  it.each(nonMembers)('omits the %s manager entirely', async (kind) => {
    const { service, deliveries } = fixture('member', kind, true)
    expect(await service.run()).toEqual({ candidates: 1, deliveries: 1 })
    expect(deliveries).toEqual([{ recipient: 'subject-member', status: 'pending', subjectUserId: 'subject-member' }])
  })

  it.each(nonMembers)('omits the %s subject from candidates, deliveries and payloads', async (kind) => {
    const { service, deliveries } = fixture(kind, 'member', true)
    expect(await service.run()).toEqual({ candidates: 0, deliveries: 0 })
    expect(deliveries).toEqual([])
  })

  it('preserves both baseline SQL statements, binds and legacy non-member rows with policy off', async () => {
    const { service, queries, deliveries } = fixture('moved', 'inactiveUser', false)
    expect(await service.run()).toEqual({ candidates: 1, deliveries: 2 })
    expect(deliveries).toEqual([
      { recipient: 'subject-moved', status: 'pending', subjectUserId: 'subject-moved' },
      { recipient: 'manager-inactiveUser', status: 'skipped', subjectUserId: 'subject-moved' },
    ])
    // SHA-256 of each unmodified query string captured from 97f9ea83f at the default channel.
    expect(queries.map(({ sql }) => createHash('sha256').update(sql).digest('hex'))).toEqual([
      'c874f58b1b20981ae1e7a830367f800e932735f49e1e3c23056476e557c4cff6',
      '65b78d89dda0ca0206add4850dc0f96ffa71c55d8fff5c5e17286ae929cd1ce9',
    ])
    expect(queries.map(({ params }) => params)).toEqual([[now().toISOString(), 7], [now().toISOString(), 7]])
  })

  it.each([{}, { enforceSessionOrg: 'true' }])('refuses a missing or non-boolean policy before querying (%j)', (policy) => {
    const query = vi.fn()
    // @ts-expect-error Simulate a JS caller supplying an invalid policy.
    expect(() => new CompTimeExpiryReminderService({ query, ...policy })).toThrow('explicit membership policy')
    expect(query).not.toHaveBeenCalled()
  })
})
