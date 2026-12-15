import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'
import { loadAttendanceApprovalRequestIds } from '../../src/services/attendance-approval-request-links'

describe.runIf(process.env.ATTENDANCE_TEST_DATABASE_URL)('attendance missed-punch approvals from the to-do center (#7071)', () => {
  let live: ReturnType<typeof createOnlinePunchDbFixture>
  let approver: { token: string; userId: string }
  const now = new Date()
  const workDate = new Date(now.getTime() - ((now.getUTCDay() + 4) % 7 || 7) * 86_400_000).toISOString().slice(0, 10)
  const at = (time: string) => `${workDate}T${time}:00.000Z`

  beforeAll(async () => {
    live = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
    approver = await live.start()
    await live.pool.query("UPDATE users SET activation_status='activated' WHERE id=$1", [approver.userId])
    await live.pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES ($1,'approvals:read')", [approver.userId])
    await live.pool.query("INSERT INTO user_namespace_admissions (user_id,namespace,enabled,source) VALUES ($1,'approvals',true,'test_fixture') ON CONFLICT DO NOTHING", [approver.userId])
    const flow = await live.request('/api/attendance/approval-flows', approver.token, {
      orgId: live.orgId, name: 'Synthetic missed checkout', requestType: 'missed_check_out',
      steps: [{ approverUserIds: [approver.userId] }],
    })
    expect(flow.status, flow.body.error?.code).toBe(201)
  }, 180_000)
  afterAll(async () => { await live?.stop() }, 60_000)

  it('resolves an older unbound request by its business key and ignores ordinary approvals and missing requests', async () => {
    const id = randomUUID()
    await live.pool.query(`INSERT INTO attendance_requests (id,org_id,user_id,work_date,request_type,status)
      VALUES ($1,$2,$3,$4,'missed_check_out','pending')`, [id, live.orgId, approver.userId, workDate])
    const businessKey = 'attendance-request:' + id
    const targets = await loadAttendanceApprovalRequestIds(live.pool, [
      { id: 'legacy', workflowKey: 'attendance.request', businessKey },
      { id: 'ordinary', workflowKey: 'expense', businessKey },
      { id: 'missing', workflowKey: 'attendance.request', businessKey: 'attendance-request:' + randomUUID() },
    ])
    expect([...targets]).toEqual([['legacy', id]])
  })

  it.each(['approve', 'reject'] as const)('opens the assigned request, then the employee reads back the %s result', async action => {
    const employee = await live.user(false)
    const { orgId } = live
    await live.pool.query("UPDATE users SET activation_status='activated' WHERE id=$1", [employee.userId])
    await live.pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'attendance:write')", [employee.userId])
    punchClock.setOnlinePunchInstantForTests(at('09:00'))
    const checkin = await live.request('/api/attendance/punch', employee.token, { orgId, operationId: randomUUID(), eventType: 'check_in' })
    expect(checkin.status, checkin.body.error?.code).toBe(200)
    const created = await live.request('/api/attendance/requests', employee.token, {
      orgId, workDate, requestType: 'missed_check_out', requestedOutAt: at('17:00'), reason: 'Synthetic missed checkout',
    })
    expect(created.status, created.body.error?.code).toBe(201)
    const { id, approval_instance_id: instanceId } = created.body.data.request
    // A mutable snapshot can be stale. The employee and approval relation stay intact.
    await live.pool.query("UPDATE approval_instances SET form_snapshot = jsonb_set(form_snapshot, '{attendanceRequestId}', to_jsonb($2::text)) WHERE id=$1", [instanceId, randomUUID()])

    const get = (path: string, token: string) => live.request(path, token, undefined, 'GET')
    const todo = await get('/api/todo/items', approver.token)
    expect(todo.status, todo.body.error?.code).toBe(200)
    const item = todo.body.items.find((row: { id: string }) => row.id === instanceId)
    expect(item?.href).toBe(`/attendance?section=attendance-overview-requests&requestId=${id}`)
    const oldDetail = await get('/api/approvals/' + instanceId, approver.token)
    expect(oldDetail.status, oldDetail.body.error?.code).toBe(200)
    expect(oldDetail.body.attendanceRequestId).toBe(id)
    const target = new URL(item.href, live.getBaseUrl()).searchParams.get('requestId')
    const path = '/api/attendance/requests/' + target
    const focused = await get(path + '?orgId=' + orgId, approver.token)
    expect(focused.body.data.request).toMatchObject({ id, user_id: employee.userId, status: 'pending', work_date: workDate })
    const denied = await live.request(path + '/' + action, employee.token, { orgId, comment: 'Synthetic decision' })
    expect(denied.status).toBe(403)
    const decided = await live.request(path + '/' + action, approver.token, { orgId, comment: 'Synthetic decision' })
    expect(decided.status, decided.body.error?.code).toBe(200)
    const own = await get(path + '?orgId=' + orgId, employee.token)
    expect(own.body.data.request.status).toBe(action === 'approve' ? 'approved' : 'rejected')
    const records = await get(`/api/attendance/records?orgId=${orgId}&from=${workDate}&to=${workDate}`, employee.token)
    expect(records.status, records.body.error?.code).toBe(200)
    expect(records.body.data.items).toHaveLength(1)
    expect(records.body.data.items[0]).toMatchObject({
      first_in_at: at('09:00'), last_out_at: action === 'approve' ? at('17:00') : null,
      work_minutes: action === 'approve' ? 480 : 0,
    })
    const after = await get('/api/todo/items', approver.token)
    expect(after.body.items.some((row: { id: string }) => row.id === instanceId)).toBe(false)
  }, 60_000)
})
