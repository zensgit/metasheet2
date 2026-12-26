import express, { type Express } from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { usePinnedServer } from '../utils/pinned-server'
import { approvalsRouter } from '../../src/routes/approvals'

const state = vi.hoisted(() => ({
  actionOutcome: {
    status: 'ok',
    summary: {
      deliveryId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      deliveryKind: 'interactive_card',
      cardState: 'acted',
      sendStatus: 'sent',
      nodeKey: 'approval_1',
      recipientUserId: 'user-1',
      viewerIsRecipient: true,
      actionable: false,
      approval: {
        instanceId: 'approval-1',
        title: null,
        requestNo: null,
        status: 'rejected',
        currentNodeKey: null,
        rejectCommentRequired: true,
      },
      actedAction: 'reject',
      actedAt: '2026-08-18T04:00:00.000Z',
    },
  },
  execute: vi.fn(),
  update: vi.fn(),
  query: vi.fn(),
}))

// The shared approval role set also reads the actor's stored role ids from the database. These
// route tests drive a mocked pool with per-test query sequences, so the stored half is stubbed out
// here (claims only); it is covered by approval-actor-roles.test.ts and the real-DB suite
// approval-role-seat-user-roles.db.test.ts.
vi.mock('../../src/services/approval-actor-roles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/approval-actor-roles')>()
  return {
    ...actual,
    resolveApprovalActorRoles: async (req: Parameters<typeof actual.resolveApprovalActorRoleClaims>[0]) =>
      actual.resolveApprovalActorRoleClaims(req),
    resolveApprovalPushRecipientRoles: async () => [],
  }
})

vi.mock('../../src/db/pg', () => ({
  pool: {
    query: state.query,
    connect: vi.fn(),
  },
}))

vi.mock('../../src/middleware/auth', () => ({
  authenticate: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.user = {
      id: 'user-1',
      name: 'Route Approver',
      roles: [],
      permissions: ['*:*'],
    } as never
    next()
  },
}))

vi.mock('../../src/rbac/rbac', () => ({
  rbacGuard: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  rbacGuardAny: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}))

vi.mock('../../src/services/ApprovalCardDeliveryAction', () => ({
  executeApprovalActionFromCardDelivery: state.execute,
  getApprovalCardDeliverySummary: vi.fn(),
}))

vi.mock('../../src/integrations/dingtalk/interactive-card-update', () => ({
  applyDingTalkApprovalCardWebTerminalUpdate: state.update,
}))

const pinned = usePinnedServer()

describe('approval-card web terminal route seam', () => {
  let app: Express

  beforeEach(() => {
    state.query.mockReset().mockResolvedValue({ rows: [{ timezone: 'America/New_York' }], rowCount: 1 })
    state.execute.mockReset().mockResolvedValue(state.actionOutcome)
    state.update.mockReset().mockResolvedValue({
      status: 'failed',
      outTrackId: state.actionOutcome.summary.deliveryId,
      reason: 'Error',
    })
    app = express()
    app.use(express.json())
    app.use(approvalsRouter())
  })

  it('runs the failure-isolated card update after reject and preserves the successful HTTP result', async () => {
    pinned.setApp(app)
    const response = await request(pinned.url())
      .post(`/api/approval-card-deliveries/${state.actionOutcome.summary.deliveryId}/actions`)
      .send({ decision: 'reject', comment: '材料不完整', t: 'a'.repeat(32) })

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        approval: { status: 'rejected' },
        actedAction: 'reject',
      },
    })
    expect(state.execute).toHaveBeenCalledTimes(1)
    expect(state.update).toHaveBeenCalledTimes(1)
    // The company timezone of the approval's organization goes to the card, and not into the HTTP answer.
    expect(state.update).toHaveBeenCalledWith(state.actionOutcome, undefined, 'America/New_York')
    expect(state.query.mock.calls.filter(([sql]) => String(sql).includes('JOIN attendance_rules')).map(([, params]) => params))
      .toEqual([['approval-1']])
    expect(JSON.stringify(response.body)).not.toContain('America/New_York')
    expect(state.execute.mock.invocationCallOrder[0]).toBeLessThan(state.query.mock.invocationCallOrder[0])
    expect(state.query.mock.invocationCallOrder[0]).toBeLessThan(state.update.mock.invocationCallOrder[0])
  })

  it('gives the company timezone to the card again when the old link is opened after a rejection', async () => {
    const outcome = { ...state.actionOutcome, status: 'stale' }
    state.execute.mockResolvedValue(outcome)
    pinned.setApp(app)
    const response = await request(pinned.url())
      .post(`/api/approval-card-deliveries/${state.actionOutcome.summary.deliveryId}/actions`)
      .send({ decision: 'reject', comment: '材料不完整', t: 'a'.repeat(32) })
    expect(response.status).toBe(409)
    expect(state.query.mock.calls.filter(([sql]) => String(sql).includes('JOIN attendance_rules')).map(([, params]) => params))
      .toEqual([['approval-1']])
    expect(state.update.mock.calls).toEqual([[outcome, undefined, 'America/New_York']])
  })

  it('keeps the decision and the card update when the company timezone cannot be read', async () => {
    state.query.mockRejectedValue(new Error('READ_FAILED'))
    pinned.setApp(app)
    const response = await request(pinned.url())
      .post(`/api/approval-card-deliveries/${state.actionOutcome.summary.deliveryId}/actions`)
      .send({ decision: 'reject', comment: '材料不完整', t: 'a'.repeat(32) })
    expect(response.status).toBe(200)
    expect(state.update.mock.calls).toEqual([[state.actionOutcome, undefined, null]])
  })

  it('reads no company timezone for a card that shows no handled time', async () => {
    const outcome = { ...state.actionOutcome, summary: { ...state.actionOutcome.summary, actedAction: 'approve' } }
    state.execute.mockResolvedValue(outcome)
    pinned.setApp(app)
    const response = await request(pinned.url())
      .post(`/api/approval-card-deliveries/${state.actionOutcome.summary.deliveryId}/actions`)
      .send({ decision: 'approve', t: 'a'.repeat(32) })
    expect(response.status).toBe(200)
    expect(state.query.mock.calls.filter(([sql]) => String(sql).includes('JOIN attendance_rules'))).toEqual([])
    expect(state.update.mock.calls).toEqual([[outcome, undefined, null]])
  })
})
