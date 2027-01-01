import type { Pool } from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { approvalNoticeChannel, type ApprovalNoticeRow } from '../../src/services/approval-personal-policy'
import { runApprovalPersonalNotices, startApprovalPersonalNoticeWorker } from '../../src/services/approval-personal-worker'

const db = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn() }))
const checks = vi.hoisted(() => ({ readable: vi.fn(), eligible: vi.fn(), prepare: vi.fn(), admin: vi.fn(), permissions: vi.fn(), revalidate: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ pool: db }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: checks.admin, listUserPermissions: checks.permissions, userHasPermission: vi.fn(),
}))
vi.mock('../../src/services/approval-record-link-txn-auth', () => ({ lockRecordLinkActorAuthorityRowsOnQuery: vi.fn() }))
vi.mock('../../src/services/approval-personal-enqueue', () => ({ isApprovalNoticeEligible: checks.eligible }))
vi.mock('../../src/services/approval-instance-readability', () => ({ canReadApprovalInstance: checks.readable }))
vi.mock('../../src/services/approval-personal-channels', () => ({ prepareApprovalNotice: checks.prepare }))

const gates = {
  EXTERNAL_NOTIFICATION_DELIVERY_ENABLED: 'true',
  DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED: 'true',
  USER_NOTIFICATION_PREFERENCES_ENABLED: 'true',
}
const ding = { ...gates, APPROVAL_PERSONAL_DINGTALK_ENABLED: 'true' }
const weCom = { ...gates, APPROVAL_PERSONAL_WECOM_ENABLED: 'true' }
const row: ApprovalNoticeRow = {
  id: 'notice', org_id: 'org', instance_id: 'approval', instance_version: 1, record_id: '303',
  recipient_user_id: 'recipient', assignment_id: 'seat', kind: 'remind', channel: 'dingtalk', attempts: 1,
}

describe('approval notification channel selection', () => {
  it('requires all three shared prerequisites and prefers only DingTalk', () => {
    expect(approvalNoticeChannel({})).toBeNull()
    expect(approvalNoticeChannel(gates)).toBeNull()
    expect(approvalNoticeChannel(ding)).toBe('dingtalk')
    expect(approvalNoticeChannel(weCom)).toBe('wecom')
    expect(approvalNoticeChannel({ ...weCom, ...ding })).toBe('dingtalk')
    for (const bad of [undefined, 'false', '1', 'TRUE', ' true', 'true ']) {
      expect(approvalNoticeChannel({ ...ding, APPROVAL_PERSONAL_DINGTALK_ENABLED: bad })).toBeNull()
      expect(approvalNoticeChannel({ ...weCom, APPROVAL_PERSONAL_WECOM_ENABLED: bad })).toBeNull()
      for (const key of Object.keys(gates)) {
        expect(approvalNoticeChannel({ ...weCom, ...ding, [key]: bad })).toBeNull()
        expect(approvalNoticeChannel({ ...weCom, [key]: bad })).toBeNull()
      }
    }
  })
})

describe('approval personal notification worker', () => {
  const run = () => runApprovalPersonalNotices(db as unknown as Pool)
  const send = vi.fn()
  const client = { query: vi.fn(), release: vi.fn() }
  const empty = { rows: [] }
  const error = vi.fn()
  const claimed = { rows: [{ ...row, stale: false }] }

  beforeEach(() => {
    vi.resetAllMocks()
    for (const [key, value] of Object.entries(ding)) vi.stubEnv(key, value)
    vi.stubEnv('APPROVAL_PERSONAL_WECOM_ENABLED', 'false')
    db.query.mockResolvedValue(empty).mockResolvedValueOnce(empty).mockResolvedValueOnce(claimed)
    db.connect.mockResolvedValue(client)
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FOR SHARE')) return { rowCount: 1 }
      if (sql.includes('RETURNING status')) return { rows: [{ status: 'sending' }] }
      return empty
    })
    checks.eligible.mockResolvedValue(true)
    checks.readable.mockResolvedValue(true)
    checks.admin.mockResolvedValue(false)
    checks.permissions.mockResolvedValue(['approvals:read', 'approvals:act'])
    checks.revalidate.mockResolvedValue(true)
    checks.prepare.mockResolvedValue({ ok: true, send, revalidate: checks.revalidate })
    send.mockResolvedValue('sent')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('does not register a timer or read even the queue when disabled', async () => {
    vi.useFakeTimers()
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'TRUE')
    const timers = vi.getTimerCount()
    expect(startApprovalPersonalNoticeWorker(error)).toBeUndefined()
    await run()
    expect(vi.getTimerCount()).toBe(timers)
    expect(db.query).not.toHaveBeenCalled()
  })

  it.each(['eligible', 'readable'] as const)('denies before preparation and rechecks %s before sending', async check => {
    checks[check].mockResolvedValueOnce(false)
    await run()
    expect(checks.prepare).not.toHaveBeenCalled()
    expect(db.query.mock.calls[2][1]).toEqual(['notice', 1, 'preparing', 'skipped', 'ineligible'])
    db.query.mockResolvedValueOnce(empty).mockResolvedValueOnce(claimed)
    checks[check].mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await run()
    expect(checks.prepare).toHaveBeenCalledTimes(1)
    expect(client.query.mock.calls.find(([, args]) => args?.[2] === 'preparing')?.[1])
      .toEqual(['notice', 1, 'preparing', 'skipped', 'ineligible'])
    expect(send).not.toHaveBeenCalled()
  })

  it('does not send if COMMIT is uncertain and discards a client after failed rollback', async () => {
    const answer = client.query.getMockImplementation()!
    client.query.mockImplementation(async (sql: string) => {
      if (sql === 'COMMIT' || sql === 'ROLLBACK') throw new Error('private')
      return answer(sql)
    })
    await expect(run()).rejects.toThrow('private')
    expect(send).not.toHaveBeenCalled()
    expect(client.release.mock.calls).toEqual([[true]])
  })

  it('uses the final transaction to recheck the bound address', async () => {
    checks.revalidate.mockResolvedValue(false)
    await run()
    expect(checks.revalidate).toHaveBeenCalledWith(client)
    expect(send).not.toHaveBeenCalled()
    expect(client.query.mock.calls.find(([, args]) => args?.[2] === 'preparing')?.[1])
      .toEqual(['notice', 1, 'preparing', 'skipped', 'ineligible'])
  })

  it.each([
    [['approvals:*'], false, 1],
    [['*:*'], false, 1],
    [[], true, 1],
    [['approvals:read', 'approvals:write'], false, 0],
    [['approvals:admin', 'approvals:act'], false, 0],
  ] as const)('requires both resource permissions for a nudge (%j, admin=%s)', async (codes, admin, count) => {
    checks.admin.mockResolvedValue(admin)
    checks.permissions.mockResolvedValue(codes)
    await run()
    expect(send).toHaveBeenCalledTimes(count)
  })

  it('records a disabled connection as a known non-send', async () => {
    send.mockResolvedValueOnce('ineligible')
    await run()
    expect(db.query.mock.calls.find(([, args]) => args?.[2] === 'sending')?.[1])
      .toEqual(['notice', 1, 'sending', 'skipped', 'ineligible'])
  })

  it('drains the active send, never overlaps ticks, and takes no new work after stop', async () => {
    vi.useFakeTimers()
    let finish!: (state: 'sent') => void
    send.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const stop = startApprovalPersonalNoticeWorker(error)!
    await vi.advanceTimersByTimeAsync(45_000)
    expect(send).toHaveBeenCalledTimes(1)
    expect(client.query.mock.calls.at(-1)).toEqual(['COMMIT'])
    expect(client.release.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0])
    const closed = vi.fn()
    const stopping = stop().then(closed)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(closed).not.toHaveBeenCalled()
    finish('sent')
    await stopping
    await vi.advanceTimersByTimeAsync(30_000)
    expect(db.query).toHaveBeenCalledTimes(3)
    expect(db.query.mock.calls.at(-1)?.[1]).toEqual(['notice', 1, 'sending', 'sent', null])
    expect(error).not.toHaveBeenCalled()
  })

  it('reports no database error values and can resume on the next tick', async () => {
    vi.useFakeTimers()
    db.query.mockReset().mockRejectedValueOnce(new Error('private')).mockResolvedValue(empty)
    const stop = startApprovalPersonalNoticeWorker(error)!
    await vi.advanceTimersByTimeAsync(30_000)
    await stop()
    expect(error.mock.calls).toEqual([[]])
    expect(db.query).toHaveBeenCalledTimes(3)
  })
})
