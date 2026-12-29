import type { Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'
import { isReadOnlyAuthorizationRequest, isReadOnlyPermissionCheckRequest, readOnlyAuthorizationJwtAuth } from '../../src/auth/jwt-middleware'
import { businessCheck } from '../../src/rbac/business-check'
import { ResourceCheckUnavailable } from '../../src/multitable/context-check'
import { failingPgTransaction } from '../utils/pg-rollback'

const pool = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ pool }))
vi.mock('../../src/auth/AuthService', () => ({ authService: { verifyToken: async () => ({ id: 'actor' }) } }))

describe('read-only permission-check transaction cleanup', () => {
  it.each([false, true])('keeps the authentication error response (rollback fails: %s)', async (rollbackFails) => {
    const tx = failingPgTransaction(rollbackFails)
    pool.connect.mockResolvedValueOnce(tx.client)
    const req = { headers: { authorization: 'Bearer test' } } as Request
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response
    const next = vi.fn()
    await readOnlyAuthorizationJwtAuth(req, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(503)
    expect(res.json).toHaveBeenCalledWith({
      ok: false, error: { code: 'AUTH_UNAVAILABLE', message: 'Authentication unavailable' },
    })
    tx.expectCleanup()
  })

  it.each([false, true])('keeps the unknown resource decision (rollback fails: %s)', async (rollbackFails) => {
    const tx = failingPgTransaction(rollbackFails, new ResourceCheckUnavailable())
    pool.connect.mockResolvedValueOnce(tx.client)
    const req = {
      headers: { authorization: 'Bearer test' }, user: { id: 'actor' },
      body: { subject: { kind: 'self' }, policyId: 'test' },
    } as Request
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response
    await businessCheck(req, res)
    expect(res.status).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ policyId: 'test', result: 'unknown' }))
    tx.expectCleanup()
  })
})

describe('read-only permission-check global gate selection', () => {
  it('matches only the registered POST route', () => {
    expect(isReadOnlyPermissionCheckRequest('POST', '/api/permissions/v2/business-check')).toBe(true)
    expect(isReadOnlyPermissionCheckRequest('GET', '/api/permissions/v2/business-check')).toBe(false)
    expect(isReadOnlyPermissionCheckRequest('POST', '/api/permissions/v2/business-check/extra')).toBe(false)
    expect(isReadOnlyPermissionCheckRequest('POST', '/api/permissions/check')).toBe(false)
  })
  it('never bootstraps unrelated roles while reviewing an inbox decision', () => {
    const path = '/api/approvals/instance/inbox-decision'
    for (const method of ['GET', 'HEAD', 'POST']) {
      expect(isReadOnlyAuthorizationRequest(method, path)).toBe(true)
      expect(isReadOnlyAuthorizationRequest(method, path.toUpperCase() + '/')).toBe(true)
      expect(isReadOnlyAuthorizationRequest(method, path + '/extra')).toBe(false)
      expect(isReadOnlyAuthorizationRequest(method, '/api/approvals/instance/actions')).toBe(false)
    }
    expect(isReadOnlyAuthorizationRequest('DELETE', path)).toBe(false)
  })

  it('selects the operation POST and every single-segment GET or HEAD receipt path', () => {
    const base = '/api/admin/authorization-operations'
    const id = '12345678-1234-1234-1234-123456789abc'
    expect(isReadOnlyAuthorizationRequest('POST', base)).toBe(true)
    expect(isReadOnlyAuthorizationRequest('POST', `${base}/preview`)).toBe(true)
    expect(isReadOnlyAuthorizationRequest('GET', `${base}/${id}`)).toBe(true)
    expect(isReadOnlyAuthorizationRequest('GET', `${base}/${id}/`)).toBe(true)
    expect(isReadOnlyAuthorizationRequest('GET', `${base}/preview`)).toBe(true)
    expect(isReadOnlyAuthorizationRequest('HEAD', `${base}/${id}`)).toBe(true)
    expect(isReadOnlyAuthorizationRequest('HEAD', `${base.toUpperCase()}/%31${id.slice(1)}/`)).toBe(true)
    expect(isReadOnlyAuthorizationRequest('POST', `${base}/${id}`)).toBe(false)
    expect(isReadOnlyAuthorizationRequest('GET', `${base}/not-a-uuid`)).toBe(true)
    expect(isReadOnlyAuthorizationRequest('GET', `${base}/${id}/extra`)).toBe(false)
    expect(isReadOnlyAuthorizationRequest('HEAD', base)).toBe(false)
    expect(isReadOnlyAuthorizationRequest('POST', `${base}/preview/extra`)).toBe(false)
  })

})
