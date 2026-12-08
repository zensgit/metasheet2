import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import { createOnlinePunchDbFixture } from '../utils/attendance-online-punch-db'
import { up as applyShorteningMigration, down as rollbackShorteningMigration } from '../../src/db/migrations/zzzz20261208110000_comp_time_shortening_revisions'

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) throw new Error('COMP_TIME_SHORTENING_ISOLATED_DATABASE_REQUIRED')
const f = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
type Actor = Awaited<ReturnType<typeof f.user>>
const day = new Date().toISOString().slice(0, 10)
const flags = {
  ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED: process.env.ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED,
  ATTENDANCE_COMP_TIME_SHORTENING_ENABLED: process.env.ATTENDANCE_COMP_TIME_SHORTENING_ENABLED,
  ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED: process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED,
}
let admin: Actor, employee: Actor, outsider: Actor, leaveTypeId: string, flowId: string
let migrationDb: Kysely<unknown>

async function setupEmployee(actor: Actor) {
  await f.pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES ($1,'attendance:write') ON CONFLICT DO NOTHING", [actor.userId])
  await f.pool.query("INSERT INTO user_roles(user_id,role_id) VALUES ($1,'attendance_employee') ON CONFLICT DO NOTHING", [actor.userId])
}
async function createApprovedLeave(actor: Actor, selectedFlowId = flowId) {
  const lot = await f.pool.query(`INSERT INTO attendance_leave_balances
    (org_id,user_id,leave_type_code,amount_minutes,remaining_minutes,source_type,source_key,status,granted_at)
    VALUES ($1,$2,'comp_time',480,480,'overtime_conversion',$3,'active',now()) RETURNING id`, [f.orgId, actor.userId, randomUUID()])
  const created = await f.request('/api/attendance/requests', actor.token, {
    orgId: f.orgId, operationId: randomUUID(), workDate: day, requestType: 'leave',
    leaveTypeId, minutes: 120, approvalFlowId: selectedFlowId,
  })
  expect(created.status, created.raw).toBe(201)
  const id = created.body.data.request.id as string
  const detail = await f.request(`/api/attendance/requests/${id}?orgId=${f.orgId}`, admin.token, undefined, 'GET')
  expect(detail.status, detail.raw).toBe(200)
  const cursor = detail.body.data.approvalCursor
  expect(cursor).toBeTruthy()
  const approved = await f.request(`/api/attendance/requests/${id}/approve`, admin.token, {
    operationId: randomUUID(), expectedApprovalVersion: cursor.version, expectedApprovalNode: cursor.node,
  })
  expect(approved.status, approved.raw).toBe(200)
  return { id, lotId: lot.rows[0].id as string }
}
async function facts(actor: Actor, requestId: string, lotId: string) {
  const request = await f.pool.query('SELECT status,metadata,requested_in_at,requested_out_at FROM attendance_requests WHERE id=$1', [requestId])
  const balances = await f.pool.query('SELECT remaining_minutes,status FROM attendance_leave_balances WHERE id=$1', [lotId])
  const events = await f.pool.query('SELECT event_type,delta_minutes,source_type,source_id FROM attendance_leave_balance_events WHERE balance_id=$1 ORDER BY created_at,id', [lotId])
  const calendar = await f.request(`/api/attendance/calendar?orgId=${f.orgId}&from=${day}&to=${day}`, actor.token, undefined, 'GET')
  expect(calendar.status, calendar.raw).toBe(200)
  return { request: request.rows[0], balance: balances.rows[0], events: events.rows, calendar: calendar.body.data.items.map((x: { work_date: string; meta: { leave_minutes: number } }) => ({ workDate: x.work_date, leaveMinutes: x.meta.leave_minutes })) }
}
function endpoint(id: string) { return `/api/attendance/requests/${id}/comp-time-shortening` }
async function createRound(actor: Actor, id: string, minutes: number, expectedMinutes: number, operationId = randomUUID()) {
  return f.request(endpoint(id), actor.token, { minutes, expectedMinutes, operationId })
}
async function decide(id: string, round: { id: string; fingerprint: string }, decision: 'approve' | 'reject', operationId = randomUUID(), actor = admin) {
  return f.request(`${endpoint(id)}/${round.id}/decision`, actor.token, { decision, fingerprint: round.fingerprint, operationId, ...(decision === 'reject' ? { comment: 'Synthetic reason' } : {}) })
}

describe('approved comp-time shortening real HTTP and isolated PostgreSQL', () => {
  beforeAll(async () => {
    process.env.ATTENDANCE_COMP_TIME_SHORTENING_ENABLED = 'false'
    process.env.ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED = 'true'
    migrationDb = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.ATTENDANCE_TEST_DATABASE_URL }) }) })
    admin = await f.start(); employee = await f.user(false); outsider = await f.user(false)
    await f.pool.query("INSERT INTO user_roles(user_id,role_id) VALUES ($1,'attendance_approver') ON CONFLICT DO NOTHING", [admin.userId])
    await f.pool.query("INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source) VALUES ($1,'attendance',true,'test_fixture') ON CONFLICT (user_id,namespace) DO UPDATE SET enabled=true", [admin.userId])
    const approvalActorRole = `shortening_approval_actor_${randomUUID()}`
    await f.pool.query('INSERT INTO roles(id,name) VALUES($1,$2)',[approvalActorRole,'Synthetic approval actor'])
    await f.pool.query("INSERT INTO role_permissions(role_id,permission_code) VALUES($1,'approvals:act')",[approvalActorRole])
    await f.pool.query('INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)',[admin.userId,approvalActorRole])
    await setupEmployee(employee); await setupEmployee(outsider)
    process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = f.orgId
    await f.pool.query(`INSERT INTO attendance_calculation_rollout_state (org_id,state,engine_version,reason_code,actor_id,version,prior_state,scope)
      VALUES ($1,'legacy','synthetic','TEST_FIXTURE',$2,1,NULL,'synthetic_staging')`, [f.orgId,admin.userId])
    await f.pool.query("UPDATE attendance_calculation_rollout_state SET state='shadow',prior_state='legacy',version=2 WHERE org_id=$1", [f.orgId])
    const type = await f.request('/api/attendance/leave-types',admin.token,{orgId:f.orgId,code:'comp_time',name:'Synthetic comp time',paid:false,requiresApproval:true})
    expect(type.status,type.raw).toBe(201); leaveTypeId=type.body.data.id
    const flow = await f.request('/api/attendance/approval-flows',admin.token,{orgId:f.orgId,name:'Synthetic leave',requestType:'leave',steps:[{approverUserIds:[admin.userId]}]})
    expect(flow.status,flow.raw).toBe(201); flowId=flow.body.data.id
  }, 120000)
  afterAll(async () => {
    await f.stop()
    await migrationDb?.destroy()
    for (const [key, value] of Object.entries(flags)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })

  it('rolls back and reapplies an unused migration without losing an existing cancellation round', async () => {
    const original = `legacy-document-${randomUUID()}`
    const engine = `legacy-round-${randomUUID()}`
    const round = `apr_${randomUUID()}`
    await f.pool.query(`INSERT INTO approval_instances (id,status,workflow_key,business_key,org_id,title)
      VALUES ($1,'approved','attendance.leave',$1,$3,'Synthetic'),($2,'pending','approval.cancel-round',$1,$3,'Synthetic')`, [original,engine,f.orgId])
    await f.pool.query(`INSERT INTO approval_rounds (id,document_id,kind,engine_instance_id,requested_by,outcome,policy_snapshot_at_create)
      VALUES ($1,$2,'cancel',$3,$4,'pending','{}'::jsonb)`,[round,original,engine,employee.userId])
    try {
      await rollbackShorteningMigration(migrationDb)
      expect((await f.pool.query('SELECT kind,outcome FROM approval_rounds WHERE id=$1',[round])).rows).toEqual([{kind:'cancel',outcome:'pending'}])
      await applyShorteningMigration(migrationDb)
      expect((await f.pool.query('SELECT kind,outcome FROM approval_rounds WHERE id=$1',[round])).rows).toEqual([{kind:'cancel',outcome:'pending'}])
    } finally {
      await f.pool.query('DELETE FROM approval_rounds WHERE id=$1',[round])
      await f.pool.query('DELETE FROM approval_instances WHERE id=ANY($1::text[])',[[original,engine]])
    }
  }, 120000)

  it('approves 120→60→30 exactly once, then cancels the remaining 30', async () => {
    const { id, lotId } = await createApprovedLeave(employee)
    const initial = await facts(employee,id,lotId)
    const sourceDetail = await f.request(`/api/attendance/requests/${id}?orgId=${f.orgId}`,employee.token,undefined,'GET')
    expect(sourceDetail.status,sourceDetail.raw).toBe(200)
    const sourceSnapshot = sourceDetail.body.data.requestSnapshot
    expect(sourceSnapshot).toMatchObject({version:expect.any(Number),fingerprint:expect.stringMatching(/^[0-9a-f]{64}$/)})
    expect(initial.request.metadata.minutes).toBe(120)
    expect(initial.balance.remaining_minutes).toBe(360)
    expect(initial.calendar).toEqual([{ workDate:day, leaveMinutes:120 }])
    const operationId = randomUUID()
    const created = await createRound(employee,id,60,120,operationId)
    expect(created.status,created.raw).toBe(201)
    const round = created.body.data.round
    expect(round).toMatchObject({originalMinutes:120,proposedMinutes:60})
    expect(await facts(employee,id,lotId)).toEqual(initial)
    const pendingInbox = await f.request('/api/attendance/approval-inbox?tab=pending&pageSize=100',admin.token,undefined,'GET')
    expect(pendingInbox.status,pendingInbox.raw).toBe(200)
    expect(pendingInbox.body.data.items.map((item: { id: string }) => item.id)).toContain(id)
    const duplicateCreate = await createRound(employee,id,60,120,operationId)
    expect(duplicateCreate.status,duplicateCreate.raw).toBe(201)
    expect(duplicateCreate.body.data.round.id).toBe(round.id)
    const collision = await createRound(employee,id,30,120)
    expect(collision.status).toBe(409)
    const engine = await f.pool.query('SELECT engine_instance_id FROM approval_rounds WHERE id=$1',[round.id])
    expect(engine.rows).toHaveLength(1)
    const forbiddenGeneric = await f.request(`/api/approvals/${encodeURIComponent(engine.rows[0].engine_instance_id)}/actions`,admin.token,{action:'approve'})
    expect(forbiddenGeneric.status,forbiddenGeneric.raw).toBe(409)
    const pendingDetail = await f.request(`/api/attendance/requests/${id}?orgId=${f.orgId}`,employee.token,undefined,'GET')
    const pendingSnapshot = pendingDetail.body.data.requestSnapshot ?? {version:0,fingerprint:'0'.repeat(64)}
    const forbiddenCancel = await f.request(`/api/attendance/requests/${id}/cancel`,employee.token,{
      operationId:randomUUID(),expectedSnapshotVersion:pendingSnapshot.version,expectedSnapshotFingerprint:pendingSnapshot.fingerprint,
    })
    expect(forbiddenCancel.status,forbiddenCancel.raw).toBe(409)
    const staleFingerprint = await decide(id,{ ...round, fingerprint:'0'.repeat(64) },'approve')
    expect(staleFingerprint.status).toBe(409)
    expect(await facts(employee,id,lotId)).toEqual(initial)
    const decisionId = randomUUID()
    const approved = await decide(id,round,'approve',decisionId)
    expect(approved.status,approved.raw).toBe(200)
    const once = await facts(employee,id,lotId)
    expect(once.request.status).toBe('approved')
    expect(once.request.metadata.minutes).toBe(60)
    expect(once.balance.remaining_minutes).toBe(420)
    expect(once.calendar).toEqual([{workDate:day,leaveMinutes:60}])
    const revisedDetail = await f.request(`/api/attendance/requests/${id}?orgId=${f.orgId}`,employee.token,undefined,'GET')
    expect(revisedDetail.status,revisedDetail.raw).toBe(200)
    const revisedSnapshot = revisedDetail.body.data.requestSnapshot
    expect(sourceSnapshot.version).toBe(1)
    expect(revisedSnapshot.version).toBe(2)
    expect(revisedSnapshot.fingerprint).not.toBe(sourceSnapshot.fingerprint)
    const staleCancel = await f.request(`/api/attendance/requests/${id}/cancel`,employee.token,{
      operationId:randomUUID(),expectedSnapshotVersion:sourceSnapshot.version,expectedSnapshotFingerprint:sourceSnapshot.fingerprint,
    })
    expect(staleCancel.status,staleCancel.raw).toBe(409)
    expect(await facts(employee,id,lotId)).toEqual(once)
    const replay = await decide(id,round,'approve',decisionId)
    expect(replay.status,replay.raw).toBe(200)
    expect(replay.body).toEqual(approved.body)
    expect(await facts(employee,id,lotId)).toEqual(once)
    const second = await createRound(employee,id,30,60)
    expect(second.status,second.raw).toBe(201)
    const staleRound = await decide(id,round,'approve')
    expect(staleRound.status).toBe(409)
    const secondDecision = await decide(id,second.body.data.round,'approve')
    expect(secondDecision.status,secondDecision.raw).toBe(200)
    const twice = await facts(employee,id,lotId)
    expect(twice.request.metadata.minutes).toBe(30)
    expect(twice.balance.remaining_minutes).toBe(450)
    expect(twice.calendar).toEqual([{workDate:day,leaveMinutes:30}])
    const detail = await f.request(`/api/attendance/requests/${id}?orgId=${f.orgId}`,employee.token,undefined,'GET')
    const snapshot = detail.body.data.requestSnapshot
    expect(snapshot.version).toBe(3)
    expect(snapshot.fingerprint).not.toBe(revisedSnapshot.fingerprint)
    process.env.ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED = 'false'
    let cancelled
    try {
      const cancelBody = {operationId:randomUUID(),expectedSnapshotVersion:snapshot.version,expectedSnapshotFingerprint:snapshot.fingerprint}
      cancelled = await f.request(`/api/attendance/requests/${id}/cancel`,employee.token,cancelBody)
      const repeatedCancel = await f.request(`/api/attendance/requests/${id}/cancel`,employee.token,cancelBody)
      expect(repeatedCancel.status,repeatedCancel.raw).toBe(200)
      expect(repeatedCancel.body).toEqual(cancelled.body)
    } finally {
      process.env.ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED = 'true'
    }
    expect(cancelled.status,cancelled.raw).toBe(200)
    const final = await facts(employee,id,lotId)
    expect(final.request.status).toBe('cancelled')
    expect(final.balance.remaining_minutes).toBe(480)
    expect(final.calendar).toEqual([{workDate:day,leaveMinutes:0}])
    const historicalReplay = await decide(id,round,'approve',decisionId)
    expect(historicalReplay.status,historicalReplay.raw).toBe(200)
    expect(historicalReplay.body).toEqual(approved.body)
    expect(await facts(employee,id,lotId)).toEqual(final)
  }, 120000)

  it('rejection keeps original, calendar and balances untouched, and denies a different user', async () => {
    const { id, lotId } = await createApprovedLeave(outsider)
    const before = await facts(outsider,id,lotId)
    const denied = await createRound(employee,id,60,120)
    expect([403,404]).toContain(denied.status)
    const created = await createRound(outsider,id,60,120)
    expect(created.status,created.raw).toBe(201)
    const round = created.body.data.round
    const noComment = await f.request(`${endpoint(id)}/${round.id}/decision`,admin.token,{decision:'reject',fingerprint:round.fingerprint,operationId:randomUUID()})
    expect(noComment.status).toBe(400)
    const unauthorized = await f.request(`${endpoint(id)}/${round.id}/decision`,employee.token,{decision:'approve',fingerprint:round.fingerprint,operationId:randomUUID()})
    expect([403,404]).toContain(unauthorized.status)
    const rejectionId = randomUUID()
    const rejected = await decide(id,round,'reject',rejectionId)
    expect(rejected.status,rejected.raw).toBe(200)
    const replay = await decide(id,round,'reject',rejectionId)
    expect(replay.status,replay.raw).toBe(200)
    expect(replay.body).toEqual(rejected.body)
    expect(await facts(outsider,id,lotId)).toEqual(before)
    const read = await f.request(endpoint(id),outsider.token,undefined,'GET')
    expect(read.status,read.raw).toBe(200)
    expect(read.body.data.round.comment).toBe('Synthetic reason')
  }, 120000)

  it('requires both current seats and rejects a second vote from the first supervisor', async () => {
    const supervisor = await f.user(false)
    const subject = await f.user(false)
    await setupEmployee(subject)
    const flow = await f.request('/api/attendance/approval-flows',admin.token,{
      orgId:f.orgId,name:'Synthetic two-seat leave',requestType:'leave',steps:[{approverUserIds:[admin.userId,supervisor.userId]}],
    })
    expect(flow.status,flow.raw).toBe(201)
    const { id,lotId } = await createApprovedLeave(subject,flow.body.data.id)
    const created = await createRound(subject,id,60,120)
    expect(created.status,created.raw).toBe(201)
    const round = created.body.data.round
    const before = await facts(subject,id,lotId)
    const partial = await decide(id,round,'approve')
    expect(partial.status,partial.raw).toBe(200)
    expect(partial.body.data.round.status).toBe('pending')
    expect(await facts(subject,id,lotId)).toEqual(before)
    const duplicateVote = await decide(id,round,'approve')
    expect(duplicateVote.status,duplicateVote.raw).toBe(403)
    expect(await facts(subject,id,lotId)).toEqual(before)
    const final = await decide(id,round,'approve',randomUUID(),supervisor)
    expect(final.status,final.raw).toBe(200)
    expect(final.body.data.round.status).toBe('applied')
    expect((await facts(subject,id,lotId)).balance.remaining_minutes).toBe(420)
  }, 120000)

  it('does not expose or decide an original document across organizations', async () => {
    const subject = await f.user(false)
    await setupEmployee(subject)
    const { id, lotId } = await createApprovedLeave(subject)
    const before = await facts(subject,id,lotId)
    const created = await createRound(subject,id,60,120)
    expect(created.status,created.raw).toBe(201)
    const foreign = await f.user(false)
    const foreignOrg = randomUUID()
    await f.pool.query('DELETE FROM user_orgs WHERE user_id=$1 AND org_id=$2',[foreign.userId,f.orgId])
    await f.pool.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)',[foreign.userId,foreignOrg])
    const minted = await f.request(`/api/auth/dev-token?userId=${foreign.userId}&tenantId=${foreignOrg}&roles=viewer&perms=attendance:read,attendance:write`,undefined,undefined,'GET')
    expect(minted.status,minted.raw).toBe(200)
    const token = minted.body.token as string
    const lookup = await f.request(endpoint(id),token,undefined,'GET')
    expect([403,404]).toContain(lookup.status)
    const launch = await f.request(endpoint(id),token,{minutes:60,expectedMinutes:120,operationId:randomUUID()})
    expect([403,404]).toContain(launch.status)
    const round = created.body.data.round
    const action = await f.request(`${endpoint(id)}/${round.id}/decision`,token,{decision:'approve',fingerprint:round.fingerprint,operationId:randomUUID()})
    expect([403,404]).toContain(action.status)
    expect(await facts(subject,id,lotId)).toEqual(before)
  }, 120000)

  it('rolls back the original, balance and receipt if the ledger insert fails', async () => {
    const subject = await f.user(false)
    await setupEmployee(subject)
    const { id, lotId } = await createApprovedLeave(subject)
    const created = await createRound(subject,id,60,120)
    expect(created.status,created.raw).toBe(201)
    const round = created.body.data.round
    const before = await facts(subject,id,lotId)
    const suffix = randomUUID().replaceAll('-','')
    const fn = `shortening_fault_${suffix}`
    const trigger = `shortening_fault_${suffix}`
    await f.pool.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.balance_id = '${lotId}'::uuid AND NEW.event_type = 'reverse' THEN RAISE EXCEPTION 'synthetic ledger failure'; END IF; RETURN NEW; END $$`)
    await f.pool.query(`CREATE TRIGGER ${trigger} AFTER INSERT ON attendance_leave_balance_events FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
    const operationId = randomUUID()
    try {
      const failure = await decide(id,round,'approve',operationId)
      expect(failure.status).toBeGreaterThanOrEqual(500)
      expect(await facts(subject,id,lotId)).toEqual(before)
      const pending = await f.request(endpoint(id),subject.token,undefined,'GET')
      expect(pending.status,pending.raw).toBe(200)
      expect(pending.body.data.round.status).toBe('pending')
    } finally {
      await f.pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON attendance_leave_balance_events`)
      await f.pool.query(`DROP FUNCTION IF EXISTS ${fn}()`)
    }
    const retry = await decide(id,round,'approve',operationId)
    expect(retry.status,retry.raw).toBe(200)
    const after = await facts(subject,id,lotId)
    expect(after.balance.remaining_minutes).toBe(420)
    expect(after.request.metadata.minutes).toBe(60)
  }, 120000)

  it('attributes a multi-lot reduction, discloses expired portions and leaves an unrelated lot untouched', async () => {
    const subject = await f.user(false)
    await setupEmployee(subject)
    const first = await f.pool.query(`INSERT INTO attendance_leave_balances
      (org_id,user_id,leave_type_code,amount_minutes,remaining_minutes,source_type,source_key,status,granted_at,expires_at)
      VALUES($1,$2,'comp_time',80,80,'overtime_conversion',$3,'active',now(),now()+interval '1 day') RETURNING id`,[f.orgId,subject.userId,randomUUID()])
    const second = await f.pool.query(`INSERT INTO attendance_leave_balances
      (org_id,user_id,leave_type_code,amount_minutes,remaining_minutes,source_type,source_key,status,granted_at,expires_at)
      VALUES($1,$2,'comp_time',40,40,'overtime_conversion',$3,'active',now(),now()+interval '2 days') RETURNING id`,[f.orgId,subject.userId,randomUUID()])
    const { id,lotId: unrelated } = await createApprovedLeave(subject)
    const firstId = first.rows[0].id as string, secondId = second.rows[0].id as string
    const balances = async () => (await f.pool.query('SELECT id,remaining_minutes FROM attendance_leave_balances WHERE id=ANY($1::uuid[])',[[firstId,secondId,unrelated]])).rows
    const byId = (rows: Array<{ id: string; remaining_minutes: number }>, id: string) => rows.find(row => row.id === id)?.remaining_minutes
    const originalLots = await balances()
    expect([byId(originalLots,firstId),byId(originalLots,secondId),byId(originalLots,unrelated)]).toEqual([0,0,480])
    // Advance only this synthetic lot's expiration to represent an elapsed expiry.
    await f.pool.query("UPDATE attendance_leave_balances SET expires_at=now()-interval '1 minute' WHERE id=$1",[firstId])
    const created = await createRound(subject,id,30,120)
    expect(created.status,created.raw).toBe(201)
    const approved = await decide(id,created.body.data.round,'approve')
    expect(approved.status,approved.raw).toBe(200)
    const disclosure = await f.request(endpoint(id),subject.token,undefined,'GET')
    expect(disclosure.status,disclosure.raw).toBe(200)
    expect(disclosure.body.data.round.balanceAdjustment).toEqual({returnedMinutes:40,expiredMinutes:50})
    const after = await balances()
    expect([byId(after,firstId),byId(after,secondId),byId(after,unrelated)]).toEqual([0,40,480])
    const receipts = await f.pool.query(`SELECT balance_id,returned_minutes,expired_minutes
      FROM attendance_comp_time_shortening_receipts WHERE request_id=$1 ORDER BY returned_minutes`,[id])
    expect(receipts.rows).toEqual([
      {balance_id:firstId,returned_minutes:0,expired_minutes:50},
      {balance_id:secondId,returned_minutes:40,expired_minutes:0},
    ])
    const calendar = await f.request(`/api/attendance/calendar?orgId=${f.orgId}&from=${day}&to=${day}`,subject.token,undefined,'GET')
    expect(calendar.status,calendar.raw).toBe(200)
    expect(calendar.body.data.items[0].meta.leave_minutes).toBe(30)
  }, 120000)

  it('refuses approval after its payroll cycle closes without changing the pending request', async () => {
    const subject = await f.user(false)
    await setupEmployee(subject)
    const { id,lotId } = await createApprovedLeave(subject)
    const created = await createRound(subject,id,60,120)
    expect(created.status,created.raw).toBe(201)
    const before = await facts(subject,id,lotId)
    const cycleId = randomUUID()
    await f.pool.query("INSERT INTO attendance_payroll_cycles(id,org_id,start_date,end_date,status) VALUES($1,$2,$3,$3,'closed')",[cycleId,f.orgId,day])
    const operationId = randomUUID()
    try {
      const blocked = await decide(id,created.body.data.round,'approve',operationId)
      expect(blocked.status,blocked.raw).toBe(409)
      expect(await facts(subject,id,lotId)).toEqual(before)
      const read = await f.request(endpoint(id),subject.token,undefined,'GET')
      expect(read.status,read.raw).toBe(200)
      expect(read.body.data.round.status).toBe('pending')
    } finally {
      await f.pool.query('DELETE FROM attendance_payroll_cycles WHERE id=$1',[cycleId])
    }
    const approved = await decide(id,created.body.data.round,'approve',operationId)
    expect(approved.status,approved.raw).toBe(200)
    expect((await facts(subject,id,lotId)).balance.remaining_minutes).toBe(420)
  }, 120000)

  it('refuses migration rollback after a shortening was used and preserves its data', async () => {
    const before = await f.pool.query('SELECT count(*)::int AS n FROM attendance_comp_time_shortening_receipts')
    expect(before.rows[0].n).toBeGreaterThan(0)
    await expect(rollbackShorteningMigration(migrationDb)).rejects.toThrow('COMP_TIME_SHORTENING_ROLLBACK_DATA_PRESENT')
    expect((await f.pool.query('SELECT count(*)::int AS n FROM attendance_comp_time_shortening_receipts')).rows).toEqual(before.rows)
  }, 120000)
})
