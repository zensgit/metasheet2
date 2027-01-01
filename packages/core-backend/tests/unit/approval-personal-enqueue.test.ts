import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  enqueueApprovalNotice,
  insertApprovalRecordWithNotice,
  isApprovalNoticeEligible,
} from '../../src/services/approval-personal-enqueue'
import type { ApprovalNoticeRow } from '../../src/services/approval-personal-policy'

const recordId = '9007199254740993'
const seatId = '00000000-0000-4000-8000-000000000001'
const row: ApprovalNoticeRow = {
  id: 'notice', org_id: 'org', instance_id: 'instance', instance_version: 4, record_id: recordId,
  recipient_user_id: 'recipient', assignment_id: seatId, kind: 'remind', channel: 'wecom', attempts: 1,
}
const seat = {
  org_id: row.org_id, instance_version: row.instance_version, recipient_user_id: row.recipient_user_id,
  assignment_id: seatId, action: 'remind', status: 'pending', from_status: 'pending',
  published_definition_id: 'definition', current_node_key: 'here', node_key: 'here', parallel_branches: null,
}
const query = vi.fn()
const db = { query }

describe('transactional approval personal notices', () => {
  beforeEach(() => {
    query.mockReset()
    vi.stubEnv('EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'true')
    vi.stubEnv('USER_NOTIFICATION_PREFERENCES_ENABLED', 'true')
    vi.stubEnv('DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED', 'true')
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
    vi.stubEnv('APPROVAL_PERSONAL_WECOM_ENABLED', 'true')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('preserves the exact legacy insert and does no extra work with the gate off', async () => {
    vi.stubEnv('APPROVAL_PERSONAL_WECOM_ENABLED', 'TRUE')
    await insertApprovalRecordWithNotice(db, 'instance', 'audit', ['instance'])
    await enqueueApprovalNotice(db, 'instance', undefined)
    expect(query.mock.calls).toEqual([['audit', ['instance']]])
  })

  it('does not add a queue lookup to a bridged operation with delivery enabled', async () => {
    query.mockResolvedValueOnce({ rows: [] })
    await insertApprovalRecordWithNotice(db, 'instance', 'audit', ['instance'], false)
    expect(query.mock.calls).toEqual([['audit', ['instance']]])
  })

  it('checks the exact version for results, even if a later version has the same status', async () => {
    query.mockResolvedValueOnce({ rows: [{ ...seat, assignment_id: null, action: 'approve', status: 'approved', instance_version: 5 }] })
    expect(await isApprovalNoticeEligible(db, { ...row, kind: 'approved', assignment_id: null })).toBe(false)
  })

  it('uses the returned bigint and batches only current and unfinished parallel seats, once per person', async () => {
    const parallel = {
      ...seat,
      parallel_branches: {
        parallelNodeKey: 'here', joinNodeKey: 'join', joinMode: 'all',
        branches: {
          a: { edgeKey: 'a', currentNodeKey: 'open', complete: false },
          b: { edgeKey: 'b', currentNodeKey: 'done', complete: true },
        },
      },
    }
    const other = '00000000-0000-4000-8000-000000000002'
    query.mockResolvedValueOnce({ rows: [{ id: recordId }] }).mockResolvedValueOnce({ rows: [
      parallel, { ...parallel, assignment_id: other, node_key: 'open' },
      { ...parallel, recipient_user_id: 'other', assignment_id: other, node_key: 'open' },
      { ...parallel, recipient_user_id: 'complete', node_key: 'done' },
      { ...parallel, recipient_user_id: 'stale', node_key: 'old' },
    ] })
    await insertApprovalRecordWithNotice(db, 'instance', 'audit', ['instance'])
    expect(query.mock.calls).toEqual([
      ['audit RETURNING id', ['instance']],
      [expect.stringContaining('JOIN approval_records'), ['instance', recordId, null, null, null]],
      [expect.stringContaining('ON CONFLICT DO NOTHING'),
        ['org', 'instance', 4, recordId, 'remind', 'wecom', ['recipient', 'other'], [seatId, other]]],
    ])
  })

  it('allows unnamed legacy seats only on a cursorless legacy instance', async () => {
    const unnamed = { ...seat, current_node_key: null, node_key: null }
    query.mockResolvedValueOnce({ rows: [unnamed] })
      .mockResolvedValueOnce({ rows: [{ ...unnamed, published_definition_id: null }] })
    expect(await isApprovalNoticeEligible(db, row)).toBe(false)
    expect(await isApprovalNoticeEligible(db, row)).toBe(true)
  })

  it.each(['\tattendance.request\n', '\u00a0approval.cancel-round', '\rafter-sales-refund '])(
    'rejects non-native workflow keys after canonical trimming (%j)', async workflow_key => {
      query.mockResolvedValueOnce({ rows: [{ ...seat, workflow_key }] })
      expect(await isApprovalNoticeEligible(db, row)).toBe(false)
      expect(query).toHaveBeenCalledTimes(1)
    },
  )

  it('pins org, recipient, version, event kind and the original seat across transfer and re-entry', async () => {
    query.mockResolvedValue({ rows: [seat] })
    expect(await isApprovalNoticeEligible(db, row)).toBe(true)
    expect(query.mock.calls[0][1]).toEqual(['instance', recordId, 'org', 'recipient', seatId])
    for (const change of [
      { org_id: 'elsewhere' }, { recipient_user_id: 'different' }, { instance_version: 5 },
      { kind: 'rejected' as const }, { assignment_id: '00000000-0000-4000-8000-000000000099' },
    ]) {
      expect(await isApprovalNoticeEligible(db, { ...row, ...change })).toBe(false)
    }
    query.mockResolvedValueOnce({ rows: [] })
    expect(await isApprovalNoticeEligible(db, row)).toBe(false)
  })

  it.each([
    ['created', null, 'approved', 0],
    ['approve', 'pending', 'approved', 4],
    ['return', 'pending', 'approved', 4],
    ['jump', 'pending', 'approved', 4],
    ['handle', 'pending', 'approved', 4],
    ['reject', 'pending', 'rejected', 4],
    ['revoke', 'pending', 'revoked', 4],
    ['revoke', 'approved', 'cancelled', 4],
  ])('queues the requester for %s → %s → %s', async (action, from_status, status, instance_version) => {
    query.mockResolvedValueOnce({ rows: [{ ...seat, assignment_id: null, action, from_status, status, instance_version }] })
    await enqueueApprovalNotice(db, 'instance', recordId)
    expect(query.mock.calls[1][1]).toEqual(['org', 'instance', instance_version, recordId, status, 'wecom', ['recipient'], [null]])
  })

  it.each([
    ['approve', 'pending', 'pending'],
    ['approve', 'approved', 'approved'],
    ['handle', 'approved', 'approved'],
    ['sign', 'pending', 'approved'],
    ['cc', 'pending', 'approved'],
    ['reject', 'pending', 'approved'],
    ['created', null, 'approved'],
  ])('ignores non-decisive or inconsistent audit %s → %s → %s', async (action, from_status, status) => {
    query.mockResolvedValueOnce({ rows: [{ ...seat, assignment_id: null, action, from_status, status }] })
    await enqueueApprovalNotice(db, 'instance', recordId)
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('propagates a missing audit id and a failed queue insert to the surrounding transaction', async () => {
    query.mockResolvedValueOnce({ rows: [] })
    await expect(insertApprovalRecordWithNotice(db, 'instance', 'audit', [])).rejects.toThrow('APPROVAL_NOTICE_RECORD_REQUIRED')
    query.mockResolvedValueOnce({ rows: [seat] }).mockRejectedValueOnce(new Error('queue_failed'))
    await expect(enqueueApprovalNotice(db, 'instance', recordId)).rejects.toThrow('queue_failed')
  })
})
