import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PendingViewer } from '../../src/services/pending-source-registry'
import { handlerPendingCondition } from '../../src/services/handler-pending-query'
import { handlerPendingSource } from '../../src/services/handler-pending-source'

const updatedAt = new Date('2026-05-01T12:30:00.000Z')
const iso = '2026-05-01T12:30:00.000Z'

const state = vi.hoisted(() => {
  const bag = {
    enabled: true,
    rows: [] as Array<Record<string, unknown>>,
    failure: null as Error | null,
    query: vi.fn(async () => {
      if (bag.failure) throw bag.failure
      return { rows: bag.rows }
    }),
  }
  return bag
})

vi.mock('../../src/db/pg', () => ({
  get pool() {
    return state.enabled ? { query: state.query } : null
  },
}))

function viewer(orgId: string | null = 'org-1'): PendingViewer {
  return { actorId: 'actor-1', roles: ['approver'], permissions: ['approvals:read'], orgId }
}

function expectBound(current: PendingViewer) {
  const { whereSql, params } = handlerPendingCondition(current)
  expect(state.query).toHaveBeenCalledTimes(1)
  expect(state.query).toHaveBeenCalledWith(expect.stringContaining(whereSql), params)
}

describe('handlerPendingSource', () => {
  beforeEach(() => {
    state.enabled = true
    state.rows = []
    state.failure = null
    state.query.mockClear()
  })

  it('maps rows and binds the condition parameters', async () => {
    const current = viewer()
    state.rows = [
      { id: 'a/b c', title: '  Original  ', business_key: 'BK', updated_at: updatedAt },
      { id: '2', title: ' ', business_key: '  BK-2  ', updated_at: updatedAt },
      { id: '3', title: null, business_key: '', updated_at: updatedAt },
    ]
    expect(handlerPendingSource).toMatchObject({ name: 'handler', permission: 'approvals:read' })
    await expect(handlerPendingSource.listPendingForUser(current)).resolves.toEqual([
      { source: 'handler', id: 'a/b c', title: '  Original  ', href: '/approvals/a%2Fb%20c', updatedAt: iso },
      { source: 'handler', id: '2', title: '  BK-2  ', href: '/approvals/2', updatedAt: iso },
      { source: 'handler', id: '3', title: '3', href: '/approvals/3', updatedAt: iso },
    ])
    expectBound(current)
    state.query.mockClear()
    state.rows = [{ count: 4 }]
    await expect(handlerPendingSource.countPendingForUser(current)).resolves.toBe(4)
    expectBound(current)
  })

  it('propagates driver failures and refuses a missing database or organization', async () => {
    const current = viewer()
    const failure = new Error('db failed')
    state.failure = failure
    await expect(handlerPendingSource.listPendingForUser(current)).rejects.toBe(failure)
    await expect(handlerPendingSource.countPendingForUser(current)).rejects.toBe(failure)
    state.failure = null
    state.enabled = false
    state.query.mockClear()
    await expect(handlerPendingSource.listPendingForUser(current)).rejects.toThrow('HANDLER_PENDING_POOL_UNAVAILABLE')
    await expect(handlerPendingSource.countPendingForUser(current)).rejects.toThrow('HANDLER_PENDING_POOL_UNAVAILABLE')
    state.enabled = true
    const unscoped = viewer(null)
    await expect(handlerPendingSource.listPendingForUser(unscoped)).rejects.toThrow('HANDLER_ORG_MISSING')
    await expect(handlerPendingSource.countPendingForUser(unscoped)).rejects.toThrow('HANDLER_ORG_MISSING')
    expect(state.query).not.toHaveBeenCalled()
  })
})
