import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createOnlinePunchDbFixture } from '../utils/attendance-online-punch-db'

const fixture = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const { pool, orgId } = fixture
let admin: Awaited<ReturnType<typeof fixture.user>>
const get = (path: string, token: string) => fixture.request(path, token, undefined, 'GET')
const inbox = '/api/attendance/approval-inbox?tab='

describe('attendance approval reads with verified database memberships', () => {
  beforeAll(async () => { admin = await fixture.start() }, 180_000)
  afterAll(async () => { await fixture.stop() }, 60_000)

  it('requires a signed organization for the inbox and detail after membership revalidation', async () => {
    expect(process.env.RBAC_TOKEN_TRUST).toBe('false')
    const member = await fixture.user(false)
    const platform = await fixture.user()
    await pool.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [member.userId, randomUUID()])
    await pool.query('DELETE FROM user_orgs WHERE user_id=$1', [platform.userId])
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'admin')", [platform.userId])
    async function noTenant(user: typeof member) {
      const issued = await get('/api/auth/dev-token?userId=' + user.userId, '')
      expect(issued.body.payload).not.toHaveProperty('tenantId')
      return issued.body.token as string
    }
    async function expectDenied(token: string) {
      for (const path of [inbox + 'mine', '/api/attendance/requests/' + randomUUID()]) {
        const denied = await get(path, token)
        expect(denied.status, denied.raw).toBe(403)
        expect(denied.body.error).toEqual({ code: 'FORBIDDEN', message: 'Authenticated organization not found' })
      }
    }
    await expectDenied(await noTenant(member))
    await expectDenied(await noTenant(platform))
    expect((await get(inbox + 'mine', member.token)).status).toBe(200)
    await pool.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [member.userId, orgId])
    await expectDenied(member.token)
  })

  it('matches the built-in queue and role seats and returns unassigned pending requests to the attendance administrator', async () => {
    const approver = await fixture.user(false)
    const reader = await fixture.user(false)
    const attendanceAdmin = await fixture.user(false)
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'attendance_approver'),($2,'attendance_admin')", [approver.userId, attendanceAdmin.userId])
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'attendance_employee')", [approver.userId])
    async function create(workDate: string, token = admin.token) {
      const response = await fixture.request('/api/attendance/requests', token, {
        orgId, workDate, requestType: 'missed_check_in', requestedInAt: workDate + 'T09:00:00Z', reason: 'Attendance correction',
      })
      expect(response.status, response.raw).toBe(201)
      return response.body.data.request as { id: string, approval_instance_id: string }
    }
    const queued = await create('2049-07-18')
    const role = await create('2049-07-19')
    const unassigned = await create('2049-07-20')
    const own = await create('2049-07-21', approver.token)
    const adminOwn = await create('2049-07-22', attendanceAdmin.token)
    const seats = await pool.query('SELECT assignment_type,assignee_id FROM approval_assignments WHERE instance_id=$1 AND is_active', [queued.approval_instance_id])
    expect(seats.rows).toContainEqual({ assignment_type: 'source_queue', assignee_id: 'attendance:approve' })
    await pool.query('DELETE FROM approval_assignments WHERE instance_id=ANY($1::text[])', [[role.approval_instance_id, unassigned.approval_instance_id]])
    await pool.query(`INSERT INTO approval_assignments(instance_id,assignment_type,assignee_id,node_key,source_step,is_active)
      VALUES($1,'role','attendance_approver','attendance_request_step_0',0,true)`, [role.approval_instance_id])
    await pool.query('UPDATE approval_instances SET current_node_key=NULL WHERE id=$1', [role.approval_instance_id])
    async function ids(token: string) {
      const page = await get(inbox + 'pending', token)
      expect(page.status, page.raw).toBe(200)
      expect(page.body.data.total).toBe(page.body.data.items.length)
      return page.body.data.items.map((row: { id: string }) => row.id).sort()
    }
    expect(await ids(approver.token)).toEqual([queued.id, role.id, adminOwn.id].sort())
    expect((await get(inbox + 'pending', reader.token)).status).toBe(403)
    expect(await ids(attendanceAdmin.token)).toEqual([queued.id, role.id, unassigned.id, own.id, adminOwn.id].sort())
    const detail = await get('/api/attendance/requests/' + adminOwn.id, attendanceAdmin.token)
    expect(detail.status, detail.raw).toBe(200)
    expect(detail.body.data.request.user_id).toBe(attendanceAdmin.userId)
    for (const action of ['approve', 'reject']) {
      const denied = await fixture.request('/api/attendance/requests/' + adminOwn.id + '/' + action,
        attendanceAdmin.token, { comment: 'Decision' })
      expect(denied.status, denied.raw).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
    }
    await pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'approvals:read')", [approver.userId])
    await pool.query(`INSERT INTO approval_assignments(instance_id,assignment_type,assignee_id,node_key,source_step,is_active)
      VALUES($1,'user',$3,'attendance_request_step_0',0,true),($2,'user',$3,'attendance_request_step_0',0,true)`,
    [own.approval_instance_id, queued.approval_instance_id, approver.userId])
    const platform = await get('/api/approvals?workflowKey=attendance.request&tab=pending', approver.token)
    expect(platform.status, platform.raw).toBe(200)
    const instances = platform.body.data.map((row: { id: string }) => row.id)
    expect(instances).toContain(queued.approval_instance_id)
    expect(instances).not.toContain(own.approval_instance_id)
  })

  it('identifies two same-day dispatch employees and the scoped scheduler across both feeds and detail', async () => {
    const scheduler = await fixture.user(false)
    const first = await fixture.user(false)
    const second = await fixture.user(false)
    await pool.query(`INSERT INTO attendance_calculation_rollout_state
      (org_id,state,engine_version,reason_code,actor_id,version,prior_state,scope)
      VALUES($1,'legacy','attendance-approval-test','TEST_FIXTURE',$2,1,NULL,'synthetic_staging')`, [orgId, admin.userId])
    const groupId = randomUUID()
    const shiftId = randomUUID()
    await pool.query("UPDATE users SET name=CASE WHEN id=$1 THEN 'Scheduler' ELSE 'Employee' END WHERE id=ANY($2::text[])",
      [scheduler.userId, [scheduler.userId, first.userId, second.userId]])
    await pool.query("INSERT INTO attendance_schedule_groups(id,org_id,name,code,source,is_active) VALUES($1,$2,'Dispatch group','dispatch-identity','manual',true)", [groupId, orgId])
    await pool.query("INSERT INTO attendance_shifts(id,org_id,name,work_start_time,work_end_time) VALUES($1,$2,'Morning','09:00','18:00')", [shiftId, orgId])
    const flow = await fixture.request('/api/attendance/approval-flows', admin.token,
      { name: 'Dispatch identity', requestType: 'schedule_dispatch', isActive: true, steps: [] })
    expect(flow.status, flow.raw).toBe(201)
    const day = '2049-08-20'
    for (const [actor, subject] of [[first, first], [scheduler, second]]) {
      await pool.query(`INSERT INTO attendance_scheduler_scopes
        (id,org_id,subject_type,subject_ref,actions,scope,is_active,created_by,updated_by)
        VALUES($1,$2,'user',$3,ARRAY['dispatch'], $4::jsonb,true,$3,$3)`,
      [randomUUID(), orgId, actor.userId, JSON.stringify({ scheduleGroupIds: [groupId], userIds: [subject.userId] })])
      const response = await fixture.request('/api/attendance/schedule-dispatch-requests', actor.token, {
        operationId: randomUUID(), userId: subject.userId, targetScheduleGroupId: groupId, targetShiftId: shiftId,
        startDate: day, endDate: day, approvalFlowId: flow.body.data.id,
      })
      expect(response.status, response.raw).toBe(201)
    }
    const read = await get(inbox + 'dispatch', admin.token)
    expect(read.status, read.raw).toBe(200)
    const items = read.body.data.items as Array<{ id: string, user_id: string }>
    expect(items).toHaveLength(2)
    for (const subject of [first, second]) {
      const delegated = subject === second
      const identity = { user_id: subject.userId, user_name: 'Employee', delegate_id: delegated ? scheduler.userId : null,
        delegate_name: delegated ? 'Scheduler' : null }
      const row = items.find(item => item.user_id === subject.userId)
      expect(row).toMatchObject({ ...identity, work_date: day, request_type: 'schedule_dispatch' })
      const detail = await get('/api/attendance/requests/' + row!.id, subject.token)
      expect(detail.status, detail.raw).toBe(200)
      expect(detail.body.data.request).toMatchObject(identity)
    }
    await pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'approvals:read')", [second.userId])
    const platform = await get('/api/approvals?workflowKey=attendance.request&tab=mine', second.token)
    expect(platform.status, platform.raw).toBe(200)
    expect(platform.body.data.map((row: { subject: object }) => row.subject)).toEqual([
      expect.objectContaining({ userId: second.userId, userName: 'Employee', delegateId: scheduler.userId, delegateName: 'Scheduler' }),
    ])
  })
})
