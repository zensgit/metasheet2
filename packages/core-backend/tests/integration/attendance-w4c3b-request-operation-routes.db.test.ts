import { requestOnlinePunchFixture } from '../utils/attendance-online-punch-fixture'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import type { MetaSheetServer } from '../../src/index'
import {
  restoreAttendanceSettingsRow,
  snapshotAttendanceSettingsRow,
  type AttendanceSettingsRowSnapshot,
} from '../utils/attendance-settings-row'

const dbUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
const describeIfDatabase = dbUrl ? describe : describe.skip

type JsonResponse = { status: number; body: Record<string, any> | null; raw: string }

function canListen(): Promise<boolean> {
  const probe = net.createServer()
  return new Promise((resolve) => {
    probe.once('error', () => resolve(false))
    probe.listen(0, '127.0.0.1', () => probe.close(() => resolve(true)))
  })
}

const requestJson = (...args: Parameters<typeof rawRequestJson>): ReturnType<typeof rawRequestJson> =>
  requestOnlinePunchFixture(args[0], args[1] ?? {}, rawRequestJson)

function rawRequestJson(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: Record<string, unknown> } = {},
): Promise<JsonResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const payload = options.body ? JSON.stringify(options.body) : null
    const request = http.request({
      method: options.method ?? 'GET',
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...options.headers,
      },
    }, (response) => {
      let raw = ''
      response.on('data', (chunk) => { raw += String(chunk) })
      response.on('end', () => {
        let body: Record<string, any> | null = null
        try { body = raw ? JSON.parse(raw) as Record<string, any> : null } catch { body = null }
        resolve({ status: response.statusCode ?? 0, body, raw })
      })
    })
    request.on('error', reject)
    if (payload) request.write(payload)
    request.end()
  })
}

describeIfDatabase('W4C-3b P13 request operation routes (real plugin, real PostgreSQL)', () => {
  let server: MetaSheetServer | undefined
  let pool: Pool
  const seededDefaultRuleIds: string[] = []
  const seededAdminPermissionUserIds: string[] = []
  let baseUrl = ''
  let settingsRowSnapshot: AttendanceSettingsRowSnapshot | undefined
  const pluginRequire = createRequire(import.meta.url)
  const priorEnv = {
    databaseUrl: process.env.DATABASE_URL,
    rbacBypass: process.env.RBAC_BYPASS,
    skipPlugins: process.env.SKIP_PLUGINS,
    rollout: process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED,
  }

  async function mintToken(userId: string, tenantId?: string): Promise<string> {
    const response = await requestJson(
      `${baseUrl}/api/auth/dev-token?userId=${encodeURIComponent(userId)}${tenantId ? `&tenantId=${encodeURIComponent(tenantId)}` : ''}&roles=admin&perms=${encodeURIComponent('*:*')}`,
    )
    const token = response.body?.token
    if (typeof token !== 'string' || !token) throw new Error(`failed to mint token: ${response.raw}`)
    return token
  }

  async function seedOrg(
    state: 'legacy' | 'shadow' | 'suspended',
    permission = 'attendance:admin',
  ) {
    const orgId = randomUUID()
    const userId = randomUUID()
    await pool.query(
      `INSERT INTO users
       (id, email, username, name, password_hash, role, permissions, is_active, is_admin, created_at, updated_at)
       VALUES ($1, $2, $1, 'W4C-3b request fixture', 'x', 'user', $3::jsonb,
               true, false, now(), now())`,
      [userId, `w4c3b-request-${userId}@example.test`, JSON.stringify([permission])],
    )
    await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, orgId])
    if (permission === 'attendance:admin') {
      await pool.query(
        `INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:admin')`,
        [userId],
      )
      seededAdminPermissionUserIds.push(userId)
    }
    await pool.query(
      `INSERT INTO attendance_calculation_rollout_state
       (org_id, state, engine_version, reason_code, actor_id, version, prior_state, scope)
       VALUES ($1, 'legacy', 'w4c3b-request-test', 'TEST_FIXTURE', $2, 1, NULL, 'synthetic_staging')`,
      [orgId, userId],
    )
    if (state === 'shadow' || state === 'suspended') {
      await pool.query(
        `UPDATE attendance_calculation_rollout_state
            SET state = 'shadow', prior_state = 'legacy', version = 2
          WHERE org_id = $1`,
        [orgId],
      )
    }
    if (state === 'suspended') {
      await pool.query(
        `UPDATE attendance_calculation_rollout_state
            SET state = 'eligible', prior_state = 'shadow', version = 3
          WHERE org_id = $1`,
        [orgId],
      )
      await pool.query(
        `UPDATE attendance_calculation_rollout_state
            SET state = 'authoritative', prior_state = 'eligible', version = 4
          WHERE org_id = $1`,
        [orgId],
      )
      await pool.query(
        `UPDATE attendance_calculation_rollout_state
            SET state = 'suspended', prior_state = 'authoritative', version = 5
          WHERE org_id = $1`,
        [orgId],
      )
    }
    process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
    const defaultRule = await pool.query<{ id: string }>(
      `INSERT INTO attendance_rules
       (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
       SELECT $1, $2, 'owned timezone fixture', $3, 1, '09:00', '18:00', '[1,2,3,4,5]'::jsonb, true
       WHERE NOT EXISTS (SELECT 1 FROM attendance_rules WHERE org_id = $2 AND is_default = true)
       RETURNING id`,
      [randomUUID(), orgId, 'UTC'],
    )
    seededDefaultRuleIds.push(...defaultRule.rows.map(row => row.id))
    return { orgId, userId, token: await mintToken(userId, orgId) }
  }

  async function createRequest(
    fixture: Awaited<ReturnType<typeof seedOrg>>,
    workDate: string,
  ) {
    const response = await requestJson(`${baseUrl}/api/attendance/requests`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fixture.token}` },
      body: {
        operationId: randomUUID(),
        orgId: fixture.orgId,
        workDate,
        requestType: 'missed_check_in',
        requestedInAt: `${workDate}T09:00:00.000Z`,
        reason: 'W4C-3b decision fixture',
      },
    })
    expect(response.status, response.raw).toBe(201)
    const requestId = response.body?.data?.request?.id
    expect(typeof requestId).toBe('string')
    return requestId as string
  }

  async function loadApprovalCursor(requestId: string) {
    const result = await pool.query(
      `SELECT ai.id, ai.version, ai.current_node_key
         FROM attendance_requests ar
         JOIN approval_instances ai ON ai.id = ar.approval_instance_id
        WHERE ar.id = $1::uuid`,
      [requestId],
    )
    expect(result.rows).toHaveLength(1)
    return {
      approvalId: String(result.rows[0].id),
      version: Number(result.rows[0].version),
      node: String(result.rows[0].current_node_key),
    }
  }

  async function assignApprovalUser(
    approval: Awaited<ReturnType<typeof loadApprovalCursor>>,
    userId: string,
  ) {
    await pool.query(
      `INSERT INTO approval_assignments
         (instance_id, assignment_type, assignee_id, node_key, source_step, is_active, metadata)
       VALUES ($1, 'user', $2, $3, 0, TRUE, '{}'::jsonb)`,
      [approval.approvalId, userId, approval.node],
    )
  }

  async function seedOrgActor(orgId: string, permission: string) {
    const userId = randomUUID()
    await pool.query(
      `INSERT INTO users
         (id, email, username, name, password_hash, role, permissions, is_active, is_admin, activation_status)
       VALUES ($1, $2, $1, 'W4C-3b org actor', 'x', 'user', $3::jsonb,
               TRUE, FALSE, 'activated')`,
      [userId, `w4c3b-org-actor-${userId}@example.test`, JSON.stringify([permission])],
    )
    await pool.query(
      'INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)',
      [userId, orgId],
    )
    return { userId, token: await mintToken(userId, orgId) }
  }

  async function requestDecisionResidue(orgId: string, requestId: string, operationId: string | null = null) {
    const result = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM attendance_result_operations
           WHERE org_id = $1
             AND entrypoint = 'request_decision'
             AND (resolved_request_id = $2::uuid OR ($3::uuid IS NOT NULL AND operation_id = $3::uuid))) AS operations,
         (SELECT count(*)::int
            FROM attendance_result_event_outbox outbox
           WHERE outbox.org_id = $1
             AND outbox.entrypoint = 'request_decision'
             AND (
               ($3::uuid IS NOT NULL AND outbox.operation_id = $3::uuid)
               OR EXISTS (
                 SELECT 1 FROM attendance_result_operations operation
                  WHERE operation.org_id = outbox.org_id
                    AND operation.entrypoint = outbox.entrypoint
                    AND operation.operation_id = outbox.operation_id
                    AND operation.resolved_request_id = $2::uuid
               )
             )) AS outbox,
         (SELECT count(*)::int FROM approval_records pr
           JOIN attendance_requests ar ON ar.approval_instance_id = pr.instance_id
          WHERE ar.org_id = $1 AND ar.id = $2::uuid) AS approval_records`,
      [orgId, requestId, operationId],
    )
    return result.rows[0] as { operations: number; outbox: number; approval_records: number }
  }

  async function operationResidue(orgId: string, operationId: string, entrypoint: string) {
    const result = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM attendance_result_operations
           WHERE org_id = $1 AND operation_id = $2::uuid AND entrypoint = $3) AS operations,
         (SELECT count(*)::int FROM attendance_result_event_outbox
           WHERE org_id = $1 AND operation_id = $2::uuid AND entrypoint = $3) AS outbox,
         (SELECT source_ref FROM attendance_result_operations
           WHERE org_id = $1 AND operation_id = $2::uuid AND entrypoint = $3
           LIMIT 1) AS source_ref`,
      [orgId, operationId, entrypoint],
    )
    return result.rows[0] as { operations: number; outbox: number; source_ref: string | null }
  }

  async function dispatchCentralDecision(
    approvalId: string,
    actorId: string,
    action: 'approve' | 'reject',
  ) {
    const { ApprovalBridgeService } = await import('../../src/services/ApprovalBridgeService')
    const bridge = new ApprovalBridgeService(null)
    return bridge.dispatchAction(
      approvalId,
      { action, comment: `central ${action}` },
      { userId: actorId, userName: actorId },
    )
  }

  async function counts(orgId: string) {
    const result = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM attendance_requests WHERE org_id = $1) AS requests,
         (SELECT count(*)::int FROM attendance_request_calculation_snapshots WHERE org_id = $1) AS snapshots,
         (SELECT count(*)::int FROM attendance_result_operations WHERE org_id = $1) AS operations,
         (SELECT count(*)::int FROM attendance_result_event_outbox WHERE org_id = $1) AS outbox`,
      [orgId],
    )
    return result.rows[0] as { requests: number; snapshots: number; operations: number; outbox: number }
  }

  beforeAll(async () => {
    if (!dbUrl || !(await canListen())) throw new Error('W4C3B_REQUEST_ROUTE_TEST_REQUIRES_DATABASE_AND_LOOPBACK')
    process.env.DATABASE_URL = dbUrl
    process.env.RBAC_BYPASS = 'true'
    process.env.SKIP_PLUGINS = 'false'
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
    const loaded = await import('../../src/index')
    server = new loaded.MetaSheetServer({
      port: 0,
      host: '127.0.0.1',
      pluginDirs: [path.join(repoRoot, 'plugins', 'plugin-attendance')],
    })
    await server.start()
    const address = server.getAddress()
    if (!address || typeof address === 'string') throw new Error('attendance server did not expose a TCP address')
    baseUrl = `http://127.0.0.1:${address.port}`
    pool = new Pool({ connectionString: dbUrl })
    settingsRowSnapshot = await snapshotAttendanceSettingsRow(pool)
  }, 120000)

  afterEach(async () => {
    if (pool) await restoreAttendanceSettingsRow(pool, settingsRowSnapshot)
    const plugin = pluginRequire('../../../../plugins/plugin-attendance/index.cjs') as {
      resetAttendanceSettingsCacheForTests?: () => void
    }
    plugin.resetAttendanceSettingsCacheForTests?.()
  })

  afterAll(async () => {
    await pool?.query(
      "DELETE FROM user_permissions WHERE user_id = ANY($1::text[]) AND permission_code = 'attendance:admin'",
      [seededAdminPermissionUserIds],
    ).catch(() => undefined)
    await pool?.query('DELETE FROM attendance_rules WHERE id = ANY($1::uuid[])', [seededDefaultRuleIds]).catch(() => undefined)
    await pool?.end().catch(() => undefined)
    if (server) await server.stop()
    for (const [key, value] of Object.entries({
      DATABASE_URL: priorEnv.databaseUrl,
      RBAC_BYPASS: priorEnv.rbacBypass,
      SKIP_PLUGINS: priorEnv.skipPlugins,
      ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED: priorEnv.rollout,
    })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it('scopes approval inbox to the current actor, organization and active trip member', async () => {
    const first = await seedOrg('shadow')
    const second = await seedOrg('shadow')
    const actor = await seedOrgActor(first.orgId, 'attendance:approve')
    const other = await seedOrgActor(first.orgId, 'attendance:approve')
    await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'attendance_approver'), ($2, 'attendance_approver')", [actor.userId, other.userId])
    await pool.query("INSERT INTO user_namespace_admissions (user_id, namespace, enabled) VALUES ($1, 'attendance', true), ($2, 'attendance', true)", [actor.userId, other.userId])
    const ownId = await createRequest(first, '2049-07-01')
    const otherId = await createRequest(first, '2049-07-02')
    const remoteId = await createRequest(second, '2049-07-03')
    const mineId = await createRequest({ ...actor, orgId: first.orgId }, '2049-07-05')
    const flow = await requestJson(`${baseUrl}/api/attendance/approval-flows`, {
      method: 'POST', headers: { Authorization: `Bearer ${first.token}` },
      body: { orgId: first.orgId, name: 'Synthetic trip inbox', requestType: 'business_trip', steps: [{ approverUserIds: [actor.userId] }] },
    })
    expect(flow.status, flow.raw).toBe(201)
    const start = new Date(Date.now() + 7 * 86400000)
    start.setUTCHours(0, 0, 0, 0)
    const trip = await requestJson(`${baseUrl}/api/attendance/business-trip-requests`, {
      method: 'POST', headers: { Authorization: `Bearer ${first.token}` },
      body: { operationId: randomUUID(), destinationTimezone: 'Asia/Tokyo', startAt: start.toISOString(), endAt: new Date(start.getTime() + 86400000).toISOString(), approvalFlowId: flow.body?.data.id },
    })
    expect(trip.status, trip.raw).toBe(201)
    const tripId = trip.body?.data.request.id as string
    const ownApproval = await loadApprovalCursor(ownId)
    const otherApproval = await loadApprovalCursor(otherId)
    const remoteApproval = await loadApprovalCursor(remoteId)
    const mineApproval = await loadApprovalCursor(mineId)
    await pool.query('DELETE FROM approval_assignments WHERE instance_id = ANY($1::text[])', [
      [ownApproval.approvalId, otherApproval.approvalId, remoteApproval.approvalId, mineApproval.approvalId],
    ])
    await assignApprovalUser(ownApproval, actor.userId)
    await assignApprovalUser(otherApproval, other.userId)
    await assignApprovalUser(remoteApproval, actor.userId)
    const getInbox = (tab: string) => requestJson(`${baseUrl}/api/attendance/approval-inbox?tab=${tab}`, {
      headers: { Authorization: `Bearer ${actor.token}` },
    })
    const pending = await getInbox('pending')
    expect(pending.status, pending.raw).toBe(200)
    expect(pending.body?.data.total).toBe(2)
    expect(pending.body?.data.items.map((row: { id: string }) => row.id).sort()).toEqual([ownId, tripId].sort())
    expect(pending.body?.data.items.map((row: { user_id: string; user_name: string | null }) => ({ user_id: row.user_id, user_name: row.user_name })))
      .toEqual([{ user_id: first.userId, user_name: 'W4C-3b request fixture' }, { user_id: first.userId, user_name: 'W4C-3b request fixture' }])
    const otherInbox = await requestJson(`${baseUrl}/api/attendance/approval-inbox?tab=pending`, {
      headers: { Authorization: `Bearer ${other.token}` },
    })
    expect(otherInbox.status, otherInbox.raw).toBe(200)
    expect(otherInbox.body?.data.total).toBe(1)
    expect(otherInbox.body?.data.items.map((row: { id: string }) => row.id)).toEqual([otherId])

    await pool.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [actor.userId, first.orgId])
    const inactive = await getInbox('pending')
    expect(inactive.status, inactive.raw).toBe(200)
    expect(inactive.body?.data.total).toBe(1)
    expect(inactive.body?.data.items.map((row: { id: string }) => row.id)).toEqual([ownId])
    await pool.query('UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2', [actor.userId, first.orgId])
    await pool.query("INSERT INTO approval_records (instance_id, action, actor_id, to_status) VALUES ($1, 'approve', $2, 'approved'), ($3, 'approve', $4, 'approved'), ($5, 'reject', $2, 'rejected')", [ownApproval.approvalId, actor.userId, otherApproval.approvalId, other.userId, remoteApproval.approvalId])
    const processed = await getInbox('processed')
    expect(processed.status, processed.raw).toBe(200)
    expect(processed.body?.data.total).toBe(1)
    expect(processed.body?.data.items.map((row: { id: string }) => row.id)).toEqual([ownId])
    const mine = await getInbox('mine')
    expect(mine.status, mine.raw).toBe(200)
    expect(mine.body?.data.total).toBe(1)
    expect(mine.body?.data.items.map((row: { id: string }) => row.id)).toEqual([mineId])
    expect(mine.body?.data.items[0]).toEqual({ id: mineId, delegate_id: null, delegate_name: null, request_type: 'missed_check_in', work_date: '2049-07-05', user_id: actor.userId, user_name: 'W4C-3b org actor' })
    const invalid = await getInbox('bogus')
    expect(invalid.status).toBe(400)
    expect(invalid.body).toEqual({ ok: false, error: { code: 'INVALID_APPROVAL_INBOX_TAB' } })
    await pool.query("UPDATE user_namespace_admissions SET enabled = false WHERE user_id = $1 AND namespace = 'attendance'", [actor.userId])
    const denied = await getInbox('pending')
    expect(denied.status).toBe(403)
  })

  it('returns actual same-day employees and the creation actor on a delegated business trip', async () => {
    const admin = await seedOrg('shadow')
    const employee = await seedOrgActor(admin.orgId, 'attendance:write')
    const other = await seedOrgActor(admin.orgId, 'attendance:write')
    // #7134 leaves a request out of the pending queue of the administrator who filed it, so a second
    // administrator of the organization reads the queue for both trips.
    const reviewer = await seedOrgActor(admin.orgId, 'attendance:admin')
    const headers = (token: string) => ({ Authorization: 'Bearer ' + token })
    await pool.query("UPDATE users SET name=CASE WHEN id=$1 THEN 'Scheduler' ELSE 'Employee' END WHERE id=ANY($2::text[])", [admin.userId, [admin.userId, employee.userId, other.userId]])
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'attendance_admin'),($2,'attendance_admin')", [admin.userId, reviewer.userId])
    await pool.query("INSERT INTO user_namespace_admissions(user_id,namespace,enabled) VALUES($1,'attendance',true),($2,'attendance',true)", [admin.userId, reviewer.userId])
    // The flow route files a flow under the organization the request names (none named: the default
    // organization); the trip route looks the flow up in the signed organization, so name it.
    const flow = await requestJson(baseUrl + '/api/attendance/approval-flows', {
      method: 'POST', headers: headers(admin.token), body: { orgId: admin.orgId, name: 'Trip identity', requestType: 'business_trip', steps: [{ approverUserIds: [admin.userId] }] },
    })
    expect(flow.status, flow.raw).toBe(201)
    const start = new Date(Date.now() + 864000000)
    const trips = []
    for (const [actor, subject] of [[admin, employee], [other, other]] as const) {
      const trip = await requestJson(baseUrl + '/api/attendance/business-trip-requests', {
        method: 'POST', headers: headers(actor.token), body: { operationId: randomUUID(), userId: subject.userId,
          startAt: start.toISOString(), endAt: new Date(start.getTime() + 86400000).toISOString(),
          destinationTimezone: 'Asia/Tokyo', approvalFlowId: flow.body?.data.id },
      })
      expect(trip.status, trip.raw).toBe(201)
      trips.push(trip.body?.data.request.id)
    }
    const filerInbox = await requestJson(baseUrl + '/api/attendance/approval-inbox?tab=pending', { headers: headers(admin.token) })
    expect(filerInbox.status, filerInbox.raw).toBe(200)
    const filerIds = filerInbox.body?.data.items.map((r: { id: string }) => r.id)
    expect(filerIds).not.toContain(trips[0])
    expect(filerIds).toContain(trips[1])
    const inbox = await requestJson(baseUrl + '/api/attendance/approval-inbox?tab=pending', { headers: headers(reviewer.token) })
    expect(inbox.status, inbox.raw).toBe(200)
    for (const [index, subject] of [employee, other].entries()) {
      const identity = { user_id: subject.userId, user_name: 'Employee', delegate_id: index === 0 ? admin.userId : null,
        delegate_name: index === 0 ? 'Scheduler' : null }
      expect(inbox.body?.data.items.find((r: { id: string }) => r.id === trips[index])).toMatchObject(identity)
      const detail = await requestJson(baseUrl + '/api/attendance/requests/' + trips[index], { headers: headers(admin.token) })
      expect(detail.status, detail.raw).toBe(200)
      expect(detail.body?.data.request).toMatchObject(identity)
    }
  })

  it('keeps the filer id but not the filer name once the filer is no longer an organization member', async () => {
    const admin = await seedOrg('shadow')
    const employee = await seedOrgActor(admin.orgId, 'attendance:write')
    const approver = await seedOrgActor(admin.orgId, 'attendance:admin')
    const headers = (token: string) => ({ Authorization: 'Bearer ' + token })
    await pool.query("UPDATE users SET name=CASE WHEN id=$1 THEN 'Filing Admin' ELSE 'Employee' END WHERE id=ANY($2::text[])", [admin.userId, [admin.userId, employee.userId]])
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'attendance_admin'),($2,'attendance_admin')", [admin.userId, approver.userId])
    // The approval inbox reads the approver's attendance permissions through the namespace admission.
    await pool.query("INSERT INTO user_namespace_admissions(user_id,namespace,enabled) VALUES($1,'attendance',true),($2,'attendance',true)", [admin.userId, approver.userId])
    await pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'approvals:read')", [approver.userId])
    const flow = await requestJson(baseUrl + '/api/attendance/approval-flows', {
      method: 'POST', headers: headers(admin.token),
      body: { orgId: admin.orgId, name: 'Departed filer', requestType: 'business_trip', steps: [{ approverUserIds: [approver.userId] }] },
    })
    expect(flow.status, flow.raw).toBe(201)
    const start = new Date(Date.now() + 2592000000)
    const trip = await requestJson(baseUrl + '/api/attendance/business-trip-requests', {
      method: 'POST', headers: headers(admin.token), body: { operationId: randomUUID(), userId: employee.userId,
        startAt: start.toISOString(), endAt: new Date(start.getTime() + 86400000).toISOString(),
        destinationTimezone: 'Asia/Tokyo', approvalFlowId: flow.body?.data.id },
    })
    expect(trip.status, trip.raw).toBe(201)
    const tripId = trip.body?.data.request.id as string
    const approvalId = trip.body?.data.request.approval_instance_id as string
    await pool.query('DELETE FROM user_orgs WHERE user_id=$1 AND org_id=$2', [admin.userId, admin.orgId])

    const identity = { user_id: employee.userId, user_name: 'Employee', delegate_id: admin.userId, delegate_name: null }
    const inbox = await requestJson(baseUrl + '/api/attendance/approval-inbox?tab=pending&pageSize=100', { headers: headers(approver.token) })
    expect(inbox.status, inbox.raw).toBe(200)
    expect(inbox.body?.data.items.find((row: { id: string }) => row.id === tripId)).toMatchObject(identity)
    const detail = await requestJson(baseUrl + '/api/attendance/requests/' + tripId, { headers: headers(approver.token) })
    expect(detail.status, detail.raw).toBe(200)
    expect(detail.body?.data.request).toMatchObject(identity)
    const platform = await requestJson(baseUrl + '/api/approvals?workflowKey=attendance.request&tab=pending&pageSize=100', { headers: headers(approver.token) })
    expect(platform.status, platform.raw).toBe(200)
    const row = (platform.body?.data as Array<{ id: string, subject?: Record<string, unknown> }>).find(item => item.id === approvalId)
    expect(row?.subject).toMatchObject({ userId: employee.userId, delegateId: admin.userId, delegateName: null })
    for (const body of [inbox.body, detail.body, platform.body]) expect(JSON.stringify(body)).not.toContain('Filing Admin')
  })

  it('returns organization-bound requester identity for inbox and detail without dropping legacy rows', async () => {
    const org = await seedOrg('shadow')
    const remote = await seedOrg('shadow')
    const reviewer = await seedOrgActor(org.orgId, 'attendance:approve')
    const employee = await seedOrgActor(org.orgId, 'attendance:write')
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'attendance_approver'),($2,'attendance_employee')", [reviewer.userId, employee.userId])
    await pool.query("INSERT INTO user_namespace_admissions(user_id,namespace,enabled) VALUES($1,'attendance',true),($2,'attendance',true)", [reviewer.userId, employee.userId])
    await pool.query("UPDATE users SET name=CASE id WHEN $1 THEN '  Synthetic Requester One  ' WHEN $2 THEN 'Synthetic Requester Two' ELSE 'Remote Profile Secret' END WHERE id=ANY($3::text[])", [org.userId, employee.userId, [org.userId, employee.userId, remote.userId]])
    const firstId = await createRequest(org, '2049-07-11')
    const secondId = await createRequest({ ...employee, orgId: org.orgId }, '2049-07-11')
    const legacyId = await createRequest(org, '2049-07-12')
    const unboundId = await createRequest(org, '2049-07-13')
    const remoteId = await createRequest(remote, '2049-07-14')
    const missingUserId = 'legacy-requester-' + randomUUID()
    await pool.query('UPDATE attendance_requests SET user_id=$2 WHERE id=$1', [legacyId, missingUserId])
    await pool.query('UPDATE attendance_requests SET user_id=$2 WHERE id=$1', [unboundId, remote.userId])
    for (const requestId of [firstId, secondId, legacyId, unboundId, remoteId]) {
      const cursor = await loadApprovalCursor(requestId)
      await pool.query('DELETE FROM approval_assignments WHERE instance_id=$1', [cursor.approvalId])
      await assignApprovalUser(cursor, reviewer.userId)
    }
    const header = { Authorization: `Bearer ${reviewer.token}` }
    const priorBypass = process.env.RBAC_BYPASS
    process.env.RBAC_BYPASS = 'false'
    try {
      const inbox = await requestJson(`${baseUrl}/api/attendance/approval-inbox?tab=pending&pageSize=100`, { headers: header })
      expect(inbox.status, inbox.raw).toBe(200)
      expect(inbox.body?.data.total).toBe(4)
      expect(inbox.body?.data.items.slice().sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id))).toEqual([
        { id: firstId, delegate_id: null, delegate_name: null, request_type: 'missed_check_in', work_date: '2049-07-11', user_id: org.userId, user_name: 'Synthetic Requester One' },
        { id: secondId, delegate_id: null, delegate_name: null, request_type: 'missed_check_in', work_date: '2049-07-11', user_id: employee.userId, user_name: 'Synthetic Requester Two' },
        { id: legacyId, delegate_id: null, delegate_name: null, request_type: 'missed_check_in', work_date: '2049-07-12', user_id: missingUserId, user_name: null },
        { id: unboundId, delegate_id: null, delegate_name: null, request_type: 'missed_check_in', work_date: '2049-07-13', user_id: remote.userId, user_name: null },
      ].sort((a, b) => a.id.localeCompare(b.id)))
      for (const [requestId, userId, name] of [[firstId, org.userId, 'Synthetic Requester One'], [secondId, employee.userId, 'Synthetic Requester Two'], [legacyId, missingUserId, null], [unboundId, remote.userId, null]] as const) {
        const detail = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}`, { headers: header })
        expect(detail.status, detail.raw).toBe(200)
        expect({ user_id: detail.body?.data.request.user_id, user_name: detail.body?.data.request.user_name }).toEqual({ user_id: userId, user_name: name })
      }
      await pool.query("UPDATE users SET name='   ' WHERE id=$1", [employee.userId])
      const unnamedInbox = await requestJson(`${baseUrl}/api/attendance/approval-inbox?tab=pending&pageSize=100`, { headers: header })
      expect(unnamedInbox.status).toBe(200)
      expect(unnamedInbox.body?.data.total).toBe(4)
      expect(unnamedInbox.body?.data.items.find((row: { id: string }) => row.id === secondId)).toEqual({
        id: secondId, delegate_id: null, delegate_name: null, request_type: 'missed_check_in', work_date: '2049-07-11', user_id: employee.userId, user_name: null,
      })
      const unnamedDetail = await requestJson(`${baseUrl}/api/attendance/requests/${secondId}`, { headers: header })
      expect(unnamedDetail.status).toBe(200)
      expect({ user_id: unnamedDetail.body?.data.request.user_id, user_name: unnamedDetail.body?.data.request.user_name })
        .toEqual({ user_id: employee.userId, user_name: null })
      const forbidden = await requestJson(`${baseUrl}/api/attendance/requests/${firstId}`, { headers: { Authorization: `Bearer ${employee.token}` } })
      expect(forbidden.status).toBe(403)
      expect(forbidden.body).toEqual({ ok: false, error: { code: 'FORBIDDEN', message: 'No access to view request' } })
      const outside = await requestJson(`${baseUrl}/api/attendance/requests/${remoteId}`, { headers: header })
      expect(outside.status).toBe(404)
      expect(outside.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'Request not found' } })
      const mismatchedQuery = await requestJson(`${baseUrl}/api/attendance/requests/${remoteId}?orgId=${remote.orgId}`, { headers: header })
      expect(mismatchedQuery.status).toBe(404)
      expect(mismatchedQuery.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'Group not found' } })
      const mismatchedHeader = await requestJson(`${baseUrl}/api/attendance/requests/${remoteId}`, { headers: { ...header, 'x-org-id': remote.orgId } })
      expect(mismatchedHeader.status).toBe(404)
      expect(mismatchedHeader.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'Group not found' } })
      expect(JSON.stringify(inbox.body)).not.toContain('Remote Profile Secret')
    } finally {
      if (priorBypass === undefined) delete process.env.RBAC_BYPASS
      else process.env.RBAC_BYPASS = priorBypass
    }
  })

  it('replays shadow create and edit without duplicate source, snapshot, operation, or outbox rows', async () => {
    const fixture = await seedOrg('shadow')
    const createOperationId = randomUUID()
      const createBody = {
        operationId: createOperationId,
        orgId: fixture.orgId,
        workDate: '2049-08-01',
        requestType: 'missed_check_in',
        requestedInAt: '2049-08-01T09:00:00.000Z',
        reason: 'P13 create',
      }
      const headers = { Authorization: `Bearer ${fixture.token}` }
      const first = await requestJson(`${baseUrl}/api/attendance/requests`, { method: 'POST', headers, body: createBody })
      const replay = await requestJson(`${baseUrl}/api/attendance/requests`, { method: 'POST', headers, body: createBody })
      expect(first.status).toBe(201)
      expect(replay.status).toBe(201)
      expect(replay.body).toEqual(first.body)
      expect(await counts(fixture.orgId)).toEqual({ requests: 1, snapshots: 1, operations: 1, outbox: 1 })
      expect(await createResidue(fixture.orgId, createOperationId)).toMatchObject({
        source_ref: 'plugin-attendance:POST /api/attendance/requests',
      })

      const requestId = first.body?.data?.request?.id
      const snapshot = first.body?.data?.requestSnapshot
      expect(typeof requestId).toBe('string')
      expect(snapshot).toMatchObject({ version: 1 })
      const editOperationId = randomUUID()
      const editBody = {
        operationId: editOperationId,
        reason: 'P13 edit',
        expectedSnapshotVersion: snapshot.version,
        expectedSnapshotFingerprint: snapshot.fingerprint,
      }
      const edited = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}`, {
        method: 'PUT', headers, body: editBody,
      })
      const editReplay = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}`, {
        method: 'PUT', headers, body: editBody,
      })
      expect(edited.status, JSON.stringify(edited.body)).toBe(200)
      expect(editReplay.status).toBe(200)
      expect(editReplay.body).toEqual(edited.body)
    expect(await counts(fixture.orgId)).toEqual({ requests: 1, snapshots: 2, operations: 2, outbox: 2 })
  })

  it('keeps null-ID legacy bytes while producing zero W4 rows', async () => {
    const fixture = await seedOrg('legacy')
    const response = await requestJson(`${baseUrl}/api/attendance/requests`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fixture.token}` },
        body: {
          orgId: fixture.orgId,
          workDate: '2049-08-02',
          requestType: 'missed_check_in',
          requestedInAt: '2049-08-02T09:00:00.000Z',
          reason: 'legacy create',
        },
      })
      expect(response.status).toBe(201)
      expect(response.body?.data?.request).toMatchObject({
        org_id: fixture.orgId,
        request_type: 'missed_check_in',
      })
    expect(await counts(fixture.orgId)).toEqual({ requests: 1, snapshots: 0, operations: 0, outbox: 0 })
  })

  it('keeps stable-ID legacy replay durable without creating an outbox row', async () => {
    const fixture = await seedOrg('legacy')
    const operationId = randomUUID()
    const requestOptions = {
      method: 'POST',
      headers: { Authorization: `Bearer ${fixture.token}` },
      body: {
        operationId,
        orgId: fixture.orgId,
        workDate: '2049-08-22',
        requestType: 'missed_check_in',
        requestedInAt: '2049-08-22T09:00:00.000Z',
        reason: 'legacy compatibility replay',
      },
    }
    const first = await requestJson(`${baseUrl}/api/attendance/requests`, requestOptions)
    const replay = await requestJson(`${baseUrl}/api/attendance/requests`, requestOptions)

    expect(first.status, first.raw).toBe(201)
    expect(replay.status, replay.raw).toBe(201)
    expect(replay.body).toEqual(first.body)
    expect(await counts(fixture.orgId)).toEqual({ requests: 1, snapshots: 0, operations: 1, outbox: 0 })
  })

  it('keeps null-ID legacy decision validation bytes unchanged', async () => {
    const fixture = await seedOrg('legacy')
    const response = await requestJson(`${baseUrl}/api/attendance/requests/${randomUUID()}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fixture.token}` },
      body: { comment: 42 },
    })
    const legacyZodMessage = JSON.stringify([{
      code: 'invalid_type',
      expected: 'string',
      received: 'number',
      path: ['comment'],
      message: 'Expected string, received number',
    }], null, 2)
    expect(response.status).toBe(400)
    expect(response.raw).toBe(JSON.stringify({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: legacyZodMessage },
    }))
    expect(await counts(fixture.orgId)).toEqual({ requests: 0, snapshots: 0, operations: 0, outbox: 0 })
  })

  it('keeps null-ID legacy decisions tolerant of W4-only OCC fields', async () => {
    const fixture = await seedOrg('legacy')
    const response = await requestJson(`${baseUrl}/api/attendance/requests/${randomUUID()}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fixture.token}` },
      body: { comment: 'legacy payload', expectedApprovalVersion: 'not-an-integer' },
    })
    expect(response.status).toBe(404)
    expect(response.raw).toBe(JSON.stringify({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'Request not found' },
    }))
    expect(await counts(fixture.orgId)).toEqual({ requests: 0, snapshots: 0, operations: 0, outbox: 0 })
  })

  it('blocks suspended create before request, approval, snapshot, operation, and outbox DML', async () => {
    const fixture = await seedOrg('suspended')
    const response = await requestJson(`${baseUrl}/api/attendance/requests`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fixture.token}` },
        body: {
          operationId: randomUUID(),
          orgId: fixture.orgId,
          workDate: '2049-08-03',
          requestType: 'missed_check_in',
          requestedInAt: '2049-08-03T09:00:00.000Z',
        },
      })
      expect(response.status).toBe(503)
      expect(response.body?.error?.code).toBe('SEGMENT_CALCULATION_SUSPENDED')
    expect(await counts(fixture.orgId)).toEqual({ requests: 0, snapshots: 0, operations: 0, outbox: 0 })
  })

  it('replays a shadow cancellation without duplicating source, operation, or outbox rows', async () => {
    const fixture = await seedOrg('shadow')
    const headers = { Authorization: `Bearer ${fixture.token}` }
    const created = await requestJson(`${baseUrl}/api/attendance/requests`, {
      method: 'POST',
      headers,
      body: {
        operationId: randomUUID(),
        orgId: fixture.orgId,
        workDate: '2049-08-04',
        requestType: 'missed_check_in',
        requestedInAt: '2049-08-04T09:00:00.000Z',
        reason: 'P14 cancel replay',
      },
    })
    expect(created.status, created.raw).toBe(201)
    const requestId = created.body?.data?.request?.id
    const snapshot = created.body?.data?.requestSnapshot
    expect(typeof requestId).toBe('string')
    expect(snapshot).toMatchObject({ version: 1 })

    const cancelBody = {
      operationId: randomUUID(),
      expectedSnapshotVersion: snapshot.version,
      expectedSnapshotFingerprint: snapshot.fingerprint,
      comment: 'cancel once',
    }
    const first = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/cancel`, {
      method: 'POST', headers, body: cancelBody,
    })
    const replay = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/cancel`, {
      method: 'POST', headers, body: cancelBody,
    })
    expect(first.status, first.raw).toBe(200)
    expect(replay.status, replay.raw).toBe(200)
    expect(replay.body).toEqual(first.body)
    expect(first.body?.data).toMatchObject({ requestId, status: 'cancelled', orgId: fixture.orgId })
    expect(await counts(fixture.orgId)).toEqual({ requests: 1, snapshots: 1, operations: 2, outbox: 2 })

    const persisted = await pool.query(
      'SELECT status, resolved_by FROM attendance_requests WHERE id = $1::uuid AND org_id = $2',
      [requestId, fixture.orgId],
    )
    expect(persisted.rows).toEqual([{ status: 'cancelled', resolved_by: fixture.userId }])
  })

  it('rolls back approved-leave cancellation when P14 has no frozen parent calculation', async () => {
    const fixture = await seedOrg('shadow')
    const requestId = randomUUID()
    await pool.query(
      `INSERT INTO attendance_requests
         (id, org_id, user_id, work_date, request_type, status, reason)
       VALUES ($1::uuid, $2, $3, '2049-08-05', 'leave', 'approved', 'P14 no-parent route')`,
      [requestId, fixture.orgId, fixture.userId],
    )
    const before = await counts(fixture.orgId)
    const response = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fixture.token}` },
      body: { operationId: randomUUID(), comment: 'must fail closed' },
    })
    expect(response.status, response.raw).toBe(409)
    expect(response.body?.error).toMatchObject({
      code: 'ATTENDANCE_CANCELLATION_REVIEW_REQUIRED',
      details: [{ field: 'calculation', message: 'record_missing' }],
    })
    expect(await counts(fixture.orgId)).toEqual(before)
    const persisted = await pool.query(
      'SELECT status, resolved_by, resolved_at FROM attendance_requests WHERE id = $1::uuid AND org_id = $2',
      [requestId, fixture.orgId],
    )
    expect(persisted.rows).toEqual([{ status: 'approved', resolved_by: null, resolved_at: null }])
  })

  it.each(['legacy', 'shadow'] as const)('requires another approver to decide a pending leave request in %s', async posture => {
    const applicant = await seedOrg(posture, 'attendance:approve')
    const handler = await seedOrgActor(applicant.orgId, 'attendance:approve')
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'attendance_approver'),($2,'attendance_approver')", [applicant.userId, handler.userId])
    const leaveTypeId = randomUUID()
    await pool.query("INSERT INTO attendance_leave_types(id,org_id,code,name) VALUES($1,$2,'personal_leave','Personal leave')",
      [leaveTypeId, applicant.orgId])
    for (const [index, action] of (['approve', 'reject'] as const).entries()) {
      const created = await requestJson(baseUrl + '/api/attendance/requests', {
        method: 'POST', headers: { Authorization: 'Bearer ' + applicant.token },
        body: { orgId: applicant.orgId, operationId: randomUUID(), workDate: '2049-08-' + (21 + index),
          requestType: 'leave', leaveTypeId, minutes: 60, reason: 'Personal leave' },
      })
      expect(created.status, created.raw).toBe(201)
      const requestId = created.body?.data.request.id as string
      const path = baseUrl + '/api/attendance/requests/' + requestId + '/' + action
      const cursor = await loadApprovalCursor(requestId)
      const operationId = randomUUID()
      const command = { operationId, expectedApprovalVersion: cursor.version, expectedApprovalNode: cursor.node, comment: 'Decision' }
      for (const body of [{ comment: 'Decision' }, command]) {
        const refused = await requestJson(path, { method: 'POST', headers: { Authorization: 'Bearer ' + applicant.token }, body })
        expect(refused.status, refused.raw).toBe(403)
        expect(refused.body?.error).toEqual({ code: 'FORBIDDEN', message: 'Not authorized for this approval step' })
        expect(await requestDecisionResidue(applicant.orgId, requestId, operationId)).toEqual({ operations: 0, outbox: 0, approval_records: 0 })
        expect(await loadApprovalCursor(requestId)).toEqual(cursor)
        expect((await pool.query('SELECT status, resolved_at, resolved_by FROM attendance_requests WHERE id=$1', [requestId])).rows)
          .toEqual([{ status: 'pending', resolved_at: null, resolved_by: null }])
      }
      const handled = await requestJson(path, { method: 'POST', headers: { Authorization: 'Bearer ' + handler.token },
        body: posture === 'shadow' ? command : { comment: 'Decision' } })
      expect(handled.status, handled.raw).toBe(200)
      expect(handled.body?.data.status).toBe(action === 'approve' ? 'approved' : 'rejected')
    }
  })

  it.each(['legacy', 'shadow'] as const)('requires another approver to decide a business trip the administrator filed for an employee in %s', async posture => {
    const admin = await seedOrg(posture)
    const employee = await seedOrgActor(admin.orgId, 'attendance:write')
    const other = await seedOrgActor(admin.orgId, 'attendance:write')
    const handler = await seedOrgActor(admin.orgId, 'attendance:approve')
    const headers = (token: string) => ({ Authorization: 'Bearer ' + token })
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'attendance_admin')", [admin.userId])
    await pool.query("INSERT INTO user_namespace_admissions(user_id,namespace,enabled) VALUES($1,'attendance',true)", [admin.userId])
    const flow = await requestJson(baseUrl + '/api/attendance/approval-flows', {
      method: 'POST', headers: headers(admin.token),
      body: { orgId: admin.orgId, name: 'Trip filer', requestType: 'business_trip', steps: [{ approverUserIds: [handler.userId] }] },
    })
    expect(flow.status, flow.raw).toBe(201)
    // Final approval publishes a trip only if no shift straddles its start or end (ATTENDANCE_TRIP_PARTIAL_SHIFT).
    // The seeded rule works 09:00-18:00 at home in UTC and at the Tokyo destination (00:00-09:00 UTC), so each
    // trip runs from one UTC midnight to the next.
    const start = new Date(Date.now() + 1728000000)
    start.setUTCHours(0, 0, 0, 0)
    const fileTrip = async (actor: { token: string }, subjectId: string, offsetDays: number) => {
      const begin = new Date(start.getTime() + offsetDays * 86400000)
      const trip = await requestJson(baseUrl + '/api/attendance/business-trip-requests', {
        method: 'POST', headers: headers(actor.token), body: { operationId: randomUUID(), userId: subjectId,
          startAt: begin.toISOString(), endAt: new Date(begin.getTime() + 86400000).toISOString(),
          destinationTimezone: 'Asia/Tokyo', approvalFlowId: flow.body?.data.id },
      })
      expect(trip.status, trip.raw).toBe(201)
      return trip.body?.data.request.id as string
    }
    const commandFor = async (requestId: string, operationId: string) => {
      const cursor = await loadApprovalCursor(requestId)
      return { operationId, expectedApprovalVersion: cursor.version, expectedApprovalNode: cursor.node, comment: 'Decision' }
    }
    for (const [index, action] of (['approve', 'reject'] as const).entries()) {
      const filedByAdmin = await fileTrip(admin, employee.userId, index * 3)
      const path = baseUrl + '/api/attendance/requests/' + filedByAdmin + '/' + action
      const cursor = await loadApprovalCursor(filedByAdmin)
      const operationId = randomUUID()
      const command = await commandFor(filedByAdmin, operationId)
      for (const body of [{ comment: 'Decision' }, command]) {
        const refused = await requestJson(path, { method: 'POST', headers: headers(admin.token), body })
        expect(refused.status, refused.raw).toBe(403)
        expect(refused.body?.error).toEqual({ code: 'FORBIDDEN', message: 'Not authorized for this approval step' })
        expect(await requestDecisionResidue(admin.orgId, filedByAdmin, operationId)).toEqual({ operations: 0, outbox: 0, approval_records: 0 })
        expect(await loadApprovalCursor(filedByAdmin)).toEqual(cursor)
      }
      const handled = await requestJson(path, { method: 'POST', headers: headers(handler.token),
        body: posture === 'shadow' ? command : { comment: 'Decision' } })
      expect(handled.status, handled.raw).toBe(200)
      expect(handled.body?.data.status).toBe(action === 'approve' ? 'approved' : 'rejected')
    }
    // The same administrator still decides a trip that the employee filed.
    const filedByOther = await fileTrip(other, other.userId, 9)
    const adminDecision = await requestJson(baseUrl + '/api/attendance/requests/' + filedByOther + '/approve', {
      method: 'POST', headers: headers(admin.token),
      body: posture === 'shadow' ? await commandFor(filedByOther, randomUUID()) : { comment: 'Decision' },
    })
    expect(adminDecision.status, adminDecision.raw).toBe(200)
    expect(adminDecision.body?.data.status).toBe('approved')
  })

  it('replays a shadow reject with exact approval OCC and no duplicate decision residue', async () => {
    const fixture = await seedOrg('shadow', 'attendance:approve')
    await pool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,'attendance_approver')", [fixture.userId])
    const employee = await seedOrgActor(fixture.orgId, 'attendance:write')
    const requestId = await createRequest({ ...employee, orgId: fixture.orgId }, '2049-08-06')
    const approval = await loadApprovalCursor(requestId)
    await assignApprovalUser(approval, fixture.userId)
    const detail = await requestJson(baseUrl + '/api/attendance/requests/' + requestId, {
      headers: { Authorization: 'Bearer ' + fixture.token },
    })
    expect(detail.status, detail.raw).toBe(200)
    const cursor = detail.body?.data.approvalCursor
    expect(cursor).toEqual({ version: approval.version, node: approval.node })
    const operationId = randomUUID()
    const body = {
      operationId,
      expectedApprovalVersion: cursor.version,
      expectedApprovalNode: cursor.node,
      comment: 'reject exactly once',
    }
    const headers = { Authorization: `Bearer ${fixture.token}` }
    const stale = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST', headers, body: { ...body, operationId: randomUUID(), expectedApprovalVersion: cursor.version + 1 },
    })
    expect(stale.status, stale.raw).toBe(409)
    const first = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST', headers, body,
    })
    const replay = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST', headers, body,
    })
    expect(first.status, first.raw).toBe(200)
    expect(replay.status, replay.raw).toBe(200)
    expect(replay.body).toEqual(first.body)
    expect(first.body?.data).toMatchObject({ requestId, status: 'rejected' })
    expect(await requestDecisionResidue(fixture.orgId, requestId)).toEqual({
      operations: 1,
      outbox: 1,
      approval_records: 1,
    })
  })

  it('fails closed on missing OCC, incongruent replay, and a new operation after resolution', async () => {
    const fixture = await seedOrg('shadow')
    const employee = await seedOrgActor(fixture.orgId, 'attendance:write')
    const requestId = await createRequest({ ...employee, orgId: fixture.orgId }, '2049-08-07')
    const approval = await loadApprovalCursor(requestId)
    const headers = { Authorization: `Bearer ${fixture.token}` }

    const missingOccOperationId = randomUUID()
    const missingOcc = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST',
      headers,
      body: { operationId: missingOccOperationId, comment: 'missing OCC' },
    })
    expect(missingOcc.status, missingOcc.raw).toBe(400)
    expect(missingOcc.body?.error?.code).toBe('REQUEST_DECISION_OCC_REQUIRED')
    expect(await requestDecisionResidue(fixture.orgId, requestId, missingOccOperationId)).toEqual({
      operations: 0,
      outbox: 0,
      approval_records: 0,
    })

    const operationId = randomUUID()
    const acceptedBody = {
      operationId,
      expectedApprovalVersion: approval.version,
      expectedApprovalNode: approval.node,
      comment: 'accepted command',
    }
    const accepted = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST', headers, body: acceptedBody,
    })
    expect(accepted.status, accepted.raw).toBe(200)

    const conflict = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST',
      headers,
      body: { ...acceptedBody, comment: 'different command' },
    })
    expect(conflict.status, conflict.raw).toBe(409)
    expect(conflict.body?.error?.code).toBe('ATTENDANCE_OPERATION_CONFLICT')

    const resolvedRetry = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST',
      headers,
      body: {
        ...acceptedBody,
        operationId: randomUUID(),
      },
    })
    expect(resolvedRetry.status, resolvedRetry.raw).toBe(400)
    expect(resolvedRetry.body?.error?.code).toBe('INVALID_STATUS')
    expect(await requestDecisionResidue(fixture.orgId, requestId)).toEqual({
      operations: 1,
      outbox: 1,
      approval_records: 1,
    })
  })

  it('rejects a durable actor without active org membership before decision DML', async () => {
    const fixture = await seedOrg('shadow')
    const requestId = await createRequest(fixture, '2049-08-08')
    const approval = await loadApprovalCursor(requestId)
    const outsiderId = randomUUID()
    await pool.query(
      `INSERT INTO users
         (id, email, username, name, password_hash, role, permissions, is_active, is_admin, activation_status)
       VALUES ($1, $2, $1, 'W4C-3b outsider', 'x', 'user', '["attendance:approve"]'::jsonb,
               TRUE, FALSE, 'activated')`,
      [outsiderId, `w4c3b-outsider-${outsiderId}@example.test`],
    )
    await assignApprovalUser(approval, outsiderId)
    const outsiderToken = await mintToken(outsiderId)
    const operationId = randomUUID()
    const response = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${outsiderToken}` },
      body: {
        operationId,
        expectedApprovalVersion: approval.version,
        expectedApprovalNode: approval.node,
        comment: 'cross-org attempt',
      },
    })
    expect(response.status, response.raw).toBe(403)
    expect(response.body?.error?.code).toBe('FORBIDDEN')
    expect(await requestDecisionResidue(fixture.orgId, requestId, operationId)).toEqual({
      operations: 0,
      outbox: 0,
      approval_records: 0,
    })
  })

  it('accepts only the DB-backed platform-admin posture as the cross-org override', async () => {
    const fixture = await seedOrg('shadow')

    const impostorRequestId = await createRequest(fixture, '2049-08-14')
    const impostorApproval = await loadApprovalCursor(impostorRequestId)
    const impostorId = randomUUID()
    await pool.query(
      `INSERT INTO users
         (id, email, username, name, password_hash, role, permissions, is_active, is_admin, activation_status)
       VALUES ($1, $2, $1, 'W4C-3b marker-only admin', 'x', 'admin', '["attendance:approve"]'::jsonb,
               TRUE, TRUE, 'activated')`,
      [impostorId, `w4c3b-marker-admin-${impostorId}@example.test`],
    )
    await assignApprovalUser(impostorApproval, impostorId)
    const impostorOperationId = randomUUID()
    const impostorResponse = await requestJson(
      `${baseUrl}/api/attendance/requests/${impostorRequestId}/reject`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${await mintToken(impostorId)}` },
        body: {
          operationId: impostorOperationId,
          expectedApprovalVersion: impostorApproval.version,
          expectedApprovalNode: impostorApproval.node,
          comment: 'marker-only admin must not cross orgs',
        },
      },
    )
    expect(impostorResponse.status, impostorResponse.raw).toBe(403)
    expect(impostorResponse.body?.error?.code).toBe('FORBIDDEN')
    expect(await requestDecisionResidue(fixture.orgId, impostorRequestId, impostorOperationId)).toEqual({
      operations: 0,
      outbox: 0,
      approval_records: 0,
    })

    const platformRequestId = await createRequest(fixture, '2049-08-15')
    const platformApproval = await loadApprovalCursor(platformRequestId)
    const platformAdminId = randomUUID()
    await pool.query(
      `INSERT INTO users
         (id, email, username, name, password_hash, role, permissions, is_active, is_admin, activation_status)
       VALUES ($1, $2, $1, 'W4C-3b platform admin', 'x', 'user', '[]'::jsonb,
               TRUE, FALSE, 'activated')`,
      [platformAdminId, `w4c3b-platform-admin-${platformAdminId}@example.test`],
    )
    await pool.query(
      "INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')",
      [platformAdminId],
    )
    const platformOperationId = randomUUID()
    const platformResponse = await requestJson(
      `${baseUrl}/api/attendance/requests/${platformRequestId}/reject`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${await mintToken(platformAdminId)}` },
        body: {
          operationId: platformOperationId,
          expectedApprovalVersion: platformApproval.version,
          expectedApprovalNode: platformApproval.node,
          comment: 'DB-backed platform admin override',
        },
      },
    )
    expect(platformResponse.status, platformResponse.raw).toBe(200)
    expect(platformResponse.body?.data).toMatchObject({ requestId: platformRequestId, status: 'rejected' })
    expect(await requestDecisionResidue(fixture.orgId, platformRequestId, platformOperationId)).toEqual({
      operations: 1,
      outbox: 1,
      approval_records: 1,
    })
  })

  it('rejects an active same-org approver who is not assigned before decision DML', async () => {
    const fixture = await seedOrg('shadow')
    const requestId = await createRequest(fixture, '2049-08-09')
    const approval = await loadApprovalCursor(requestId)
    const unassigned = await seedOrgActor(fixture.orgId, 'attendance:approve')
    const operationId = randomUUID()
    const response = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${unassigned.token}` },
      body: {
        operationId,
        expectedApprovalVersion: approval.version,
        expectedApprovalNode: approval.node,
        comment: 'same-org unassigned attempt',
      },
    })
    expect(response.status, response.raw).toBe(403)
    expect(response.body?.error?.code).toBe('FORBIDDEN')
    expect(await requestDecisionResidue(fixture.orgId, requestId, operationId)).toEqual({
      operations: 0,
      outbox: 0,
      approval_records: 0,
    })
  })

  it('fails closed when frozen flow metadata disagrees with the locked approval step', async () => {
    const fixture = await seedOrg('shadow', 'attendance:approve')
    const employee = await seedOrgActor(fixture.orgId, 'attendance:write')
    const requestId = await createRequest({ ...employee, orgId: fixture.orgId }, '2049-08-12')
    const approval = await loadApprovalCursor(requestId)
    await pool.query(
      `UPDATE attendance_requests
          SET metadata = jsonb_set(
            COALESCE(metadata, '{}'::jsonb),
            '{approvalFlow}',
            $2::jsonb,
            TRUE
          )
        WHERE id = $1::uuid`,
      [requestId, JSON.stringify({
        steps: [
          { name: 'locked-step-zero', approverUserIds: ['someone-else'] },
          { name: 'forged-step-one', approverUserIds: [fixture.userId] },
        ],
        currentStep: 1,
      })],
    )
    await pool.query('DELETE FROM approval_assignments WHERE instance_id = $1', [approval.approvalId])
    await pool.query(
      `INSERT INTO approval_assignments
         (instance_id, assignment_type, assignee_id, node_key, source_step, is_active, metadata)
       VALUES ($1, 'user', $2, 'attendance_request_step_1', 1, TRUE, '{}'::jsonb)`,
      [approval.approvalId, fixture.userId],
    )
    const operationId = randomUUID()
    const response = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fixture.token}` },
      body: {
        operationId,
        expectedApprovalVersion: approval.version,
        expectedApprovalNode: approval.node,
      },
    })
    expect(response.status, response.raw).toBe(409)
    expect(response.body?.error?.code).toBe('APPROVAL_FLOW_STATE_CONFLICT')
    expect(await requestDecisionResidue(fixture.orgId, requestId, operationId)).toEqual({
      operations: 0,
      outbox: 0,
      approval_records: 0,
    })
    const unchanged = await pool.query(
      `SELECT ar.status AS request_status,
              ai.status AS approval_status,
              ai.version AS approval_version,
              ai.current_step,
              ai.current_node_key,
              count(aa.id) FILTER (WHERE aa.is_active = TRUE)::int AS active_assignments
         FROM attendance_requests ar
         JOIN approval_instances ai ON ai.id = ar.approval_instance_id
         LEFT JOIN approval_assignments aa ON aa.instance_id = ai.id
        WHERE ar.id = $1::uuid
        GROUP BY ar.status, ai.status, ai.version, ai.current_step, ai.current_node_key`,
      [requestId],
    )
    expect(unchanged.rows).toEqual([{
      request_status: 'pending',
      approval_status: 'pending',
      approval_version: approval.version,
      current_step: 0,
      current_node_key: approval.node,
      active_assignments: 1,
    }])
  })

  it('replays a scope-native dispatch decision after its mutable scheduler scope is revoked', async () => {
    const fixture = await seedOrg('shadow')
    const requestId = await createRequest(fixture, '2049-08-13')
    const approval = await loadApprovalCursor(requestId)
    const scheduler = await seedOrgActor(fixture.orgId, 'attendance:read')
    const attendanceGroupId = randomUUID()
    const scheduleGroupId = randomUUID()
    const shiftId = randomUUID()
    const departmentRef = `w4c3b-dept-${requestId}`
    await pool.query(
      `INSERT INTO attendance_groups (id, org_id, name, code, timezone)
       VALUES ($1, $2, $3, $4, 'UTC')`,
      [attendanceGroupId, fixture.orgId, `w4c3b-${requestId}`, `w4-${requestId.slice(0, 8)}`],
    )
    await pool.query(
      `INSERT INTO attendance_schedule_groups
         (id, org_id, name, code, attendance_group_id, department_ref, source, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, 'manual', TRUE)`,
      [scheduleGroupId, fixture.orgId, `w4c3b-${requestId}`, `sg-${requestId.slice(0, 8)}`, attendanceGroupId, departmentRef],
    )
    await pool.query(
      `INSERT INTO attendance_shifts (id, org_id, name, work_start_time, work_end_time)
       VALUES ($1, $2, $3, '09:00', '18:00')`,
      [shiftId, fixture.orgId, `w4c3b-${requestId}`],
    )
    await pool.query(
      `UPDATE attendance_requests
          SET request_type = 'schedule_dispatch',
              metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{approvalFlow}', $2::jsonb, TRUE)
        WHERE id = $1::uuid`,
      [requestId, JSON.stringify({ steps: [], currentStep: 0 })],
    )
    await pool.query(
      `INSERT INTO attendance_schedule_dispatch_requests
         (request_id, org_id, user_id, target_schedule_group_id, target_shift_id,
          start_date, end_date, source_key)
       VALUES ($1::uuid, $2, $3, $4::uuid, $5::uuid, '2049-08-13', '2049-08-13', $6)`,
      [requestId, fixture.orgId, fixture.userId, scheduleGroupId, shiftId, `w4c3b-dispatch:${requestId}`],
    )
    for (const [actions, scope] of [
      [['approve'], { userIds: [fixture.userId] }],
      [['dispatch'], {
        userIds: [fixture.userId],
        scheduleGroupIds: [scheduleGroupId],
        departments: [departmentRef],
      }],
    ] as const) {
      await pool.query(
        `INSERT INTO attendance_scheduler_scopes
           (id, org_id, subject_type, subject_ref, actions, scope, is_active, created_by, updated_by)
         VALUES ($1::uuid, $2, 'user', $3, $4::text[], $5::jsonb, TRUE, $3, $3)`,
        [randomUUID(), fixture.orgId, scheduler.userId, actions, JSON.stringify(scope)],
      )
    }

    const operationId = randomUUID()
    const body = {
      operationId,
      expectedApprovalVersion: approval.version,
      expectedApprovalNode: approval.node,
      comment: 'scope-native durable replay',
    }
    const headers = { Authorization: `Bearer ${scheduler.token}` }
    const first = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST', headers, body,
    })
    expect(first.status, first.raw).toBe(200)
    await pool.query(
      `UPDATE attendance_scheduler_scopes
          SET is_active = FALSE
        WHERE org_id = $1 AND subject_type = 'user' AND subject_ref = $2`,
      [fixture.orgId, scheduler.userId],
    )
    const replay = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/reject`, {
      method: 'POST', headers, body,
    })
    expect(replay.status, replay.raw).toBe(200)
    expect(replay.body).toEqual(first.body)
    expect(await requestDecisionResidue(fixture.orgId, requestId, operationId)).toEqual({
      operations: 1,
      outbox: 1,
      approval_records: 1,
    })
  })

  it('keeps central and plugin approve/reject paths single-bodied in both sequential orders', async () => {
    let dateOffset = 14
    for (const action of ['approve', 'reject'] as const) {
      for (const order of ['central-first', 'plugin-first'] as const) {
      const fixture = await seedOrg('shadow', 'attendance:approve')
      const employee = await seedOrgActor(fixture.orgId, 'attendance:write')
      const requestId = await createRequest(
        { ...employee, orgId: fixture.orgId },
        `2049-08-${dateOffset++}`,
      )
      const approval = await loadApprovalCursor(requestId)
      await assignApprovalUser(approval, fixture.userId)
      const headers = { Authorization: `Bearer ${fixture.token}` }
      const body = {
        operationId: randomUUID(),
        expectedApprovalVersion: approval.version,
        expectedApprovalNode: approval.node,
        comment: `${order} plugin ${action}`,
      }
      const pluginDecision = () => requestJson(
        `${baseUrl}/api/attendance/requests/${requestId}/${action}`,
        { method: 'POST', headers, body },
      )

      if (order === 'central-first') {
        await expect(
          dispatchCentralDecision(approval.approvalId, fixture.userId, action),
        ).rejects.toMatchObject({
          code: 'ATTENDANCE_CENTRAL_MUTATION_UNSUPPORTED',
          statusCode: 409,
        })
        expect(await requestDecisionResidue(fixture.orgId, requestId)).toEqual({
          operations: 0,
          outbox: 0,
          approval_records: 0,
        })
        const response = await pluginDecision()
        expect(response.status, response.raw).toBe(200)
      } else {
        const response = await pluginDecision()
        expect(response.status, response.raw).toBe(200)
        await expect(
          dispatchCentralDecision(approval.approvalId, fixture.userId, action),
        ).rejects.toMatchObject({
          code: 'INVALID_STATUS_TRANSITION',
          statusCode: 409,
        })
      }

      expect(await requestDecisionResidue(fixture.orgId, requestId)).toEqual({
        operations: 1,
        outbox: 1,
        approval_records: 1,
      })
      const terminal = await pool.query(
        `SELECT ar.status AS request_status,
                ai.status AS approval_status,
                ai.version AS approval_version,
                count(aa.id) FILTER (WHERE aa.is_active = TRUE)::int AS active_assignments
           FROM attendance_requests ar
           JOIN approval_instances ai ON ai.id = ar.approval_instance_id
           LEFT JOIN approval_assignments aa ON aa.instance_id = ai.id
          WHERE ar.id = $1::uuid AND ar.org_id = $2
          GROUP BY ar.status, ai.status, ai.version`,
        [requestId, fixture.orgId],
      )
      expect(terminal.rows).toEqual([{
        request_status: action === 'approve' ? 'approved' : 'rejected',
        approval_status: action === 'approve' ? 'approved' : 'rejected',
        approval_version: approval.version + 1,
        active_assignments: 0,
      }])
      }
    }
  })

  async function createResidue(orgId: string, operationId: string | null = null) {
    const result = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM attendance_requests WHERE org_id = $1) AS requests,
         (SELECT count(*)::int FROM attendance_request_calculation_snapshots WHERE org_id = $1) AS snapshots,
         (SELECT count(*)::int FROM attendance_schedule_dispatch_requests WHERE org_id = $1) AS schedule_dispatch,
         (SELECT count(*)::int FROM attendance_shift_swap_requests WHERE org_id = $1) AS shift_swap,
         (SELECT count(*)::int FROM approval_instances
           WHERE metadata ->> 'orgId' = $1) AS approval_instances,
         (SELECT count(*)::int FROM approval_assignments aa
           JOIN approval_instances ai ON ai.id = aa.instance_id
          WHERE ai.metadata ->> 'orgId' = $1) AS approval_assignments,
         (SELECT count(*)::int FROM approval_records ar
           JOIN approval_instances ai ON ai.id = ar.instance_id
          WHERE ai.metadata ->> 'orgId' = $1) AS approval_records,
         (SELECT count(*)::int FROM attendance_events WHERE org_id = $1) AS attendance_events,
         (SELECT count(*)::int FROM attendance_records WHERE org_id = $1) AS attendance_records,
         (SELECT count(*)::int FROM attendance_result_operations
           WHERE org_id = $1
             AND entrypoint = 'request_create'
             AND ($2::uuid IS NULL OR operation_id = $2::uuid)) AS operations,
         (SELECT count(*)::int FROM attendance_result_event_outbox
           WHERE org_id = $1
             AND entrypoint = 'request_create'
             AND ($2::uuid IS NULL OR operation_id = $2::uuid)) AS outbox,
         (SELECT source_ref FROM attendance_result_operations
           WHERE org_id = $1 AND entrypoint = 'request_create'
             AND ($2::uuid IS NULL OR operation_id = $2::uuid)
           ORDER BY created_at DESC NULLS LAST
           LIMIT 1) AS source_ref`,
      [orgId, operationId],
    )
    return result.rows[0] as {
      requests: number
      snapshots: number
      schedule_dispatch: number
      shift_swap: number
      approval_instances: number
      approval_assignments: number
      approval_records: number
      attendance_events: number
      attendance_records: number
      operations: number
      outbox: number
      source_ref: string | null
    }
  }

  async function seedOutdoorFlow(orgId: string, token: string) {
    const flowId = randomUUID()
    await pool.query(
      `INSERT INTO attendance_approval_flows
         (id, org_id, name, request_type, steps, is_active)
       VALUES ($1::uuid, $2, 'W4C-3b outdoor flow', 'outdoor_punch', '[]'::jsonb, TRUE)`,
      [flowId, orgId],
    )
    const settings = await requestJson(`${baseUrl}/api/attendance/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: {
        punchPolicy: {
          outdoor: {
            requireApproval: true,
            requireNote: false,
            requirePhoto: false,
            approvalFlowId: flowId,
          },
        },
        geoFence: { enabled: true, lat: 31.23, lng: 121.47, radiusMeters: 100 },
      },
    })
    expect(settings.status, settings.raw).toBe(200)
    return flowId
  }

  async function seedScheduleDispatchTargets(orgId: string, actorId: string) {
    const attendanceGroupId = randomUUID()
    const scheduleGroupId = randomUUID()
    const shiftId = randomUUID()
    const flowId = randomUUID()
    const subjectUserId = randomUUID()
    await pool.query(
      `INSERT INTO users
         (id, email, username, name, password_hash, role, permissions, is_active, is_admin, activation_status)
       VALUES ($1, $2, $1, 'dispatch subject', 'x', 'user', '[]'::jsonb, TRUE, FALSE, 'activated')`,
      [subjectUserId, `w4c3b-dispatch-subject-${subjectUserId}@example.test`],
    )
    await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [subjectUserId, orgId])
    await pool.query(
      `INSERT INTO attendance_groups (id, org_id, name, code, timezone)
       VALUES ($1::uuid, $2, 'w4c3b-ag', 'w4c3b-ag', 'UTC')`,
      [attendanceGroupId, orgId],
    )
    await pool.query(
      `INSERT INTO attendance_schedule_groups
         (id, org_id, name, code, attendance_group_id, department_ref, source, is_active)
       VALUES ($1::uuid, $2, 'w4c3b-sg', 'w4c3b-sg', $3::uuid, 'w4c3b-dept', 'manual', TRUE)`,
      [scheduleGroupId, orgId, attendanceGroupId],
    )
    await pool.query(
      `INSERT INTO attendance_shifts (id, org_id, name, work_start_time, work_end_time)
       VALUES ($1::uuid, $2, 'w4c3b-shift', '09:00', '18:00')`,
      [shiftId, orgId],
    )
    await pool.query(
      `INSERT INTO attendance_approval_flows
         (id, org_id, name, request_type, steps, is_active)
       VALUES ($1::uuid, $2, 'w4c3b-dispatch-flow', 'schedule_dispatch', '[]'::jsonb, TRUE)`,
      [flowId, orgId],
    )
    // Full attendance admin on actor covers dispatch authorization in these fixtures.
    await pool.query(
      `UPDATE users SET permissions = $2::jsonb WHERE id = $1`,
      [actorId, JSON.stringify(['attendance:admin', 'attendance:write', 'attendance:read', 'attendance:approve'])],
    )
    return { subjectUserId, scheduleGroupId, shiftId, flowId }
  }

  async function seedShiftSwapPair(orgId: string, actorId: string) {
    const counterpartyId = randomUUID()
    const shiftA = randomUUID()
    const shiftB = randomUUID()
    const assignmentA = randomUUID()
    const assignmentB = randomUUID()
    const flowId = randomUUID()
    await pool.query(
      `INSERT INTO users
         (id, email, username, name, password_hash, role, permissions, is_active, is_admin, activation_status)
       VALUES ($1, $2, $1, 'swap counterparty', 'x', 'user', '[]'::jsonb, TRUE, FALSE, 'activated')`,
      [counterpartyId, `w4c3b-swap-cp-${counterpartyId}@example.test`],
    )
    await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [counterpartyId, orgId])
    await pool.query(
      `INSERT INTO attendance_shifts (id, org_id, name, work_start_time, work_end_time)
       VALUES ($1::uuid, $3, 'swap-a', '09:00', '18:00'),
              ($2::uuid, $3, 'swap-b', '10:00', '19:00')`,
      [shiftA, shiftB, orgId],
    )
    await pool.query(
      `INSERT INTO attendance_shift_assignments
         (id, org_id, user_id, shift_id, start_date, end_date, is_active, publish_status,
          assignment_kind, slot_index)
       VALUES
         ($1::uuid, $3, $4, $5::uuid, '2049-09-01', '2049-09-01', TRUE, 'published', 'regular', 0),
         ($2::uuid, $3, $6, $7::uuid, '2049-09-02', '2049-09-02', TRUE, 'published', 'regular', 0)`,
      [assignmentA, assignmentB, orgId, actorId, shiftA, counterpartyId, shiftB],
    )
    await pool.query(
      `INSERT INTO attendance_approval_flows
         (id, org_id, name, request_type, steps, is_active)
       VALUES ($1::uuid, $2, 'w4c3b-swap-flow', 'shift_swap', '[]'::jsonb, TRUE)`,
      [flowId, orgId],
    )
    return { counterpartyId, assignmentA, assignmentB, flowId }
  }

  it('P13 create families: outdoor/schedule_dispatch/shift_swap shadow success with exact source_ref', async () => {
    // Outdoor
    {
      const fixture = await seedOrg('shadow')
      const flowId = await seedOutdoorFlow(fixture.orgId, fixture.token)
      const operationId = randomUUID()
      const requestOptions = {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          operationId,
          orgId: fixture.orgId,
          eventType: 'check_in',
          occurredAt: '2020-09-10T01:00:00.000Z',
          timezone: 'UTC',
          source: 'mobile',
          location: { lat: 0, lng: 0 },
          meta: { outdoor: true, note: 'field' },
        },
      }
      const punch = await requestJson(`${baseUrl}/api/attendance/punch`, requestOptions)
      await pool.query('UPDATE attendance_approval_flows SET is_active = FALSE WHERE id = $1::uuid', [flowId])
      const replay = await requestJson(`${baseUrl}/api/attendance/punch`, requestOptions)
      expect(punch.status, punch.raw).toBe(202)
      expect(replay.status, replay.raw).toBe(202)
      expect(replay.body).toEqual(punch.body)
      expect(punch.body?.data?.pendingApproval).toBe(true)
      const pairedReceipts = await pool.query(
        `SELECT entrypoint, identity_source_kind, state, source_ref, response_snapshot,
                normalized_business_input_snapshot FROM attendance_result_operations
         WHERE org_id=$1 AND operation_id=$2::uuid ORDER BY entrypoint`, [fixture.orgId, operationId],
      )
      expect(pairedReceipts.rows).toEqual([
        { entrypoint: 'live_punch', identity_source_kind: 'direct_live_punch', state: 'completed',
          source_ref: 'plugin-attendance:POST /api/attendance/punch:online-v1', normalized_business_input_snapshot: null,
          response_snapshot: { version: 'attendance-online-punch-v1', status: 202, body: punch.body } },
        { entrypoint: 'request_create', identity_source_kind: 'direct_request_create', state: 'completed',
          source_ref: 'plugin-attendance:POST /api/attendance/punch#outdoor-approval',
          normalized_business_input_snapshot: expect.any(Object), response_snapshot: punch.body },
      ])
      const residue = await createResidue(fixture.orgId, operationId)
      expect(residue).toMatchObject({
        requests: 1,
        snapshots: 1,
        approval_instances: 1,
        approval_assignments: 3,
        approval_records: 0,
        attendance_events: 0,
        attendance_records: 0,
        operations: 1,
        outbox: 1,
        source_ref: 'plugin-attendance:POST /api/attendance/punch#outdoor-approval',
      })
    }

    // Schedule dispatch
    {
      const fixture = await seedOrg('shadow')
      const targets = await seedScheduleDispatchTargets(fixture.orgId, fixture.userId)
      const token = await mintToken(fixture.userId, fixture.orgId)
      const operationId = randomUUID()
      const requestOptions = {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          operationId,
          userId: targets.subjectUserId,
          targetScheduleGroupId: targets.scheduleGroupId,
          targetShiftId: targets.shiftId,
          startDate: '2049-09-11',
          endDate: '2049-09-11',
          approvalFlowId: targets.flowId,
          reason: 'dispatch shadow',
        },
      }
      const create = await requestJson(`${baseUrl}/api/attendance/schedule-dispatch-requests`, requestOptions)
      await pool.query('UPDATE attendance_schedule_groups SET is_active = FALSE WHERE id = $1::uuid', [targets.scheduleGroupId])
      const replay = await requestJson(`${baseUrl}/api/attendance/schedule-dispatch-requests`, requestOptions)
      expect(create.status, create.raw).toBe(201)
      expect(replay.status, replay.raw).toBe(201)
      expect(replay.body).toEqual(create.body)
      const residue = await createResidue(fixture.orgId, operationId)
      expect(residue).toMatchObject({
        requests: 1,
        snapshots: 1,
        schedule_dispatch: 1,
        approval_instances: 1,
        approval_assignments: 3,
        approval_records: 0,
        attendance_events: 0,
        attendance_records: 0,
        operations: 1,
        outbox: 1,
        source_ref: 'plugin-attendance:POST /api/attendance/schedule-dispatch-requests',
      })
    }

    // Shift swap
    {
      const fixture = await seedOrg('shadow')
      const requester = await seedOrgActor(fixture.orgId, 'attendance:write')
      const pair = await seedShiftSwapPair(fixture.orgId, requester.userId)
      const operationId = randomUUID()
      const requestOptions = {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          operationId,
          requesterAssignmentId: pair.assignmentA,
          counterpartyAssignmentId: pair.assignmentB,
          approvalFlowId: pair.flowId,
          reason: 'swap shadow',
        },
      }
      const create = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests`, requestOptions)
      await pool.query('UPDATE attendance_approval_flows SET is_active = FALSE WHERE id = $1::uuid', [pair.flowId])
      await pool.query(
        'UPDATE attendance_shift_assignments SET user_id = $2 WHERE id = $1::uuid AND org_id = $3',
        [pair.assignmentA, fixture.userId, fixture.orgId],
      )
      const replay = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests`, requestOptions)
      expect(create.status, create.raw).toBe(201)
      expect(replay.status, replay.raw).toBe(201)
      expect(replay.body).toEqual(create.body)
      const residue = await createResidue(fixture.orgId, operationId)
      expect(residue).toMatchObject({
        requests: 1,
        snapshots: 1,
        shift_swap: 1,
        approval_instances: 1,
        approval_assignments: 3,
        approval_records: 0,
        attendance_events: 0,
        attendance_records: 0,
        operations: 1,
        outbox: 1,
        source_ref: 'plugin-attendance:POST /api/attendance/shift-swap-requests',
      })
      const durableIdentity = await pool.query(
        `SELECT actor_id, actor_posture, subject_scope
           FROM attendance_result_operations
          WHERE org_id = $1 AND entrypoint = 'request_create' AND operation_id = $2::uuid`,
        [fixture.orgId, operationId],
      )
      expect(durableIdentity.rows).toEqual([{
        actor_id: fixture.userId,
        actor_posture: 'attendance_admin',
        subject_scope: { kind: 'explicit_users', userIds: [requester.userId] },
      }])
      const persistedRequest = await pool.query(
        `SELECT user_id FROM attendance_requests
          WHERE org_id = $1 AND request_type = 'shift_swap'`,
        [fixture.orgId],
      )
      expect(persistedRequest.rows).toEqual([{ user_id: requester.userId }])
    }
  })

  it('P13 specialized routes: dispatch cancel and shift-swap consent/cancel are replayable boundary writes', async () => {
    // Schedule-dispatch cancel.
    {
      const fixture = await seedOrg('shadow')
      const targets = await seedScheduleDispatchTargets(fixture.orgId, fixture.userId)
      const token = await mintToken(fixture.userId, fixture.orgId)
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'x-org-id': fixture.orgId,
      }
      const create = await requestJson(`${baseUrl}/api/attendance/schedule-dispatch-requests`, {
        method: 'POST', headers, body: {
          operationId: randomUUID(),
          userId: targets.subjectUserId,
          targetScheduleGroupId: targets.scheduleGroupId,
          targetShiftId: targets.shiftId,
          startDate: '2049-09-20',
          endDate: '2049-09-20',
          approvalFlowId: targets.flowId,
        },
      })
      expect(create.status, create.raw).toBe(201)
      const requestId = create.body?.data?.request?.id
      const operationId = randomUUID()
      const options = { method: 'POST', headers, body: { operationId } }
      const first = await requestJson(`${baseUrl}/api/attendance/schedule-dispatch-requests/${requestId}/cancel`, options)
      const replay = await requestJson(`${baseUrl}/api/attendance/schedule-dispatch-requests/${requestId}/cancel`, options)
      expect(first.status, first.raw).toBe(200)
      expect(replay.status, replay.raw).toBe(200)
      expect(replay.body).toEqual(first.body)
      expect(first.body?.data?.scheduleDispatch).toMatchObject({ publishStatus: 'cancelled' })
      expect(await operationResidue(fixture.orgId, operationId, 'request_cancel')).toMatchObject({
        operations: 1,
        outbox: 1,
        source_ref: 'plugin-attendance:POST /api/attendance/schedule-dispatch-requests/:id/cancel',
      })
    }

    // Shift-swap counterparty consent.
    {
      const fixture = await seedOrg('shadow')
      const pair = await seedShiftSwapPair(fixture.orgId, fixture.userId)
      const create = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          operationId: randomUUID(),
          requesterAssignmentId: pair.assignmentA,
          counterpartyAssignmentId: pair.assignmentB,
          approvalFlowId: pair.flowId,
        },
      })
      expect(create.status, create.raw).toBe(201)
      const requestId = create.body?.data?.request?.id
      const operationId = randomUUID()
      const headers = {
        Authorization: `Bearer ${await mintToken(pair.counterpartyId, fixture.orgId)}`,
        'Content-Type': 'application/json',
        'x-org-id': fixture.orgId,
      }
      const options = { method: 'POST', headers, body: { operationId } }
      const first = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests/${requestId}/accept`, options)
      const replay = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests/${requestId}/accept`, options)
      expect(first.status, first.raw).toBe(200)
      expect(replay.status, replay.raw).toBe(200)
      expect(replay.body).toEqual(first.body)
      expect(first.body?.data?.shiftSwap).toMatchObject({ counterpartyStatus: 'accepted' })
      expect(await operationResidue(fixture.orgId, operationId, 'request_decision')).toMatchObject({
        operations: 1,
        outbox: 1,
        source_ref: 'plugin-attendance:POST /api/attendance/shift-swap-requests/:id/accept',
      })
    }

    // Shift-swap cancel.
    {
      const fixture = await seedOrg('shadow')
      const pair = await seedShiftSwapPair(fixture.orgId, fixture.userId)
      const headers = {
        Authorization: `Bearer ${fixture.token}`,
        'Content-Type': 'application/json',
        'x-org-id': fixture.orgId,
      }
      const create = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests`, {
        method: 'POST', headers, body: {
          operationId: randomUUID(),
          requesterAssignmentId: pair.assignmentA,
          counterpartyAssignmentId: pair.assignmentB,
          approvalFlowId: pair.flowId,
        },
      })
      expect(create.status, create.raw).toBe(201)
      const requestId = create.body?.data?.request?.id
      const operationId = randomUUID()
      const options = { method: 'POST', headers, body: { operationId } }
      const first = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests/${requestId}/cancel`, options)
      const replay = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests/${requestId}/cancel`, options)
      expect(first.status, first.raw).toBe(200)
      expect(replay.status, replay.raw).toBe(200)
      expect(replay.body).toEqual(first.body)
      expect(first.body?.data?.shiftSwap).toMatchObject({ requestStatus: 'cancelled' })
      expect(await operationResidue(fixture.orgId, operationId, 'request_cancel')).toMatchObject({
        operations: 1,
        outbox: 1,
        source_ref: 'plugin-attendance:POST /api/attendance/shift-swap-requests/:id/cancel',
      })
    }
  })

  it('P13 cancellation scope: approved non-leave requests fail before durable boundary residue', async () => {
    const requestTypes = ['overtime', 'time_correction', 'outdoor_punch']
    for (const requestType of requestTypes) {
      const fixture = await seedOrg('shadow')
      const requestId = randomUUID()
      await pool.query(
        `INSERT INTO attendance_requests
           (id, org_id, user_id, work_date, request_type, status, reason)
         VALUES ($1::uuid, $2, $3, '2049-09-21', $4, 'approved', 'P13 approved non-leave scope')`,
        [requestId, fixture.orgId, fixture.userId, requestType],
      )
      const before = await counts(fixture.orgId)
      const response = await requestJson(`${baseUrl}/api/attendance/requests/${requestId}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fixture.token}`, 'Content-Type': 'application/json' },
        body: { operationId: randomUUID(), comment: 'approved non-leave must remain terminal' },
      })
      expect(response.status, `${requestType}: ${response.raw}`).toBe(400)
      expect(response.body?.error?.code).toBe('INVALID_STATUS')
      expect(await counts(fixture.orgId)).toEqual(before)
      const persisted = await pool.query(
        'SELECT status, resolved_by, resolved_at FROM attendance_requests WHERE id = $1::uuid AND org_id = $2',
        [requestId, fixture.orgId],
      )
      expect(persisted.rows).toEqual([{ status: 'approved', resolved_by: null, resolved_at: null }])
    }

    const specializedCases = [
      {
        kind: 'schedule_dispatch',
        create: async (fixture: Awaited<ReturnType<typeof seedOrg>>) => {
          const targets = await seedScheduleDispatchTargets(fixture.orgId, fixture.userId)
          const response = await requestJson(`${baseUrl}/api/attendance/schedule-dispatch-requests`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${fixture.token}`,
              'Content-Type': 'application/json',
              'x-org-id': fixture.orgId,
            },
            body: {
              operationId: randomUUID(),
              userId: targets.subjectUserId,
              targetScheduleGroupId: targets.scheduleGroupId,
              targetShiftId: targets.shiftId,
              startDate: '2049-09-22',
              endDate: '2049-09-22',
              approvalFlowId: targets.flowId,
            },
          })
          return { response, path: 'schedule-dispatch-requests' }
        },
      },
      {
        kind: 'shift_swap',
        create: async (fixture: Awaited<ReturnType<typeof seedOrg>>) => {
          const pair = await seedShiftSwapPair(fixture.orgId, fixture.userId)
          const response = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${fixture.token}`,
              'Content-Type': 'application/json',
              'x-org-id': fixture.orgId,
            },
            body: {
              operationId: randomUUID(),
              requesterAssignmentId: pair.assignmentA,
              counterpartyAssignmentId: pair.assignmentB,
              approvalFlowId: pair.flowId,
            },
          })
          return { response, path: 'shift-swap-requests' }
        },
      },
    ]
    for (const specialized of specializedCases) {
      const fixture = await seedOrg('shadow')
      const { response: created, path: routePath } = await specialized.create(fixture)
      expect(created.status, created.raw).toBe(201)
      const requestId = created.body?.data?.request?.id
      await pool.query(
        `UPDATE attendance_requests
            SET status = 'approved'
          WHERE id = $1::uuid AND org_id = $2`,
        [requestId, fixture.orgId],
      )
      const before = await counts(fixture.orgId)
      const response = await requestJson(`${baseUrl}/api/attendance/${routePath}/${requestId}/cancel`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: { operationId: randomUUID() },
      })
      expect(response.status, `${specialized.kind}: ${response.raw}`).toBe(400)
      expect(response.body?.error?.code).toBe('INVALID_STATUS')
      expect(await counts(fixture.orgId)).toEqual(before)
      const persisted = await pool.query(
        'SELECT status, resolved_by, resolved_at FROM attendance_requests WHERE id = $1::uuid AND org_id = $2',
        [requestId, fixture.orgId],
      )
      expect(persisted.rows).toEqual([{ status: 'approved', resolved_by: null, resolved_at: null }])
    }
  })

  it('P13 specialized routes: spoofed org fails before operation, outbox, or source mutation', async () => {
    const owner = await seedOrg('shadow')
    const attacker = await seedOrg('shadow')
    const pair = await seedShiftSwapPair(owner.orgId, owner.userId)
    const create = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${owner.token}`,
        'Content-Type': 'application/json',
        'x-org-id': owner.orgId,
      },
      body: {
        operationId: randomUUID(),
        requesterAssignmentId: pair.assignmentA,
        counterpartyAssignmentId: pair.assignmentB,
        approvalFlowId: pair.flowId,
      },
    })
    expect(create.status, create.raw).toBe(201)
    const requestId = create.body?.data?.request?.id
    const beforeOwner = await counts(owner.orgId)
    const beforeAttacker = await counts(attacker.orgId)
    const response = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests/${requestId}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${attacker.token}`,
        'Content-Type': 'application/json',
        'x-org-id': attacker.orgId,
      },
      body: { operationId: randomUUID() },
    })
    expect(response.status, response.raw).toBe(404)
    expect(response.body?.error?.code).toBe('NOT_FOUND')
    expect(await counts(owner.orgId)).toEqual(beforeOwner)
    expect(await counts(attacker.orgId)).toEqual(beforeAttacker)
    const detail = await pool.query(
      `SELECT ar.status, swap.source_key
         FROM attendance_requests ar
         JOIN attendance_shift_swap_requests swap ON swap.request_id = ar.id
        WHERE ar.id = $1::uuid AND ar.org_id = $2`,
      [requestId, owner.orgId],
    )
    expect(detail.rows).toEqual([{ status: 'pending', source_key: expect.any(String) }])
  })

  it('P13 create families: missing operationId on W4 org fails closed with zero source/shared residue', async () => {
    // Outdoor missing-ID on shadow fails closed
    {
      const fixture = await seedOrg('shadow')
      await seedOutdoorFlow(fixture.orgId, fixture.token)
      const before = await createResidue(fixture.orgId)
      const punch = await requestJson(`${baseUrl}/api/attendance/punch`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          orgId: fixture.orgId,
          eventType: 'check_in',
          occurredAt: '2020-09-12T01:00:00.000Z',
          timezone: 'UTC',
          source: 'mobile',
          location: { lat: 0, lng: 0 },
          meta: { outdoor: true, note: 'no-id' },
        },
      })
      expect(punch.status, punch.raw).toBe(422)
      expect(punch.body?.error?.code).toBe('W4C0_OPERATION_ID_REQUIRED')
      expect(await createResidue(fixture.orgId)).toEqual(before)
    }

    // Schedule dispatch missing-ID
    {
      const fixture = await seedOrg('shadow')
      const targets = await seedScheduleDispatchTargets(fixture.orgId, fixture.userId)
      const token = await mintToken(fixture.userId, fixture.orgId)
      const before = await createResidue(fixture.orgId)
      const create = await requestJson(`${baseUrl}/api/attendance/schedule-dispatch-requests`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          userId: targets.subjectUserId,
          targetScheduleGroupId: targets.scheduleGroupId,
          targetShiftId: targets.shiftId,
          startDate: '2049-09-13',
          endDate: '2049-09-13',
          approvalFlowId: targets.flowId,
        },
      })
      expect(create.status, create.raw).toBe(422)
      expect(create.body?.error?.code).toBe('W4C0_OPERATION_ID_REQUIRED')
      expect(await createResidue(fixture.orgId)).toEqual(before)
    }

    // Shift swap missing-ID
    {
      const fixture = await seedOrg('shadow')
      const pair = await seedShiftSwapPair(fixture.orgId, fixture.userId)
      const before = await createResidue(fixture.orgId)
      const create = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          requesterAssignmentId: pair.assignmentA,
          counterpartyAssignmentId: pair.assignmentB,
          approvalFlowId: pair.flowId,
        },
      })
      expect(create.status, create.raw).toBe(422)
      expect(create.body?.error?.code).toBe('W4C0_OPERATION_ID_REQUIRED')
      expect(await createResidue(fixture.orgId)).toEqual(before)
    }
  })

  it('P13 create families: legacy null-ID preserves zero W4 operation/outbox rows', async () => {
    {
      const fixture = await seedOrg('legacy')
      await seedOutdoorFlow(fixture.orgId, fixture.token)
      const punch = await requestJson(`${baseUrl}/api/attendance/punch`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          orgId: fixture.orgId,
          eventType: 'check_out',
          occurredAt: '2020-09-14T10:00:00.000Z',
          timezone: 'UTC',
          source: 'mobile',
          location: { lat: 0, lng: 0 },
          meta: { outdoor: true, note: 'legacy outdoor' },
        },
      })
      expect(punch.status, punch.raw).toBe(202)
      expect(punch.body?.data?.pendingApproval).toBe(true)
      expect(Object.keys(punch.body ?? {})).toEqual(['ok', 'data'])
      expect(Object.keys(punch.body?.data ?? {})).toEqual(['pendingApproval', 'request'])
      expect(await createResidue(fixture.orgId)).toMatchObject({
        requests: 1,
        snapshots: 0,
        operations: 0,
        outbox: 0,
      })
    }

    {
      const fixture = await seedOrg('legacy')
      const targets = await seedScheduleDispatchTargets(fixture.orgId, fixture.userId)
      const token = await mintToken(fixture.userId, fixture.orgId)
      // A null-ID create is the caller's own dispatch: filing for another employee needs an
      // operation id even in a legacy org.
      const create = await requestJson(`${baseUrl}/api/attendance/schedule-dispatch-requests`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          userId: fixture.userId,
          targetScheduleGroupId: targets.scheduleGroupId,
          targetShiftId: targets.shiftId,
          startDate: '2049-09-15',
          endDate: '2049-09-15',
          approvalFlowId: targets.flowId,
        },
      })
      expect(create.status, create.raw).toBe(201)
      expect(Object.keys(create.body ?? {})).toEqual(['ok', 'data'])
      expect(Object.keys(create.body?.data ?? {})).toEqual(['request', 'scheduleDispatch'])
      expect(await createResidue(fixture.orgId)).toMatchObject({
        requests: 1,
        schedule_dispatch: 1,
        snapshots: 0,
        operations: 0,
        outbox: 0,
      })
    }

    {
      const fixture = await seedOrg('legacy')
      const pair = await seedShiftSwapPair(fixture.orgId, fixture.userId)
      const create = await requestJson(`${baseUrl}/api/attendance/shift-swap-requests`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.token}`,
          'Content-Type': 'application/json',
          'x-org-id': fixture.orgId,
        },
        body: {
          requesterAssignmentId: pair.assignmentA,
          counterpartyAssignmentId: pair.assignmentB,
          approvalFlowId: pair.flowId,
        },
      })
      expect(create.status, create.raw).toBe(201)
      expect(Object.keys(create.body ?? {})).toEqual(['ok', 'data'])
      expect(Object.keys(create.body?.data ?? {})).toEqual(['request', 'shiftSwap'])
      expect(await createResidue(fixture.orgId)).toMatchObject({
        requests: 1,
        shift_swap: 1,
        snapshots: 0,
        operations: 0,
        outbox: 0,
      })
    }
  })

  it('P13 create families: body routeVariant spoof cannot change host source_ref', async () => {
    const fixture = await seedOrg('shadow')
    const targets = await seedScheduleDispatchTargets(fixture.orgId, fixture.userId)
    const token = await mintToken(fixture.userId, fixture.orgId)
    const operationId = randomUUID()
    const create = await requestJson(`${baseUrl}/api/attendance/schedule-dispatch-requests`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'x-org-id': fixture.orgId,
      },
      body: {
        operationId,
        routeVariant: 'outdoor',
        userId: targets.subjectUserId,
        targetScheduleGroupId: targets.scheduleGroupId,
        targetShiftId: targets.shiftId,
        startDate: '2049-09-16',
        endDate: '2049-09-16',
        approvalFlowId: targets.flowId,
      },
    })
    // strict schema rejects unknown body keys (routeVariant is host-only).
    expect(create.status, create.raw).toBe(400)
    expect(await createResidue(fixture.orgId, operationId)).toMatchObject({
      requests: 0,
      operations: 0,
      outbox: 0,
      schedule_dispatch: 0,
    })
  })

  it('P13 source guard: specialized terminal routes stay delegated and approval updates keep OCC', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
    const source = readFileSync(path.join(repoRoot, 'plugins/plugin-attendance/index.cjs'), 'utf8')
    const registrars = ['context.api.http.addRoute(', 'addAttendanceIdUpdateRoute(']
    const nextRegistration = (from: number): number => {
      let next = -1
      for (const marker of registrars) {
        const at = source.indexOf(marker, from)
        if (at !== -1 && (next === -1 || at < next)) next = at
      }
      return next
    }
    const previousRegistration = (from: number): number => {
      let previous = -1
      for (const marker of registrars) {
        const at = source.lastIndexOf(marker, from)
        if (at > previous) previous = at
      }
      return previous
    }
    const routeContracts = [
      ['/api/attendance/schedule-dispatch-requests/:id/cancel', 'w4RequestOperationBoundary.execute({', "routeVariant: 'schedule_dispatch_cancel'"],
      ['/api/attendance/shift-swap-requests/:id/accept', "respondShiftSwapConsent(req, res, 'accepted')", null],
      ['/api/attendance/shift-swap-requests/:id/reject', "respondShiftSwapConsent(req, res, 'rejected')", null],
      ['/api/attendance/shift-swap-requests/:id/cancel', 'w4RequestOperationBoundary.execute({', "routeVariant: 'shift_swap_cancel'"],
    ] as const
    for (const [route, delegate, variant] of routeContracts) {
      const pathIndex = source.lastIndexOf(`'${route}'`)
      const start = previousRegistration(pathIndex)
      const end = nextRegistration(pathIndex + route.length)
      expect(pathIndex, `${route} must remain registered`).toBeGreaterThan(-1)
      expect(start, `${route} must remain a host route`).toBeGreaterThan(-1)
      const body = source.slice(start, end < 0 ? source.length : end)
      expect(body).toContain(delegate)
      if (variant) expect(body).toContain(variant)
      expect(body).not.toMatch(/\b(?:trx|db|client)\.query\s*\(/)
    }
    const consentStart = source.indexOf('async function respondShiftSwapConsent(')
    const consentEnd = nextRegistration(consentStart)
    const consentBody = source.slice(consentStart, consentEnd)
    expect(consentStart).toBeGreaterThan(-1)
    expect(consentBody).toContain('w4RequestOperationBoundary.execute({')
    expect(consentBody).toContain("routeVariant: decision === 'accepted' ? 'shift_swap_accept' : 'shift_swap_reject'")
    expect(consentBody).not.toMatch(/\b(?:trx|db|client)\.query\s*\(/)
    expect(source).toMatch(
      /UPDATE approval_instances[\s\S]*?WHERE id = \$3 AND version = \$4 AND status = \$5[\s\S]*?RETURNING id/,
    )
    expect(source).toMatch(
      /UPDATE approval_instances[\s\S]*?WHERE id = \$1 AND version = \$3 AND status = \$4[\s\S]*?RETURNING id/,
    )
  })

  describe.each([false, true])('AOI-5 session-org enforcement=%s', (enforce) => {
    const session = pluginRequire('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs') as {
      ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE: boolean
    }
    const sessionOrg = randomUUID()
    let admin: Awaited<ReturnType<typeof seedOrgActor>>
    let approver: Awaited<ReturnType<typeof seedOrgActor>>
    let previousEnforce: string | undefined
    let previousBypass: string | undefined
    let previousTokenTrust: string | undefined
    let dateOffset = 0

    async function reactivate() {
      const response = await requestJson(`${baseUrl}/api/admin/plugins/plugin-attendance/enable`, {
        method: 'POST', headers: { Authorization: `Bearer ${admin.token}` },
      })
      expect(response.body?.runtime?.status, response.raw).toBe('active')
    }

    beforeAll(async () => {
      previousEnforce = process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1
      previousBypass = process.env.RBAC_BYPASS
      previousTokenTrust = process.env.RBAC_TOKEN_TRUST
      admin = await seedOrgActor(sessionOrg, 'attendance:admin')
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [admin.userId])
      approver = await seedOrgActor(sessionOrg, 'attendance:approve')
      await pool.query("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:approve')", [approver.userId])
      const token = await requestJson(`${baseUrl}/api/auth/dev-token?userId=${approver.userId}&tenantId=${sessionOrg}&roles=viewer&perms=attendance:approve`)
      expect(token.body?.payload?.tenantId).toBe(sessionOrg)
      approver.token = token.body!.token
      process.env.RBAC_BYPASS = 'false'
      process.env.RBAC_TOKEN_TRUST = 'false'
      process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = String(enforce)
      expect(session.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
      session.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
      await reactivate()
    }, 60_000)

    afterAll(async () => {
      if (previousEnforce === undefined) delete process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1
      else process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = previousEnforce
      if (previousBypass === undefined) delete process.env.RBAC_BYPASS
      else process.env.RBAC_BYPASS = previousBypass
      if (previousTokenTrust === undefined) delete process.env.RBAC_TOKEN_TRUST
      else process.env.RBAC_TOKEN_TRUST = previousTokenTrust
      session.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
      if (admin) {
        try {
          await reactivate()
        } finally {
          await pool.query("DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'admin'", [admin.userId])
        }
      }
      if (approver) await pool.query("DELETE FROM user_permissions WHERE user_id = $1 AND permission_code = 'attendance:approve'", [approver.userId])
    }, 60_000)

    const routes = ['edit', 'approve', 'reject', 'cancel', 'delete'] as const
    type Action = typeof routes[number]
    describe.each(['legacy', 'shadow'] as const)('W4 row posture %s', (posture) => {
      let owner: Awaited<ReturnType<typeof seedOrg>>
      beforeAll(async () => {
        owner = await seedOrg(posture)
        await pool.query(
          "INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:write')",
          [owner.userId],
        )
      })
      afterAll(async () => {
        if (owner) await pool.query("DELETE FROM user_permissions WHERE user_id = $1 AND permission_code = 'attendance:write'", [owner.userId])
      })

      async function prepare(action: Action, options: { requestId?: string; editAlias?: boolean } = {}) {
        const requestId = options.requestId ?? await createRequest(
          owner, new Date(Date.UTC(2049, 6, ++dateOffset)).toISOString().slice(0, 10),
        )
        const operationId = randomUUID()
        const approval = await loadApprovalCursor(requestId)
        let suffix = ''
        let method = 'POST'
        let patch: Record<string, unknown> = {}
        if (action === 'approve' || action === 'reject') {
          suffix = `/${action}`
          patch = { comment: 'AOI-5 decision' }
          if (posture === 'shadow') Object.assign(patch, {
            expectedApprovalVersion: approval.version, expectedApprovalNode: approval.node,
          })
        } else if (action === 'edit') {
          method = options.editAlias ? 'POST' : 'PUT'
          if (options.editAlias) suffix = '/update'
          patch = { reason: 'AOI-5 edited' }
        } else if (action === 'delete') {
          method = 'DELETE'
        } else {
          suffix = '/cancel'
        }
        if (posture === 'shadow') {
          patch.operationId = operationId
          if (action !== 'approve' && action !== 'reject') {
            const snapshot = await pool.query<{ version: number; payload_fingerprint: string }>(
              'SELECT version, payload_fingerprint FROM attendance_request_calculation_snapshots WHERE request_id = $1 ORDER BY version DESC LIMIT 1',
              [requestId],
            )
            expect(snapshot.rows).toHaveLength(1)
            patch.expectedSnapshotVersion = Number(snapshot.rows[0].version)
            patch.expectedSnapshotFingerprint = snapshot.rows[0].payload_fingerprint
          }
        }
        const send = (token: string, selector?: string) => requestJson(`${baseUrl}/api/attendance/requests/${requestId}${suffix}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(selector ? { 'x-org-id': selector } : {}) },
          body: patch,
        })
        async function state() {
          const projection = await pool.query(
            `SELECT to_jsonb(r) AS request, to_jsonb(a) AS approval,
                    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM approval_assignments s WHERE s.instance_id = a.id) AS assignments,
                    (SELECT count(*)::int FROM approval_records p WHERE p.instance_id = a.id) AS approval_records
               FROM attendance_requests r JOIN approval_instances a ON a.id = r.approval_instance_id WHERE r.id = $1`,
            [requestId],
          )
          return { ...projection.rows[0], ...await counts(owner.orgId) }
        }
        return { send, state, approval }
      }

      async function expectEffect(action: Action, request: Awaited<ReturnType<typeof prepare>>, token: string,
        status: number, error?: string, selector?: string) {
        const before = await request.state()
        expect(before.request.status).toBe('pending')
        const result = await request.send(token, selector)
        expect(result.status, result.raw).toBe(status)
        const after = await request.state()
        if (error) {
          expect(result.body?.error?.code).toBe(error)
          if (status === 404) expect(result.body).toEqual({
            ok: false, error: { code: 'NOT_FOUND', message: 'Request not found' },
          })
          expect(after).toEqual(before)
        } else {
          expect(result.body?.ok).toBe(true)
          const wanted = { edit: 'pending', approve: 'approved', reject: 'rejected', cancel: 'cancelled', delete: 'cancelled' }
          expect(after.request.status).toBe(wanted[action])
          if (action === 'edit') expect(after.request.reason).toBe('AOI-5 edited')
        }
      }

      it.each(routes)('%s succeeds for an authorized caller in the row org', async (action) => {
        const request = await prepare(action)
        // #7134: the request's own employee cannot decide it, so another admin of the row org does.
        const decision = action === 'approve' || action === 'reject'
        const caller = decision ? await seedOrgActor(owner.orgId, 'attendance:admin') : owner
        if (decision) {
          // A legacy-posture decision reads the admin grant from user_permissions (seedOrg grants the
          // employee the same row); the users.permissions column alone satisfies only the shadow path.
          await pool.query("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:admin')", [caller.userId])
          seededAdminPermissionUserIds.push(caller.userId)
          await assignApprovalUser(request.approval, caller.userId)
        }
        await expectEffect(action, request, caller.token, 200)
      })

      it.each(routes)('%s on another org row by a non-member platform admin', async (action) => {
        const request = await prepare(action)
        // The canonical edit identity uses attendance_admin and requires active row-org membership.
        if (enforce) await expectEffect(action, request, admin.token, 404, 'NOT_FOUND')
        else if (posture === 'shadow' && action === 'edit') {
          await expectEffect(action, request, admin.token, 403, 'ATTENDANCE_WRITE_NOT_AUTHORIZED')
        } else await expectEffect(action, request, admin.token, 200)
      })

      it.each(['cancel', 'delete', 'edit'] as const)('%s by the applicant from another active member org', async (action) => {
        const request = await prepare(action)
        await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [owner.userId, sessionOrg])
        try {
          const token = await mintToken(owner.userId, sessionOrg)
          // A matching selector also admits the historical edit of a multi-org applicant (Lock-11).
          await expectEffect(action, request, token, enforce ? 404 : 200, enforce ? 'NOT_FOUND' : undefined, sessionOrg)
        } finally {
          await pool.query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [owner.userId, sessionOrg])
        }
      })

      it('edit of an in-org row rechecks the original subject after their membership ended', async () => {
        const request = await prepare('edit')
        await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [admin.userId, owner.orgId])
        await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [owner.userId, sessionOrg])
        await pool.query('UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1 AND org_id = $2', [owner.userId, owner.orgId])
        try {
          const token = await mintToken(admin.userId, owner.orgId)
          if (enforce) await expectEffect('edit', request, token, 422, 'APPROVAL_ORG_SELECTOR_NOT_PERMITTED')
          else if (posture === 'shadow') await expectEffect('edit', request, token, 403, 'ATTENDANCE_WRITE_NOT_AUTHORIZED')
          else await expectEffect('edit', request, token, 200)
        } finally {
          await pool.query('UPDATE user_orgs SET is_active = TRUE WHERE user_id = $1 AND org_id = $2', [owner.userId, owner.orgId])
          await pool.query('DELETE FROM user_orgs WHERE (user_id = $1 AND org_id = $2) OR (user_id = $3 AND org_id = $4)',
            [owner.userId, sessionOrg, admin.userId, owner.orgId])
        }
      })

      it('refuses a foreign-row decision by a non-member with attendance:approve and a current assignment', async () => {
        const request = await prepare('reject')
        await assignApprovalUser(request.approval, approver.userId)
        // The current identity lookup checks non-platform actors' row-org membership even on legacy.
        await expectEffect('reject', request, approver.token, enforce ? 404 : 403, enforce ? 'NOT_FOUND' : 'FORBIDDEN')
      })

      if (enforce) {
        it.each(routes)('%s refuses a missing session claim and a conflicting selector without writing', async (action) => {
          const request = await prepare(action)
          if (action === 'approve' || action === 'reject') await assignApprovalUser(request.approval, owner.userId)
          const before = await request.state()

          const claimless = await request.send(await mintToken(owner.userId))
          expect(claimless.status, claimless.raw).toBe(403)
          expect(claimless.body?.error?.code).toBe('SESSION_ORG_REQUIRED')
          expect(await request.state()).toEqual(before)

          const conflict = await request.send(owner.token, sessionOrg)
          expect(conflict.status, conflict.raw).toBe(404)
          expect(conflict.body).toEqual({
            ok: false, error: { code: 'NOT_FOUND', message: 'Organization not found' },
          })
          expect(await request.state()).toEqual(before)
        })

        it('POST edit alias refuses a foreign row and edits a same-org row', async () => {
          const request = await prepare('edit', { editAlias: true })
          await expectEffect('edit', request, admin.token, 404, 'NOT_FOUND')
          await expectEffect('edit', request, owner.token, 200)
        })

        it('refuses an in-org edit of a stale subject by an actor with only attendance:write', async () => {
          const request = await prepare('edit')
          const writer = await seedOrgActor(owner.orgId, 'attendance:write')
          await pool.query(
            "INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:write')",
            [writer.userId],
          )
          try {
            await pool.query(
              'UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1 AND org_id = $2',
              [owner.userId, owner.orgId],
            )
            const code = posture === 'shadow' ? 'ATTENDANCE_WRITE_NOT_AUTHORIZED' : 'FORBIDDEN'
            await expectEffect('edit', request, writer.token, 403, code)
          } finally {
            await pool.query(
              'UPDATE user_orgs SET is_active = TRUE WHERE user_id = $1 AND org_id = $2',
              [owner.userId, owner.orgId],
            )
            await pool.query(
              "DELETE FROM user_permissions WHERE user_id = $1 AND permission_code = 'attendance:write'",
              [writer.userId],
            )
          }
        })

        if (posture === 'shadow') {
          it('reports the W4 authorization error when the edit actor loses their own membership', async () => {
            const request = await prepare('edit')
            const priorTrust = process.env.RBAC_TOKEN_TRUST
            // Let the signed dev token retain its claim so the real W4 SQL sees the revoked
            // membership. The fixture actor has attendance:admin, so a wrong reason maps to 422.
            process.env.RBAC_TOKEN_TRUST = 'true'
            try {
              await pool.query(
                'UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1 AND org_id = $2',
                [owner.userId, owner.orgId],
              )
              await expectEffect('edit', request, owner.token, 403, 'ATTENDANCE_WRITE_NOT_AUTHORIZED')
            } finally {
              if (priorTrust === undefined) delete process.env.RBAC_TOKEN_TRUST
              else process.env.RBAC_TOKEN_TRUST = priorTrust
              await pool.query(
                'UPDATE user_orgs SET is_active = TRUE WHERE user_id = $1 AND org_id = $2',
                [owner.userId, owner.orgId],
              )
            }
          })
        }

        if (posture === 'legacy') {
          it('refuses a pending trip from the other session org and cancels it in the row org', async () => {
            const authorization = { Authorization: `Bearer ${owner.token}` }
            const flow = await requestJson(`${baseUrl}/api/attendance/approval-flows`, {
              method: 'POST',
              headers: authorization,
              body: {
                orgId: owner.orgId,
                name: 'AOI-5 synthetic trip flow',
                requestType: 'business_trip',
                steps: [{ approverUserIds: [owner.userId] }],
              },
            })
            expect(flow.status, flow.raw).toBe(201)
            const trip = await requestJson(`${baseUrl}/api/attendance/business-trip-requests`, {
              method: 'POST',
              headers: authorization,
              body: {
                approvalFlowId: flow.body?.data?.id,
                destinationTimezone: 'UTC',
                startAt: '2049-10-01T09:00:00.000Z',
                endAt: '2049-10-02T18:00:00.000Z',
              },
            })
            expect(trip.status, trip.raw).toBe(201)
            const requestId = trip.body?.data?.request?.id
            expect(typeof requestId).toBe('string')
            const request = await prepare('cancel', { requestId })
            await pool.query(
              'INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)',
              [owner.userId, sessionOrg],
            )
            try {
              await expectEffect('cancel', request, await mintToken(owner.userId, sessionOrg), 404, 'NOT_FOUND')
              await expectEffect('cancel', request, owner.token, 200)
            } finally {
              await pool.query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [owner.userId, sessionOrg])
            }
          })
        }
      }
    })
  })
})
