import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskDeliveryMessage } from '../../src/tasks/task-notification-text'
import type { QueryFn } from '../../src/multitable/record-write-service'
import { deliverHandoffNotices } from '../../src/multitable/stock-preparation-row-handoff'
import type { HandoffBatch } from '../../src/multitable/stock-preparation-row-handoff'
import { DingTalkTaskDeliveryChannel } from '../../src/services/task-notification-dingtalk'

// Replace the entire transport module before import, including its default database client.
vi.mock('../../src/services/task-notification-dingtalk', () => ({
  DingTalkTaskDeliveryChannel: class {
    prepare = vi.fn()
  },
}))

const operationId = '14f1a793-2f27-4bf4-a674-736b104accc2'
// A synthetic extra column on the batch must never be copied into the message.
const batch: HandoffBatch & { material_code: string } = {
  material_code: 'private-material-canary',
  id: 'e5c259cf-98a6-413d-b860-de4b4e93b8ef',
  sheet_id: 'sheet-测试 #1',
  view_id: 'view?x=1&y=2%',
  tenant_id: 'tenant-a',
  project_no: 'private-project',
  creator: 'private-creator',
  steps: [
    { key: 'submit', handlerUserIds: ['private-creator'] },
    { key: 'private-step', handlerUserIds: ['member', 'outsider'] },
  ],
  step_index: 1,
  version: 1,
  status: 'open',
}

function fixture(pending = ['member']) {
  const channel = new DingTalkTaskDeliveryChannel()
  const send = vi.fn(async (_message: TaskDeliveryMessage) => ({ ok: true as const }))
  const prepare = vi.mocked(channel.prepare).mockResolvedValue({ ok: true, send })
  const membership = vi.fn(async (user: unknown, tenant: unknown) => ({
    rows: user === 'member' && tenant === batch.tenant_id ? [{}] : [],
  }))
  const finished = new Map<string, string>()
  const query: QueryFn = async (sql, params = []) => {
    if (sql.includes('RETURNING recipient')) {
      expect(sql).toContain("WHERE operation_id=$1 AND status='pending'")
      expect(params).toEqual([operationId])
      return { rows: pending.splice(0).map(recipient => ({ recipient })) }
    }
    if (sql.includes('FROM user_orgs')) {
      expect(sql).toContain('user_id = $1 AND org_id = $2 AND is_active = TRUE')
      return membership(params[0], params[1])
    }
    if (sql.includes('UPDATE stock_prep_row_handoff_notices SET status=$3')) {
      expect(sql).toContain('WHERE operation_id=$1 AND recipient=$2')
      expect(params[0]).toBe(operationId)
      finished.set(String(params[1]), String(params[2]))
      return { rows: [] }
    }
    throw new Error('Unexpected query in offline notice test')
  }
  const deliver = () => deliverHandoffNotices(query, operationId, batch, channel)
  return { deliver, prepare, send, membership, finished }
}

describe('stock preparation row handoff notices', () => {
  beforeEach(() => {
    vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid/old/path?ignored=1#fragment')
    vi.stubEnv('APP_BASE_URL', undefined)
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network disabled') }))
  })

  afterEach(() => {
    const fetch = globalThis.fetch
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends only the encoded table, view and batch link to the verified member, once', async () => {
    const { deliver, prepare, send, membership, finished } = fixture(['member', 'outsider'])
    await deliver()
    await deliver() // the same operation has no pending notices on replay

    expect(membership).toHaveBeenCalledTimes(2)
    expect(membership).toHaveBeenCalledWith('member', batch.tenant_id)
    expect(membership).toHaveBeenCalledWith('outsider', batch.tenant_id)
    expect(prepare.mock.calls).toStrictEqual([[
      { deliveryId: operationId, orgId: batch.tenant_id, recipientUserId: 'member' },
    ]])
    // Exact payload allowlist: no project, step, material fields or extra URL parameters.
    const path = '/multitable/sheet-%E6%B5%8B%E8%AF%95%20%231/view%3Fx%3D1%26y%3D2%25'
    expect(send.mock.calls).toStrictEqual([[
      { title: '备料交接', content: `[打开本次物料](https://example.invalid${path}?stockPrepHandoff=${batch.id})` },
    ]])
    expect(send.mock.calls[0][0].content).not.toContain(batch.material_code)
    expect(finished).toEqual(new Map([['member', 'sent'], ['outsider', 'failed']]))
  })

  it('does not contact the channel for a recipient outside the batch tenant', async () => {
    const { deliver, prepare, send, membership, finished } = fixture(['outsider'])
    await deliver()
    expect(membership).toHaveBeenCalledWith('outsider', batch.tenant_id)
    expect(prepare).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(finished.get('outsider')).toBe('failed')
  })

  it('fails closed if the tenant directory cannot verify membership', async () => {
    const { deliver, prepare, send, membership, finished } = fixture()
    membership.mockRejectedValueOnce(new Error('Directory unavailable'))
    await deliver()
    expect(membership).toHaveBeenCalledWith('member', batch.tenant_id)
    expect(prepare).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(finished.get('member')).toBe('failed')
  })

  it.each([undefined, 'invalid', 'ftp://example.invalid', 'https://user@example.invalid'])(
    'never prepares a delivery with missing or unsafe app URL %#',
    async (url) => {
      vi.stubEnv('PUBLIC_APP_URL', url)
      const { deliver, prepare, send, membership, finished } = fixture()
      await deliver()
      expect(membership).not.toHaveBeenCalled()
      expect(prepare).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      expect(finished.get('member')).toBe('not_configured')
    },
  )

  it('does not send when the channel reports missing configuration', async () => {
    const { deliver, prepare, send, finished } = fixture()
    prepare.mockResolvedValueOnce({
      ok: false,
      result: { ok: false, skip: true, retryable: false, error: 'not_configured' },
    })
    await deliver()
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(finished.get('member')).toBe('not_configured')
  })

  it('does nothing when no pending recipient is claimed', async () => {
    const { deliver, prepare, send, membership, finished } = fixture([])
    await deliver()
    expect(membership).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(finished.size).toBe(0)
  })
})
