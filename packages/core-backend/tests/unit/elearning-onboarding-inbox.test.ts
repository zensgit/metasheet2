import { describe, expect, it, vi } from 'vitest'

import { ownershipBasis } from '../org-isolation/ownership'
import { notifyElearningOnboarding } from '../../src/services/elearning-onboarding-inbox'

const input = {
  orgId: 'example-org',
  actorId: 'trainer',
  userIds: ['new-employee'],
  assignmentId: 'd5372dc2-21b7-4f09-b934-77cf48e9c7de',
}

function transaction(rows: Array<{ user_id: string }>) {
  const messages: Array<Record<string, unknown>> = []
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('elearning-onboarding:inbox-recipient')) return { rows, rowCount: rows.length }
    expect(sql).toContain('INSERT INTO meta_record_subscription_notifications')
    expect(sql).toContain('ON CONFLICT (id) DO NOTHING')
    messages.push(...JSON.parse(String(params?.[0])))
    return { rows: [], rowCount: 1 }
  })
  return { query, messages }
}

describe('onboarding assignment inbox', () => {
  it('checks assignment, user, active organisation and tenant opt-in before writing', async () => {
    const tx = transaction([])
    await notifyElearningOnboarding(tx, input)
    expect(tx.query).toHaveBeenCalledTimes(1)
    const [sql, values] = tx.query.mock.calls[0]!
    expect(values).toEqual([input.orgId, input.assignmentId, input.actorId, input.userIds])
    expect(sql).toContain('m.org_id = $1 AND m.assignment_id = $2 AND m.user_id = ANY($4::text[]) AND m.revoked_at IS NULL')
    expect(sql).toContain('a.org_id = m.org_id AND a.id = m.assignment_id AND a.assigned_by = $3')
    expect(sql).toContain('membership.org_id = m.org_id AND membership.user_id = m.user_id AND membership.is_active')
    expect(sql).toContain('u.id = membership.user_id AND u.is_active')
    expect(sql).toContain('app.tenant_id = m.org_id AND app.workspace_id = m.org_id')
    expect(sql).toContain("app.app_id = 'elearning' AND app.plugin_id = 'plugin-elearning'")
    expect(sql).toContain("app.instance_key = 'primary' AND app.status = 'active'")
    expect(sql).toContain("app.config_json->'notificationsEnabled' = 'true'::jsonb")
    expect(tx.messages).toEqual([])
  })

  it('targets only the learner, without actor, title, score or organisational details, and deduplicates per assignment', async () => {
    const tx = transaction([{ user_id: input.userIds[0]! }])
    await notifyElearningOnboarding(tx, input)
    await notifyElearningOnboarding(tx, input)
    expect(tx.messages).toHaveLength(2)
    expect(tx.messages[0]).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
      sheet_id: '', record_id: input.assignmentId, user_id: input.userIds[0]!, event_type: 'notification.sent',
      actor_id: null, revision_id: null, comment_id: null,
      message: '你有新的学习任务，请前往学习中心查看。\n/learn',
    })
    expect(ownershipBasis('meta_record_subscription_notifications', tx.messages[0]!)).toMatchObject({
      kind: 'variant', target: 'elearning_assignments', id: input.assignmentId,
    })
    expect(tx.messages[1]).toEqual(tx.messages[0])
    await notifyElearningOnboarding(tx, { ...input, orgId: 'different-org' })
    expect(tx.messages[2]?.id).not.toBe(tx.messages[0]?.id)
  })

  it('uses one write for the intersection of requested and eligible learners', async () => {
    const tx = transaction(['a', 'a', 'b', 'elsewhere'].map(user_id => ({ user_id })))
    await notifyElearningOnboarding(tx, { ...input, userIds: ['a', 'b', 'b', 'revoked'] })
    expect(tx.query).toHaveBeenCalledTimes(2)
    expect(tx.messages.map(row => row.user_id)).toEqual(['a', 'b'])
    expect(tx.messages[0]?.id).not.toBe(tx.messages[1]?.id)
  })

  it('never redirects a malformed or mismatched recipient to another account', async () => {
    const tx = transaction([{ user_id: 'other' }])
    await notifyElearningOnboarding(tx, input)
    await notifyElearningOnboarding(tx, { ...input, userIds: ['other '] })
    expect(tx.messages).toEqual([])
  })

  it('propagates a failed write to the assignment transaction', async () => {
    const tx = transaction([{ user_id: input.userIds[0]! }])
    tx.query.mockResolvedValueOnce({ rows: [{ user_id: input.userIds[0]! }], rowCount: 1 })
      .mockRejectedValueOnce(new Error('unavailable'))
    await expect(notifyElearningOnboarding(tx, input)).rejects.toThrow('unavailable')
  })
})
