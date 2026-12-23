import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import {
  buildApprovalCountsUpdatedPayload,
  computeApprovalPendingCounts,
  publishApprovalCountsUpdate,
  type ApprovalCountQuery,
} from '../../src/services/approval-realtime'
import { attendanceRequestPartyExclusionCondition, buildApprovalPendingConditions } from '../../src/services/approval-pending-query'

describe('approval realtime count publisher', () => {
  it('computes pending and unread counts with user, role, and source filters', async () => {
    const query = vi.fn<ApprovalCountQuery>(async (_sql, params) => {
      expect(params).toEqual(['u1', ['finance'], ['attendance:approve'], 'platform'])
      return { rows: [{ count: '4', unread_count: '2' }] }
    })

    const counts = await computeApprovalPendingCounts(query, {
      userId: 'u1',
      roles: ['', 'finance', '   '],
      permissions: ['attendance:approve', ''],
      sourceSystem: 'platform',
    })

    expect(counts).toEqual({ count: 4, unreadCount: 2 })
    const [sql] = query.mock.calls[0]
    expect(sql).toContain('NOT EXISTS')
    expect(sql).toContain('handler')
    expect(sql).toContain('COUNT(DISTINCT a.instance_id)::text AS count')
    expect(sql).toContain('FILTER (WHERE r.instance_id IS NULL)::text AS unread_count')
    expect(query.mock.calls[0][0]).toContain(`assignment_type = 'source_queue'`)
    expect(query.mock.calls[0][0]).toContain(`COALESCE(i.source_system, 'platform') = $4`)
  })

  it('leaves attendance requests out of the count for their employee, counterparty and filer, like the shared pending query', async () => {
    const query = vi.fn<ApprovalCountQuery>(async () => ({ rows: [{ count: '0', unread_count: '0' }] }))
    await computeApprovalPendingCounts(query, { userId: 'u1' })
    const exclusion = attendanceRequestPartyExclusionCondition('i', '$1')
    expect(exclusion).toContain('party_request.user_id = $1')
    expect(exclusion).toContain('party_swap.counterparty_user_id = $1')
    expect(exclusion).toContain('party_creation.created_by = $1')
    expect(exclusion).toContain('party_receipt.actor_id = $1')
    expect(query.mock.calls[0][0]).toContain(exclusion)
    const shared = buildApprovalPendingConditions({ actorId: 'u1', roles: [], permissions: [] }, null)
    expect(shared.whereSql).toContain(exclusion)
    expect(shared.params).toEqual(['u1', ['__none__'], ['__none__']])
  })

  it('keeps the plugin inbox and the core pending query on the same request-party test', () => {
    const { attendanceRequestPartySql } = createRequire(import.meta.url)(
      '../../../../plugins/plugin-attendance/lib/approval-inbox.cjs',
    ) as { attendanceRequestPartySql: (alias: string, actorParam: string) => string }
    const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim()
    // The core condition finds the request from the instance; both copies then apply the same
    // employee / counterparty / filer test to it.
    const plugin = normalize(attendanceRequestPartySql('party_request', '$7'))
    const core = normalize(attendanceRequestPartyExclusionCondition('i', '$7'))
    expect(plugin.startsWith('(party_request.user_id = $7 OR EXISTS')).toBe(true)
    expect(core).toContain(`AND ${plugin}`)
  })

  it('publishes all/platform/plm count snapshots to the current user room', async () => {
    const query = vi.fn<ApprovalCountQuery>(async (_sql, params) => {
      const sourceSystem = params[3]
      if (sourceSystem === 'platform') return { rows: [{ count: '2', unread_count: '1' }] }
      if (sourceSystem === 'plm') return { rows: [{ count: '1', unread_count: '1' }] }
      return { rows: [{ count: '3', unread_count: '2' }] }
    })
    const payload = await buildApprovalCountsUpdatedPayload({
      userId: 'u1',
      roles: ['finance'],
      reason: 'mark-read',
      query,
    })

    expect(payload).toMatchObject({
      count: 3,
      unreadCount: 2,
      sourceSystem: 'all',
      reason: 'mark-read',
      countsBySourceSystem: {
        all: { count: 3, unreadCount: 2 },
        platform: { count: 2, unreadCount: 1 },
        plm: { count: 1, unreadCount: 1 },
      },
    })
  })

  it('uses the authenticated user room and suppresses publish failures', async () => {
    const broadcastTo = vi.fn()
    const warn = vi.fn()
    const query = vi.fn<ApprovalCountQuery>(async () => ({ rows: [{ count: '0', unread_count: '0' }] }))

    await publishApprovalCountsUpdate({
      collabService: { broadcastTo },
      logger: { warn },
      userId: 'u1',
      reason: 'mark-all-read',
      query,
    })

    expect(broadcastTo).toHaveBeenCalledWith('auth-user:u1', 'approval:counts-updated', expect.objectContaining({
      count: 0,
      unreadCount: 0,
      reason: 'mark-all-read',
    }))
    expect(warn).not.toHaveBeenCalled()
  })
})
