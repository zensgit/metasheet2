import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const attendancePlugin = require('../../../../plugins/plugin-attendance/index.cjs')
const helpers = attendancePlugin.__attendanceApprovalCenterForTests

describe('attendance approval center bridge helpers', () => {
  function response() {
    let code = 200
    let body: unknown
    const res = { status: (value: number) => { code = value; return res }, json: (value: unknown) => { body = value } }
    return { res, outcome: () => ({ code, body }) }
  }

  it('derives the request viewer and organization from the verified session, including the authenticated tenant fallback', () => {
    const { res, outcome } = response()
    expect(helpers.resolveAttendanceGroupRouteActorContext({ user: { id: 'viewer-a' }, authenticatedTenantId: 'org-a',
      headers: { 'x-user-id': 'other-user' }, query: {}, body: {} }, res)).toEqual({ userId: 'viewer-a', orgId: 'org-a' })
    expect(outcome()).toEqual({ code: 200, body: undefined })
  })

  it.each([
    { query: { orgId: 'org-b' } },
    { headers: { 'x-org-id': 'org-b' } },
    { body: { orgId: 'org-b' } },
    { query: { orgId: ['org-a', 'org-b'] } },
  ])('rejects a conflicting organization selector without changing the signed scope %j', selectors => {
    const { res, outcome } = response()
    expect(helpers.resolveAttendanceGroupRouteActorContext({ user: { id: 'viewer-a', orgId: 'org-a', isAdmin: true },
      headers: {}, query: {}, body: {}, ...selectors }, res)).toBeNull()
    expect(outcome()).toEqual({ code: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'Group not found' } } })
  })

  it('does not establish an authenticated actor from an identity header alone', () => {
    const { res, outcome } = response()
    expect(helpers.resolveAttendanceGroupRouteActorContext({ headers: { 'x-user-id': 'viewer-a', 'x-org-id': 'org-a' } }, res)).toBeNull()
    expect(outcome()).toEqual({ code: 401, body: { ok: false, error: { code: 'UNAUTHORIZED', message: 'User ID not found' } } })
  })

  it('does not establish a signed organization from an organization selector alone', () => {
    const { res, outcome } = response()
    expect(helpers.resolveAttendanceGroupRouteActorContext({ user: { id: 'viewer-a' }, headers: { 'x-org-id': 'org-a' }, query: {} }, res)).toBeNull()
    expect(outcome()).toEqual({ code: 403, body: { ok: false, error: { code: 'FORBIDDEN', message: 'Authenticated organization not found' } } })
  })

  it('assigns flow-backed attendance requests to the current approval step', () => {
    expect(helpers.buildAttendanceApprovalAssignments([
      {
        name: 'Line manager',
        approverUserIds: ['manager-1', 'manager-1'],
        approverRoleIds: ['attendance-reviewer'],
      },
      {
        name: 'HR',
        approverUserIds: ['hr-1'],
      },
    ], 0)).toEqual([
      {
        assignmentType: 'user',
        assigneeId: 'manager-1',
        sourceStep: 0,
        nodeKey: 'attendance_request_step_0',
        metadata: { source: 'attendance', stepName: 'Line manager' },
      },
      {
        assignmentType: 'role',
        assigneeId: 'attendance-reviewer',
        sourceStep: 0,
        nodeKey: 'attendance_request_step_0',
        metadata: { source: 'attendance', stepName: 'Line manager' },
      },
    ])
  })

  it('falls back to the attendance approval permission queue when no flow exists', () => {
    expect(helpers.buildAttendanceApprovalAssignments([], 0)).toEqual([
      {
        assignmentType: 'role',
        assigneeId: 'admin',
        sourceStep: 0,
        nodeKey: 'attendance_request_step_0',
        metadata: { source: 'attendance', queue: 'attendance-approval' },
      },
      {
        assignmentType: 'source_queue',
        assigneeId: 'attendance:approve',
        sourceStep: 0,
        nodeKey: 'attendance_request_step_0',
        metadata: { source: 'attendance', queue: 'attendance-approval' },
      },
      {
        assignmentType: 'source_queue',
        assigneeId: 'attendance:admin',
        sourceStep: 0,
        nodeKey: 'attendance_request_step_0',
        metadata: { source: 'attendance', queue: 'attendance-approval' },
      },
    ])
  })

  it('builds approval instance metadata that the global approval inbox can route back to attendance', () => {
    const payload = helpers.buildAttendanceApprovalInstancePayload({
      approvalId: 'apv-1',
      requestId: 'request-1',
      orgId: 'org-1',
      userId: 'employee-1',
      requesterName: 'Employee One',
      draft: {
        workDate: '2026-05-29',
        requestType: 'missed_check_out',
        requestedInAt: null,
        requestedOutAt: new Date('2026-05-29T18:00:00.000Z'),
        reason: 'forgot checkout',
        metadata: { minutes: 395 },
      },
    })

    expect(payload.workflowKey).toBe('attendance.request')
    expect(payload.businessKey).toBe('attendance-request:request-1')
    expect(payload.title).toContain('漏打下班卡')
    expect(payload.requesterSnapshot).toEqual({ id: 'employee-1', name: 'Employee One' })
    expect(payload.formSnapshot).toMatchObject({
      attendanceRequestId: 'request-1',
      requestType: 'missed_check_out',
      workDate: '2026-05-29',
      requestedOutAt: '2026-05-29T18:00:00.000Z',
    })
    expect(payload.policySnapshot).toMatchObject({ sourceOfTruth: 'attendance' })
  })
})
