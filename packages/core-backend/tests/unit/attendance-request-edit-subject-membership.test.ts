import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  createAuthorizedAttendanceWriteContextV1,
  recheckAttendanceActorLivenessInTransactionV1,
} from '../../src/attendance/w4c0-authorization'
import { captureOrgMatrix, ID } from '../utils/attendance-session-org-matrix-harness'

const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
const orgId = '33333333-3333-4333-8333-333333333333'
const routes = [
  { id: 'edit', method: 'PUT', path: '/requests/:id' },
  { id: 'reject', method: 'POST', path: '/requests/:id/reject' },
  { id: 'cancel', method: 'POST', path: '/requests/:id/cancel' },
]
const missing = ['actorUser', 'actorMembership', 'subjectUser', 'subjectMembership', 'subjectMembershipWithoutGrant'] as const
type Missing = typeof missing[number]

// The W4 registry rechecks actor and subject before a fresh canonical edit reaches Lock-11.
// Drive those four refusal points through the actual preflight predicate and registered handlers.
describe.each(['off', 'enforce'] as const)('AOI-5 W4 preflight errors with enforcement %s', (mode) => {
  it('maps only an enforced edit of a subject without active membership to the Lock-11 response', async () => {
    let deny: Missing = 'actorUser'
    const result = await captureOrgMatrix(mode, pluginDir, {
      routes,
      cases: () => [...missing],
      seed(_route, key) {
        deny = key
        vi.stubEnv('RBAC_BYPASS', key === 'subjectMembershipWithoutGrant' ? 'false' : 'true')
      },
      request: (route) => ({
        params: { id: ID }, user: { id: 'actor' }, authenticatedTenantId: orgId,
        body: route.id === 'reject'
          ? { operationId: ID, comment: 'reason', expectedApprovalVersion: 1, expectedApprovalNode: 'step_0' }
          : { operationId: ID, expectedSnapshotVersion: 1, expectedSnapshotFingerprint: 'a'.repeat(64) },
        headers: {}, query: {}, get: () => undefined,
      }),
      foreignSnapshot: () => '',
      query: async (sql, binds) => (
        sql.includes('FROM user_permissions') && binds[1] === 'attendance:write' ? [{}] : []
      ),
      services: () => ({
        attendanceW4SegmentCalculation: {
          resolveOrgSegmentCalculationPosture: async () => ({ effectiveState: 'shadow' }),
          createRequestOperationBoundary: () => ({
            async execute() {
              const authorization = createAuthorizedAttendanceWriteContextV1({
                actorId: 'actor', tokenSubjectUserId: 'actor', actorPosture: 'attendance_admin',
                orgId, subjectScope: { kind: 'explicit_users', userIds: ['subject'] },
                capability: 'approval_apply', sourceRef: 'attendance-test',
              })
              await recheckAttendanceActorLivenessInTransactionV1({
                async query(sql, params) {
                  const user = params?.[0]
                  const predicate = sql.includes('FROM user_orgs') ? 'Membership' : 'User'
                  const missingPredicate = deny === 'subjectMembershipWithoutGrant' ? 'subjectMembership' : deny
                  return { rows: `${user}${predicate}` === missingPredicate ? [] : [{}] }
                },
              }, authorization)
              throw new Error('Expected a liveness refusal')
            },
          }),
        },
      }),
    })
    for (const route of routes) {
      for (const denial of missing) {
        const lock11 = mode === 'enforce' && route.id === 'edit' && denial === 'subjectMembership'
        const { status, bytes } = result[route.id][denial]!.run
        expect(status, route.id + ' ' + denial).toBe(lock11 ? 422 : 403)
        expect(JSON.parse(bytes)).toEqual({ ok: false, error: lock11
          ? { code: 'APPROVAL_ORG_SELECTOR_NOT_PERMITTED', message: 'The named organization is not permitted for this request' }
          : { code: 'ATTENDANCE_WRITE_NOT_AUTHORIZED', message: 'ATTENDANCE_WRITE_NOT_AUTHORIZED' },
        })
      }
    }
  })
})
