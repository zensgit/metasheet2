/**
 * Wave 2 WP3 slice 1 — 催办 (remind action) integration tests.
 *
 * Validates:
 *  - Happy path: requester with narrow perms → 200, approval_records row created.
 *  - Rate limit: a second remind by the same user within an hour → 429.
 *  - Access check: a principal who cannot read the instance → the same 404 as the
 *    detail / history routes (APPROVAL_NOT_FOUND).
 *  - Authorization: a participant who is neither the requester nor holds `approvals:act` → 403.
 *  - Missing target: unknown instance id → 404.
 *  - PLM source: remind records locally with bridged=false, no upstream hit.
 *  - In-app notification: each active USER seat (not the actor) gets one `notification.sent`
 *    row carrying 「催办」, the title, the request number and the detail path; role seats are
 *    counted, not notified; a throttled second remind writes no further rows.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import net from 'net'
import { randomUUID } from 'node:crypto'
import { MetaSheetServer } from '../../src/index'
import { IPLMAdapter } from '../../src/di/identifiers'
import { poolManager } from '../../src/integration/db/connection-pool'
import { ensureApprovalSchemaReady } from '../helpers/approval-schema-bootstrap'
import { ownershipBasis } from '../org-isolation/ownership'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

async function canListenOnEphemeralPort(): Promise<boolean> {
  return await new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(0, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function devToken(
  baseUrl: string,
  userId: string,
  options: { roles?: string; perms?: string } = {},
): Promise<string> {
  const params = new URLSearchParams({
    userId,
    roles: options.roles ?? 'admin',
    perms: options.perms ?? '*:*',
  })
  const response = await fetch(`${baseUrl}/api/auth/dev-token?${params.toString()}`)
  expect(response.status).toBe(200)
  const payload = await response.json() as { token: string }
  return payload.token
}

// P7-R1 gate P2-1 closure — Anti-skip-green sentinel (mirrors approval-realdb-handler /
// approval-field-edit-enforcement.db.test.ts): the approval-realdb-p7r1-sweep job (in
// .github/workflows/approval-realdb-p7r1-coverage-repair.yml) sets
// EXPECT_DB=1, so a broken/missing DATABASE_URL there REDS the run instead of the whole file
// silently reporting skipped-green. Ordinary no-DB collection (EXPECT_DB unset) skips this test
// cleanly — it never runs in the required no-DB `test (20.x)` job.
const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (a DB-expected run must never skip-green)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

describeIfDatabase('Approval Wave 2 WP3 slice 1 — remind', () => {
  let server: MetaSheetServer | undefined
  let baseUrl = ''
  const suiteSuffix = randomUUID().slice(0, 8)
  const requesterId = `wp3-remind-requester-${suiteSuffix}`
  const strangerId = `wp3-remind-stranger-${suiteSuffix}`
  const reviewerId = `wp3-remind-reviewer-${suiteSuffix}`
  const assigneeId = `wp3-remind-assignee-${suiteSuffix}`
  const roleSeatId = `wp3-remind-role-${suiteSuffix}`
  const requestNo = `WP3-REMIND-${suiteSuffix}`
  const platformInstanceId = `apv_wp3_remind_${suiteSuffix}`
  const plmExternalId = `wp3_remind_plm_${suiteSuffix}`
  const plmInstanceId = `plm:${plmExternalId}`
  const completedInstanceId = `apv_wp3_remind_done_${suiteSuffix}`
  const createdIds = [platformInstanceId, plmInstanceId, completedInstanceId]

  beforeAll(async () => {
    const canListen = await canListenOnEphemeralPort()
    expect(canListen).toBe(true)

    await ensureApprovalSchemaReady()

    const pool = poolManager.get()

    await pool.query(
      `INSERT INTO approval_instances
         (id, status, version, source_system, workflow_key, business_key, title, request_no,
          requester_snapshot, subject_snapshot, policy_snapshot, metadata,
          current_step, total_steps, sync_status, created_at, updated_at)
       VALUES ($1, 'pending', 0, 'platform', $2, $3, $4, $5,
               $6::jsonb,
               '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
               0, 0, 'ok', now(), now())`,
      [
        platformInstanceId,
        `wp3-remind-${suiteSuffix}`,
        `wp3:remind:${suiteSuffix}`,
        `WP3 remind approval ${suiteSuffix}`,
        requestNo,
        JSON.stringify({ id: requesterId, name: '催办发起人' }),
      ],
    )

    // One active USER seat (notified), one active ROLE seat (counted, not notified), and one
    // INACTIVE user seat (neither).
    await pool.query(
      `INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, source_step, is_active)
       VALUES ($1, 'user', $2, 1, TRUE),
              ($1, 'role', $3, 1, TRUE),
              ($1, 'user', $4, 1, FALSE)`,
      [platformInstanceId, assigneeId, roleSeatId, reviewerId],
    )

    await pool.query(
      `INSERT INTO approval_instances
         (id, status, version, source_system, external_approval_id, workflow_key, business_key, title,
          requester_snapshot, subject_snapshot, policy_snapshot, metadata,
          current_step, total_steps, sync_status, created_at, updated_at)
       VALUES ($1, 'pending', 0, 'plm', $2, $3, $4, $5,
               $6::jsonb,
               '{"productNumber":"P-WP3","productName":"产品"}'::jsonb,
               '{"rejectCommentRequired":true,"sourceOfTruth":"plm"}'::jsonb,
               '{"source_type":"eco","source_stage":"review","source_version":0}'::jsonb,
               0, 0, 'ok', now(), now())`,
      [
        plmInstanceId,
        plmExternalId,
        `wp3-remind-plm-${suiteSuffix}`,
        `wp3:remind:plm:${suiteSuffix}`,
        `WP3 PLM remind approval ${suiteSuffix}`,
        JSON.stringify({ id: requesterId, name: '催办 PLM 发起人' }),
      ],
    )

    await pool.query(
      `INSERT INTO approval_instances
         (id, status, version, source_system, workflow_key, business_key, title,
          requester_snapshot, subject_snapshot, policy_snapshot, metadata,
          current_step, total_steps, sync_status, created_at, updated_at)
       VALUES ($1, 'approved', 1, 'platform', $2, $3, $4,
               $5::jsonb,
               '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
               0, 0, 'ok', now(), now())`,
      [
        completedInstanceId,
        `wp3-remind-done-${suiteSuffix}`,
        `wp3:remind:done:${suiteSuffix}`,
        `WP3 remind completed ${suiteSuffix}`,
        JSON.stringify({ id: requesterId, name: '催办发起人' }),
      ],
    )

    server = new MetaSheetServer({
      port: 0,
      host: '127.0.0.1',
      pluginDirs: [],
    })
    await server.start()
    const address = server.getAddress()
    expect(address?.port).toBeTruthy()
    baseUrl = `http://127.0.0.1:${address.port}`

    // The PLM adapter is mock-mode in integration; remind must not hit it
    // (bridged=false), so even without connect() the suite stays hermetic.
    const injector = (server as unknown as { injector?: { get: (id: unknown) => unknown } }).injector
    if (injector) {
      const plmAdapter = injector.get(IPLMAdapter) as { connect?: () => Promise<void> }
      if (typeof plmAdapter.connect === 'function') {
        await plmAdapter.connect()
      }
    }
  })

  afterAll(async () => {
    const pool = poolManager.get()
    try {
      await pool.query('DELETE FROM approval_records WHERE instance_id = ANY($1::text[])', [createdIds])
      await pool.query('DELETE FROM approval_assignments WHERE instance_id = ANY($1::text[])', [createdIds])
      await pool.query('DELETE FROM approval_instances WHERE id = ANY($1::text[])', [createdIds])
    } catch {
      // cleanup failures shouldn't mask the test result
    }
    try {
      await pool.query(
        `DELETE FROM meta_record_subscription_notifications
         WHERE user_id = ANY($1::text[])`,
        [[requesterId, strangerId, reviewerId, assigneeId]],
      )
    } catch {
      // cleanup failures shouldn't mask the test result
    }

    if (server) {
      await server.stop()
    }
  })

  it('records a remind event when the requester nudges their pending approval', async () => {
    const token = await devToken(baseUrl, requesterId, { roles: 'user', perms: 'approvals:read' })
    const response = await fetch(`${baseUrl}/api/approvals/${platformInstanceId}/remind`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(response.status).toBe(200)
    const payload = await response.json() as {
      ok: boolean
      data: {
        action: string
        bridged: boolean
        sourceSystem: string
        notifiedUserCount: number
        skippedRoleSeatCount: number
      }
    }
    expect(payload.ok).toBe(true)
    expect(payload.data.action).toBe('remind')
    expect(payload.data.bridged).toBe(false)
    expect(payload.data.sourceSystem).toBe('platform')
    expect(payload.data.notifiedUserCount).toBe(1)
    expect(payload.data.skippedRoleSeatCount).toBe(1)

    const pool = poolManager.get()
    const result = await pool.query<{
      action: string
      actor_id: string | null
      metadata: Record<string, unknown>
    }>(
      `SELECT action, actor_id, metadata FROM approval_records
       WHERE instance_id = $1 AND action = 'remind' AND actor_id = $2`,
      [platformInstanceId, requesterId],
    )
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0].metadata.remindedBy).toBe(requesterId)
    expect(typeof result.rows[0].metadata.remindedAt).toBe('string')
    expect(result.rows[0].metadata.bridged).toBe(false)

    // In-app notification: exactly one row, for the active user seat only.
    const notifications = await pool.query<{
      user_id: string
      sheet_id: string
      record_id: string
      event_type: string
      actor_id: string | null
      message: string | null
      read_at: Date | null
    }>(
      `SELECT user_id, sheet_id, record_id, event_type, actor_id, message, read_at
       FROM meta_record_subscription_notifications
       WHERE user_id = ANY($1::text[])`,
      [[requesterId, reviewerId, assigneeId, roleSeatId]],
    )
    expect(notifications.rows).toHaveLength(1)
    const row = notifications.rows[0]
    expect(row.user_id).toBe(assigneeId)
    expect(row.sheet_id).toBe('')
    expect(row.record_id).toBe('')
    expect(row.event_type).toBe('notification.sent')
    expect(row.actor_id).toBe(requesterId)
    expect(row.read_at).toBeNull()
    expect(row.message).toContain('催办')
    expect(row.message).toContain(`WP3 remind approval ${suiteSuffix}`)
    expect(row.message).toContain(requestNo)
    expect(row.message?.split('\n').pop()).toBe(`/approvals/${encodeURIComponent(platformInstanceId)}`)
    // MO-S2b reference manifest: this real reminder row resolves to its approval instance through the registered
    // variant, not through the table's sheet chain (its sheet and record are empty).
    expect(ownershipBasis('meta_record_subscription_notifications', row)).toEqual({
      table: 'meta_record_subscription_notifications', kind: 'variant', name: 'approval-remind',
      target: 'approval_instances', id: platformInstanceId,
    })
  })

  it('throttles a second remind by the same user within an hour', async () => {
    const token = await devToken(baseUrl, requesterId, { roles: 'user', perms: 'approvals:read' })
    const response = await fetch(`${baseUrl}/api/approvals/${platformInstanceId}/remind`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(response.status).toBe(429)
    const payload = await response.json() as {
      ok: boolean
      error: { code: string; lastRemindedAt?: string; retryAfterSeconds?: number }
    }
    expect(payload.ok).toBe(false)
    expect(payload.error.code).toBe('APPROVAL_REMIND_THROTTLED')
    expect(typeof payload.error.lastRemindedAt).toBe('string')
    expect(payload.error.retryAfterSeconds).toBe(3600)

    // Sanity: a second record must not have been inserted.
    const pool = poolManager.get()
    const countResult = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM approval_records
       WHERE instance_id = $1 AND action = 'remind' AND actor_id = $2`,
      [platformInstanceId, requesterId],
    )
    expect(parseInt(countResult.rows[0].count, 10)).toBe(1)

    // ...and no second notification.
    const notifCount = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM meta_record_subscription_notifications WHERE user_id = $1`,
      [assigneeId],
    )
    expect(parseInt(notifCount.rows[0].count, 10)).toBe(1)
  })

  it('answers a principal who cannot read the instance with the same 404 as the detail route', async () => {
    const token = await devToken(baseUrl, strangerId, { roles: 'user', perms: 'approvals:read,approvals:act' })
    const response = await fetch(`${baseUrl}/api/approvals/${platformInstanceId}/remind`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(response.status).toBe(404)
    const payload = await response.json() as { error: { code: string } }
    expect(payload.error.code).toBe('APPROVAL_NOT_FOUND')

    const detail = await fetch(`${baseUrl}/api/approvals/${platformInstanceId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(detail.status).toBe(404)

    const pool = poolManager.get()
    const records = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM approval_records
       WHERE instance_id = $1 AND action = 'remind' AND actor_id = $2`,
      [platformInstanceId, strangerId],
    )
    expect(parseInt(records.rows[0].count, 10)).toBe(0)
  })

  it('rejects a participant who is neither the requester nor holds approvals:act with 403', async () => {
    const token = await devToken(baseUrl, assigneeId, { roles: 'user', perms: 'approvals:read' })
    const response = await fetch(`${baseUrl}/api/approvals/${platformInstanceId}/remind`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(response.status).toBe(403)
    const payload = await response.json() as { error: { code: string } }
    expect(payload.error.code).toBe('APPROVAL_REMIND_FORBIDDEN')
  })

  it('allows a non-requester reviewer who has approvals:act', async () => {
    const token = await devToken(baseUrl, reviewerId, { roles: 'user', perms: 'approvals:read,approvals:act' })
    // Reviewer targets a fresh row to avoid hitting the 1-hour throttle on the
    // platform instance that the happy-path test already reminded.
    const response = await fetch(`${baseUrl}/api/approvals/${plmInstanceId}/remind`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(response.status).toBe(200)
    const payload = await response.json() as { ok: boolean; data: { bridged: boolean; sourceSystem: string } }
    expect(payload.ok).toBe(true)
    expect(payload.data.bridged).toBe(false)
    expect(payload.data.sourceSystem).toBe('plm')
  })

  it('returns 404 for an unknown approval id', async () => {
    const token = await devToken(baseUrl, requesterId, { roles: 'user', perms: 'approvals:read' })
    const response = await fetch(`${baseUrl}/api/approvals/apv_does_not_exist_${suiteSuffix}/remind`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(response.status).toBe(404)
    const payload = await response.json() as { error: { code: string } }
    expect(payload.error.code).toBe('APPROVAL_NOT_FOUND')
  })

  it('rejects remind on a non-pending instance', async () => {
    const token = await devToken(baseUrl, requesterId, { roles: 'user', perms: 'approvals:read' })
    const response = await fetch(`${baseUrl}/api/approvals/${completedInstanceId}/remind`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(response.status).toBe(400)
    const payload = await response.json() as { error: { code: string } }
    expect(payload.error.code).toBe('APPROVAL_REMIND_STATUS_INVALID')
  })
})
