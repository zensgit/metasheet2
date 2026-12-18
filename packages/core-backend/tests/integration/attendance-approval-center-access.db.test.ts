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
    expect(await ids(attendanceAdmin.token)).toEqual([queued.id, role.id, unassigned.id, own.id].sort())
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
    // The flow route files a flow under the organization the request names (none named: the default
    // organization); the dispatch route looks the flow up in the signed organization, so name it.
    const flow = await fixture.request('/api/attendance/approval-flows', admin.token,
      { orgId, name: 'Dispatch identity', requestType: 'schedule_dispatch', isActive: true, steps: [] })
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

  it('leaves requests the viewer filed or is the swap counterparty of out of every pending list and count', async () => {
    const viewer = await fixture.user(false)
    const peer = await fixture.user(false)
    const employee = await fixture.user(false)
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'attendance_admin'),($2,'attendance_admin'),($3,'attendance_employee')",
      [viewer.userId, peer.userId, employee.userId])
    await pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'approvals:read'),($2,'approvals:read')",
      [viewer.userId, peer.userId])
    await pool.query(`INSERT INTO attendance_calculation_rollout_state
      (org_id,state,engine_version,reason_code,actor_id,version,prior_state,scope)
      VALUES($1,'legacy','attendance-approval-test','TEST_FIXTURE',$2,1,NULL,'synthetic_staging')
      ON CONFLICT (org_id) DO NOTHING`, [orgId, admin.userId])

    // The viewer files a dispatch for the employee.
    const groupId = randomUUID()
    const dispatchShiftId = randomUUID()
    await pool.query("INSERT INTO attendance_schedule_groups(id,org_id,name,code,source,is_active) VALUES($1,$2,'Party dispatch group','dispatch-party','manual',true)", [groupId, orgId])
    await pool.query("INSERT INTO attendance_shifts(id,org_id,name,work_start_time,work_end_time) VALUES($1,$2,'Party morning','09:00','18:00')", [dispatchShiftId, orgId])
    await pool.query(`INSERT INTO attendance_scheduler_scopes
      (id,org_id,subject_type,subject_ref,actions,scope,is_active,created_by,updated_by)
      VALUES($1,$2,'user',$3,ARRAY['dispatch'], $4::jsonb,true,$3,$3)`,
    [randomUUID(), orgId, viewer.userId, JSON.stringify({ scheduleGroupIds: [groupId], userIds: [employee.userId] })])
    const flow = await fixture.request('/api/attendance/approval-flows', admin.token,
      { orgId, name: 'Party dispatch', requestType: 'schedule_dispatch', isActive: true, steps: [] })
    expect(flow.status, flow.raw).toBe(201)
    const dispatch = await fixture.request('/api/attendance/schedule-dispatch-requests', viewer.token, {
      operationId: randomUUID(), userId: employee.userId, targetScheduleGroupId: groupId, targetShiftId: dispatchShiftId,
      startDate: '2049-09-20', endDate: '2049-09-20', approvalFlowId: flow.body.data.id,
    })
    expect(dispatch.status, dispatch.raw).toBe(201)
    const dispatchRequest = dispatch.body.data.request as { id: string, approval_instance_id: string }

    // The employee files a shift swap that names the viewer as the counterparty.
    const [swapShiftA, swapShiftB, employeeAssignment, viewerAssignment] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
    await pool.query(`INSERT INTO attendance_shifts(id,org_id,name,work_start_time,work_end_time)
      VALUES($1,$3,'Party swap early','09:00','13:00'),($2,$3,'Party swap late','14:00','18:00')`, [swapShiftA, swapShiftB, orgId])
    await pool.query(`INSERT INTO attendance_shift_assignments
      (id,org_id,user_id,shift_id,slot_index,start_date,end_date,is_active,publish_status,assignment_kind)
      VALUES($1,$5,$3,$6,0,'2049-09-24','2049-09-24',true,'published','regular'),
            ($2,$5,$4,$7,0,'2049-09-25','2049-09-25',true,'published','regular')`,
    [employeeAssignment, viewerAssignment, employee.userId, viewer.userId, orgId, swapShiftA, swapShiftB])
    const swap = await fixture.request('/api/attendance/shift-swap-requests', employee.token, {
      orgId, operationId: randomUUID(), requesterAssignmentId: employeeAssignment, counterpartyAssignmentId: viewerAssignment,
    })
    expect(swap.status, swap.raw).toBe(201)
    const swapRequest = swap.body.data.request as { id: string, approval_instance_id: string }

    // Both administrators hold the same user seat on both requests; only the viewer is a party.
    const partyInstances = [dispatchRequest.approval_instance_id, swapRequest.approval_instance_id]
    for (const instanceId of partyInstances) {
      await pool.query(`INSERT INTO approval_assignments(instance_id,assignment_type,assignee_id,node_key,source_step,is_active)
        VALUES($1,'user',$2,'attendance_request_step_0',0,true),($1,'user',$3,'attendance_request_step_0',0,true)`,
      [instanceId, viewer.userId, peer.userId])
    }
    const partyRequests = [dispatchRequest.id, swapRequest.id]

    async function inboxIds(token: string) {
      const page = await get(inbox + 'pending&pageSize=100', token)
      expect(page.status, page.raw).toBe(200)
      expect(page.body.data.total).toBe(page.body.data.items.length)
      return (page.body.data.items as Array<{ id: string }>).map(row => row.id).sort()
    }
    const peerInbox = await inboxIds(peer.token)
    expect(peerInbox).toEqual(expect.arrayContaining(partyRequests))
    expect(await inboxIds(viewer.token)).toEqual(peerInbox.filter(id => !partyRequests.includes(id)))

    for (const path of [
      '/api/approvals?tab=pending&pageSize=100',
      '/api/approvals?workflowKey=attendance.request&tab=pending&pageSize=100',
      // The approval center's default source filter.
      '/api/approvals?tab=pending&sourceSystem=all&pageSize=100',
    ]) {
      const peerList = await get(path, peer.token)
      expect(peerList.status, peerList.raw).toBe(200)
      expect(peerList.body.data.map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining(partyInstances))
      const viewerList = await get(path, viewer.token)
      expect(viewerList.status, viewerList.raw).toBe(200)
      const viewerIds = viewerList.body.data.map((row: { id: string }) => row.id)
      for (const instanceId of partyInstances) expect(viewerIds).not.toContain(instanceId)
    }

    const peerTodo = await get('/api/todo/items', peer.token)
    expect(peerTodo.status, peerTodo.raw).toBe(200)
    expect(peerTodo.body.items.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining(partyInstances))
    const viewerTodo = await get('/api/todo/items', viewer.token)
    expect(viewerTodo.status, viewerTodo.raw).toBe(200)
    for (const instanceId of partyInstances) {
      expect(viewerTodo.body.items.map((item: { id: string }) => item.id)).not.toContain(instanceId)
    }
    for (const path of ['/api/todo/count', '/api/approvals/pending-count']) {
      const peerCount = await get(path, peer.token)
      const viewerCount = await get(path, viewer.token)
      expect(peerCount.status, peerCount.raw).toBe(200)
      expect(viewerCount.status, viewerCount.raw).toBe(200)
      expect(peerCount.body.count - viewerCount.body.count).toBe(partyInstances.length)
    }

    for (const requestId of partyRequests) {
      for (const action of ['approve', 'reject']) {
        const denied = await fixture.request('/api/attendance/requests/' + requestId + '/' + action, viewer.token, { comment: 'Decision' })
        expect(denied.status, denied.raw).toBe(403)
        expect(denied.body.error).toEqual({ code: 'FORBIDDEN', message: 'Not authorized for this approval step' })
      }
    }
    const pending = await pool.query('SELECT status FROM attendance_requests WHERE id=ANY($1::uuid[])', [partyRequests])
    expect(pending.rows.map(row => row.status)).toEqual(['pending', 'pending'])
  })
})
