import { describe, expect, it, vi } from 'vitest'
import { notifyBatchPostInbox } from '../../src/services/approval-batch-inbox'

const base = { sheet_id: 'project:sheet', title: '备料\n一批', request_no: 'AP-1' }
const seats = [
  { ...base, user_id: 'buyer', label: '采购', node_key: 'step', entry_epoch: 2 },
  { ...base, user_id: 'stock', label: '仓库', node_key: 'step', entry_epoch: 2 },
]

function inbox() {
  const stored = new Map<string, { message: string; user_id: string }>()
  let recipients: Record<string, unknown>[] = seats
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('SELECT p.sheet_id')) return { rows: recipients }
    expect(sql).toContain('INSERT INTO meta_record_subscription_notifications')
    expect(sql).toContain('ON CONFLICT (id) DO NOTHING')
    const [row] = JSON.parse(String(params?.[0]))
    expect(row).toMatchObject({ event_type: 'notification.sent', sheet_id: '', record_id: '' })
    expect(row.id).toMatch(/^[a-f0-9]{32}$/)
    if (!stored.has(row.id)) stored.set(row.id, row)
    return { rows: [] }
  })
  return {
    query,
    stored,
    setRows(rows: Record<string, unknown>[]) {
      recipients = rows
    },
  }
}

describe('batch position inbox', () => {
  it('addresses active seats in the same organisation and deduplicates retries per recipient and activation', async () => {
    const { query, stored, setRows } = inbox()
    await notifyBatchPostInbox(query, 'apv_1', 'pending')
    expect(query.mock.calls[0][0]).toContain('s.is_active')
    expect(query.mock.calls[0][0]).toContain('member.org_id=i.org_id')
    expect(query.mock.calls[0][0]).toContain("s.assignee_id=post->>'userId'")
    expect(query.mock.calls[0][1]).toEqual(['apv_1', 'pending'])
    await notifyBatchPostInbox(query, 'apv_1', 'pending')
    expect(stored.size).toBe(2)
    expect([...stored.values()].map((row) => row.message)).toEqual(
      ['采购', '仓库'].map(
        (label) =>
          '【' + label + '待填写】备料 一批 · AP-1\n/multitable/project%3Asheet/batch?batchInstance=apv_1',
      ),
    )
    await notifyBatchPostInbox(query, 'apv_2', 'pending')
    expect(stored.size).toBe(4)
    setRows([{ ...seats[0], entry_epoch: 3 }])
    await notifyBatchPostInbox(query, 'apv_1', 'pending')
    expect(stored.size).toBe(5)
  })

  it('only sends one completion receipt to the initiator and none on rejection or non-post flows', async () => {
    const { query, stored, setRows } = inbox()
    await notifyBatchPostInbox(query, 'apv_1', 'rejected')
    expect(query).not.toHaveBeenCalled()
    setRows([{ ...base, user_id: 'owner' }])
    await notifyBatchPostInbox(query, 'apv_1', 'approved')
    await notifyBatchPostInbox(query, 'apv_1', 'approved')
    expect(query.mock.calls[0][0]).toContain('p.actor_id AS user_id')
    expect(query.mock.calls[0][0]).toContain("jsonb_array_length(g.handler_results->'posts')>0")
    setRows([])
    await notifyBatchPostInbox(query, 'apv_2', 'approved')
    expect(stored.size).toBe(1)
    expect([...stored.values()][0]).toMatchObject({
      user_id: 'owner',
      message: '【填写完成】备料 一批 · AP-1\n/approvals/apv_1',
    })
  })
})
