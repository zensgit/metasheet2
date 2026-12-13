/**
 * AOI-0 / AOI-5 shadow v2 against real PostgreSQL (ADR census-and-adr v3.1 §3.5).
 *
 * One real MetaSheetServer boots with the attendance plugin in shadow mode. The cases prove what a
 * fake database cannot:
 *   - the decision route's in-transaction observation reaches the recorder through the slot carrier:
 *     a decision whose request row belongs to another org than the session org is counted once when
 *     it commits and once when it rolls back;
 *   - a decision the core executor runs twice (a forced serialization failure) is counted once;
 *   - one approver deciding rows of two other orgs on one day gets two samples, one per membership
 *     word, in either order (the in-memory relation key and the table's uniqueness agree);
 *   - the core's no-session cancel-round entry reaches the same observation point without a slot: it
 *     is counted by operation kind and route variant, and writes no sample;
 *   - increments and the run-marker heartbeat commit in one transaction;
 *   - a batch whose COMMIT succeeded but whose acknowledgement was lost is not applied twice, and its
 *     replay does not move drained_through past what the batch covered (round 2, H2a);
 *   - a recorder whose first beat is skipped keeps its activation as started_at; the gap to its first
 *     durable beat is the start loss, and the skip is recorded in beats_missed (round 2, H2b, H2c);
 *   - the heartbeat upsert itself: started_at and first_flush_at are written once, and drained_through,
 *     beats_missed and last_applied_seq never move back (round 2, H2);
 *   - a sample the samples table's unique index absorbs is counted as duplicate, not written (F5
 *     ruling b): ON CONFLICT DO NOTHING ... RETURNING gives no row;
 *   - a locked shadow table holds a shadow connection for the lock timeout, not the statement timeout;
 *   - process death (criterion 3): a process killed after flushing leaves its counts and is found
 *     ended; one killed before its first interval is found by its first beat; with a visible
 *     successor the loss is the real gap.
 * Time assertions compare database clock values with database clock values only (the test machine
 * and the database may disagree by seconds).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import * as path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import type { MetaSheetServer } from '../../src/index'
import { getAttendanceCancellationExecutionPort } from '../../src/core/attendance-cancellation-execution-port'
import type { AttendanceRequestOperationExternalTransactionInputV1 } from '../../src/attendance/w4c3b-request-operation-boundary'
import {
  acquireAttendanceCalculationRolloutLock,
  parseCanonicalAttendanceRolloutOrgKeyV1,
  type AttendanceW4TransactionClientV1,
} from '../../src/attendance/w4c0-identity'
import { acquireBusinessTripRequestPrefixV1 } from '../../src/attendance/attendance-business-trip-locks'

const dbUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
const describeDb = dbUrl ? describe : describe.skip
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.join(HERE, '../../../../')
const ATTENDANCE_PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'plugin-attendance')
const CHILD_SCRIPT = path.join(HERE, '..', 'fixtures', 'attendance', 'session-org-shadow-child.cjs')
const SWITCHES = ['ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'ATTENDANCE_JOB_ORG_FANOUT_V1'] as const
const COUNTERS = 'attendance_session_org_shadow_counters'
const SAMPLES = 'attendance_session_org_shadow_samples'
const RUNS = 'attendance_session_org_shadow_runs'
const APPROVE = 'POST /api/attendance/requests/:id/approve'
const EDIT = 'PUT /api/attendance/requests/:id'
const CANCEL = 'POST /api/attendance/requests/:id/cancel'
const DELETE = 'DELETE /api/attendance/requests/:id'
const NO_SLOT_CANCEL = 'point=row;operation_kind=request_cancel;route_variant=none'

// Same absolute path as the plugin's own require, so this is the module instance the routes use.
const requireCjs = createRequire(import.meta.url)
const shadow = requireCjs(path.join(ATTENDANCE_PLUGIN_DIR, 'lib', 'attendance-session-org-shadow.cjs')) as any

type HttpResponse = { status: number; body?: any; raw: string }
function requestJson(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const headers = options.body === undefined ? options.headers : {
      ...options.headers, 'Content-Length': String(Buffer.byteLength(options.body)),
    }
    const req = http.request(
      { method: options.method || 'GET', hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, headers },
      (res) => {
        let data = ''
        res.on('data', (chunk) => { data += chunk })
        res.on('end', () => {
          let body: unknown
          try { body = data ? JSON.parse(data) : undefined } catch { body = undefined }
          resolve({ status: res.statusCode || 0, body, raw: data })
        })
      },
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

describeDb('Attendance session org shadow v2 — request slots, no-session entry, atomic beat and process death (real PostgreSQL)', () => {
  let server: MetaSheetServer | undefined
  let pool: Pool | undefined
  let baseUrl = ''
  const prior: Record<string, string | undefined> = {}
  const children: ChildProcess[] = []

  const orgA = randomUUID() // the approvers' session org
  const orgB = randomUUID() // the requests' org
  const orgC = randomUUID() // a third org: the relation approvers are members of it, not of orgB
  const requester = randomUUID()
  const requesterC = randomUUID()
  const approverCommit = randomUUID()
  const approverRollback = randomUUID()
  const approverRetry = randomUUID()
  const approverRelationBC = randomUUID()
  const approverRelationCB = randomUUID()
  const posturePlatformAdmin = randomUUID()
  const postureAttendanceAdmin = randomUUID()
  const approvers = [approverCommit, approverRollback, approverRetry, approverRelationBC, approverRelationCB, posturePlatformAdmin]
  const editSubjects = { commit: randomUUID(), rollback: randomUUID(), retry: randomUUID() }
  const allUsers = [requester, requesterC, ...approvers, postureAttendanceAdmin, ...Object.values(editSubjects)]
  const ruleIds = [randomUUID(), randomUUID(), randomUUID()]
  const seededDefaultRuleIds: string[] = []
  const childFamilies: string[] = []
  const localRunIds: string[] = []
  const atomicFamily = `aoi0-atomic-${randomUUID()}`
  const tag = randomUUID().slice(0, 8)
  const retryObjects = { sequence: `aoi0_retry_seq_${tag}`, fn: `aoi0_retry_fn_${tag}`, trigger: `aoi0_retry_trg_${tag}` }

  const mintToken = async (userId: string, tenantId: string, role = 'admin'): Promise<string> => {
    const perms = encodeURIComponent('attendance:read,attendance:write,attendance:admin,attendance:approve')
    const res = await requestJson(`${baseUrl}/api/auth/dev-token?userId=${encodeURIComponent(userId)}&roles=${encodeURIComponent(role)}&perms=${perms}&tenantId=${encodeURIComponent(tenantId)}`)
    return (res.body as { token?: string } | undefined)?.token ?? ''
  }
  const call = async (method: string, route: string, userId: string, tenantId: string, body?: unknown, role = 'admin') => requestJson(`${baseUrl}${route}`, {
    method,
    headers: { Authorization: `Bearer ${await mintToken(userId, tenantId, role)}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

  // One work date per request, counting back from yesterday: the create route refuses a second
  // pending or approved request of the same type for the same user and date.
  let requestDaysBack = 0
  const createRequest = async (userId: string = requester, orgId: string = orgB): Promise<string> => {
    requestDaysBack += 1
    const workDate = new Date(Date.now() - requestDaysBack * 86_400_000).toISOString().slice(0, 10)
    const res = await call('POST', '/api/attendance/requests', userId, orgId, {
      orgId,
      workDate,
      requestType: 'missed_check_in',
      requestedInAt: `${workDate}T09:00:00.000Z`,
    })
    expect(res.status, res.raw.slice(0, 300)).toBe(201)
    const id = res.body?.data?.request?.id as string
    expect(typeof id).toBe('string')
    return id
  }

  const recorder = () => {
    const active = shadow.getActiveSessionOrgShadowRecordersForTestingV1()
    expect(active).toHaveLength(1)
    return active[0]
  }
  const settle = async () => {
    const active = recorder()
    await active.whenIdleForTesting()
    expect(await active.flush()).toEqual({ ok: true })
  }
  const totals = async (family: string): Promise<Map<string, number>> => {
    const result = await pool!.query(
      `SELECT outcome, SUM(count)::int AS n FROM ${COUNTERS} WHERE route_family = $1 GROUP BY outcome`,
      [family],
    )
    return new Map(result.rows.map((row: { outcome: string; n: number }) => [row.outcome, Number(row.n)]))
  }
  const delta = (before: Map<string, number>, after: Map<string, number>) => {
    const out: Record<string, number> = {}
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const change = (after.get(key) ?? 0) - (before.get(key) ?? 0)
      if (change !== 0) out[key] = change
    }
    return out
  }
  const samplesFor = async (family: string, userId: string) =>
    (await pool!.query(`SELECT * FROM ${SAMPLES} WHERE route_family = $1 AND user_id = $2`, [family, userId])).rows
  const sampleFor = async (family: string, userId: string) => {
    const rows = await samplesFor(family, userId)
    expect(rows).toHaveLength(1)
    return rows[0]
  }
  const dbNowMs = async () => Number((await pool!.query('SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms')).rows[0].ms)
  const utcDayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  const runRows = async (runIds: string[]) => {
    const result = await pool!.query(
      `SELECT run_id, (extract(epoch FROM started_at) * 1000)::bigint AS started_ms,
              (extract(epoch FROM first_flush_at) * 1000)::bigint AS first_ms,
              (extract(epoch FROM last_flush_at) * 1000)::bigint AS last_ms,
              (extract(epoch FROM drained_through) * 1000)::bigint AS drained_ms,
              flush_interval_ms, flush_count, beats_missed, samples_in_flight, samples_in_flight_keys
         FROM ${RUNS} WHERE run_id = ANY($1::uuid[])`,
      [runIds],
    )
    return runIds.map((runId) => {
      const row = result.rows.find((candidate: { run_id: string }) => candidate.run_id === runId)
      expect(row, runId).toBeTruthy()
      return {
        runId,
        startedAtMs: Number(row.started_ms),
        firstFlushAtMs: Number(row.first_ms),
        lastFlushAtMs: Number(row.last_ms),
        drainedThroughMs: Number(row.drained_ms),
        flushIntervalMs: Number(row.flush_interval_ms),
        flushCount: Number(row.flush_count),
        beatsMissed: Number(row.beats_missed),
        samplesInFlight: Number(row.samples_in_flight),
        samplesInFlightKeys: row.samples_in_flight_keys as unknown[],
      }
    })
  }

  const spawnChild = (family: string, intervalMs: number, observations: number) => new Promise<{ child: ChildProcess; runId: string; beatsMissed: number }>((resolve, reject) => {
    // The URL reaches the child through the inherited environment (DATABASE_URL is set in
    // beforeAll), never on its command line, where a process listing would show it.
    const child = spawn(process.execPath, [CHILD_SCRIPT, family, String(intervalMs), String(observations)], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    if (child.spawnargs.some((arg) => arg.includes(dbUrl!))) {
      child.kill('SIGKILL')
      reject(new Error('the database URL is on the child command line'))
      return
    }
    let out = ''
    let err = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`child not ready: ${err.slice(0, 300)}`)) }, 30_000)
    child.stdout!.on('data', (chunk) => {
      out += String(chunk)
      const line = out.split('\n').find((candidate) => candidate.includes('"ready"'))
      if (!line) return
      clearTimeout(timer)
      const parsed = JSON.parse(line)
      if (parsed.firstBeat !== true || parsed.flushed !== true) reject(new Error(`child flush failed: ${err.slice(0, 300)}`))
      else resolve({ child, runId: parsed.runId, beatsMissed: Number(parsed.beatsMissed) })
    })
    child.stderr!.on('data', (chunk) => { err += String(chunk) })
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`child exited before ready (${code}): ${err.slice(0, 300)}`)) })
  })
  const killChild = (child: ChildProcess) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once('exit', () => resolve())
    child.kill('SIGKILL')
  })
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  // A recorder of the test's own, over the test pool. `afterCommit` runs after a COMMIT went through
  // and may throw, as a lost acknowledgement would. Hooks can delay checkout or a statement's answer,
  // supply the recorder's local clock, and report the backend each transaction runs on.
  const localRecorder = (
    afterCommit: () => void = () => undefined,
    poolHeadroom: () => unknown = () => ({ total: 0, idle: 0, waiting: 0, max: 10 }),
    hooks: {
      beforeCheckout?: () => Promise<void>
      afterStatement?: (index: number) => Promise<void> | undefined
      now?: () => number
      onConnect?: (backendPid: number) => void
    } = {},
  ) => {
    const db = {
      poolHeadroom,
      async transaction(callback: (trx: { query: (text: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<unknown>) {
        if (hooks.beforeCheckout) await hooks.beforeCheckout()
        const client = await pool!.connect()
        hooks.onConnect?.(Number((client as unknown as { processID: number }).processID))
        let committed = false
        let statements = 0
        try {
          await client.query('BEGIN')
          const result = await callback({
            query: async (text, params) => {
              const rows = (await client.query(text, params as unknown[])).rows
              if (hooks.afterStatement) await hooks.afterStatement(statements)
              statements += 1
              return rows
            },
          })
          await client.query('COMMIT')
          committed = true
          afterCommit()
          return result
        } catch (error) {
          if (!committed) await client.query('ROLLBACK').catch(() => undefined)
          throw error
        } finally {
          client.release()
        }
      },
    }
    const local = shadow.createAttendanceSessionOrgShadowRecorderV1({ db, logger: { warn: () => undefined }, now: hooks.now })
    localRunIds.push(local.runId)
    return local
  }

  beforeAll(async () => {
    const canListen: boolean = await new Promise((resolve) => {
      const probe = net.createServer()
      probe.once('error', () => resolve(false))
      probe.listen(0, '127.0.0.1', () => probe.close(() => resolve(true)))
    })
    if (!canListen || !dbUrl) throw new Error('suite needs loopback + DATABASE_URL')
    for (const name of [...SWITCHES, 'RBAC_BYPASS', 'SKIP_PLUGINS', 'DATABASE_URL']) prior[name] = process.env[name]
    for (const name of SWITCHES) delete process.env[name]
    process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = 'shadow'
    process.env.DATABASE_URL = dbUrl
    process.env.RBAC_BYPASS = 'true'
    process.env.SKIP_PLUGINS = 'false'

    const { MetaSheetServer: Server } = await import('../../src/index')
    server = new Server({ port: 0, host: '127.0.0.1', pluginDirs: [ATTENDANCE_PLUGIN_DIR] })
    await server.start()
    const address = server.getAddress()
    if (!address || typeof address === 'string') throw new Error('no TCP address')
    baseUrl = `http://127.0.0.1:${address.port}`
    pool = new Pool({ connectionString: dbUrl })

    for (const [index, orgId] of [orgA, orgB, orgC].entries()) {
      await pool.query(
        `INSERT INTO attendance_rules
         (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
         VALUES ($1, $2, 'session org shadow fixture', 'UTC', 1, '09:00', '18:00', '[1,2,3,4,5]'::jsonb, true)`,
        [ruleIds[index], orgId],
      )
    }
    const legacyDefault = await pool.query<{ id: string }>(
      `INSERT INTO attendance_rules
       (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
       SELECT $1, 'default', 'session org shadow legacy fixture', 'UTC', 1, '09:00', '18:00', '[1,2,3,4,5]'::jsonb, true
       WHERE NOT EXISTS (SELECT 1 FROM attendance_rules WHERE org_id = 'default' AND is_default = true)
       RETURNING id`,
      [randomUUID()],
    )
    seededDefaultRuleIds.push(...legacyDefault.rows.map((row) => row.id))
    for (const userId of allUsers) {
      await pool.query(
        `INSERT INTO users (id, email, username, name, password_hash, role, permissions, is_active, is_admin, created_at, updated_at)
         VALUES ($1, $2, $1, 'session org shadow fixture', 'x', 'user', '[]'::jsonb, true, false, now(), now())
         ON CONFLICT (id) DO NOTHING`,
        [userId, `${userId}@session-org-shadow.test`],
      )
    }
    const member = (userId: string, orgId: string) =>
      pool!.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true) ON CONFLICT DO NOTHING', [userId, orgId])
    await member(requester, orgB)
    await member(requesterC, orgC)
    for (const subject of Object.values(editSubjects)) await member(subject, orgA)
    // The approvers belong to orgA only, and their session claims orgA. To decide a request of
    // orgB today they must hold the platform admin role: the decision identity and access checks
    // (resolveStableCrossUserPosture, resolveRequestDecisionActorAccess in the plugin) admit a
    // platform admin, or an active member of the request's org. That is the cross-org decision the
    // row observation exists to count, with the row's org outside the actor's memberships.
    for (const approver of approvers) {
      await member(approver, orgA)
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [approver])
    }
    // The two relation approvers also belong to orgC: a row of orgC is then a member row for them
    // and a row of orgB a non_member row, so the two decisions differ only in that word.
    for (const approver of [approverRelationBC, approverRelationCB]) await member(approver, orgC)
    // The attendance admin needs row-org membership to pass the request identity check.
    await member(postureAttendanceAdmin, orgA)
    await member(postureAttendanceAdmin, orgB)
    for (const actor of [posturePlatformAdmin, postureAttendanceAdmin]) {
      await pool.query(
        "INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:admin'), ($1, 'attendance:write')",
        [actor],
      )
    }
  }, 180_000)

  afterAll(async () => {
    for (const child of children) await killChild(child).catch(() => undefined)
    await pool?.query(`DROP TRIGGER IF EXISTS ${retryObjects.trigger} ON attendance_requests`).catch(() => undefined)
    await pool?.query(`DROP FUNCTION IF EXISTS ${retryObjects.fn}()`).catch(() => undefined)
    await pool?.query(`DROP SEQUENCE IF EXISTS ${retryObjects.sequence}`).catch(() => undefined)
    await pool?.query(`ALTER TABLE IF EXISTS ${COUNTERS}_aoi0_away RENAME TO ${COUNTERS}`).catch(() => undefined)
    await pool?.query(`DELETE FROM ${SAMPLES} WHERE user_id = ANY($1::text[])`, [allUsers]).catch(() => undefined)
    await pool?.query(`DELETE FROM ${COUNTERS} WHERE route_family = ANY($1::text[])`, [[...childFamilies, atomicFamily]]).catch(() => undefined)
    await pool?.query(`DELETE FROM ${SAMPLES} WHERE run_id = ANY($1::uuid[])`, [localRunIds]).catch(() => undefined)
    await pool?.query(`DELETE FROM ${RUNS} WHERE run_id = ANY($1::uuid[])`, [localRunIds]).catch(() => undefined)
    for (const table of ['attendance_record_segments', 'attendance_record_calculations', 'attendance_records', 'attendance_events', 'attendance_requests']) {
      await pool?.query(`DELETE FROM ${table} WHERE user_id = ANY($1::text[])`, [allUsers]).catch(() => undefined)
    }
    await pool?.query('DELETE FROM user_orgs WHERE user_id = ANY($1::text[])', [allUsers]).catch(() => undefined)
    await pool?.query('DELETE FROM user_roles WHERE user_id = ANY($1::text[])', [approvers]).catch(() => undefined)
    await pool?.query('DELETE FROM user_permissions WHERE user_id = ANY($1::text[])', [[posturePlatformAdmin, postureAttendanceAdmin]]).catch(() => undefined)
    await pool?.query('DELETE FROM users WHERE id = ANY($1::text[])', [allUsers]).catch(() => undefined)
    await pool?.query('DELETE FROM attendance_rules WHERE id = ANY($1::uuid[])', [...ruleIds, ...seededDefaultRuleIds]).catch(() => undefined)
    await pool?.end()
    await server?.stop?.()
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }, 60_000)

  it('the server runs one recorder, and its first beat (sent at activation, not after an interval) left a run marker', async () => {
    const active = recorder()
    // Activation dispatches the write asynchronously. Observe its commit well before the 60 s timer.
    const [run] = await vi.waitFor(() => runRows([active.runId]), { timeout: 5_000, interval: 25 })
    expect(run.flushCount).toBeGreaterThanOrEqual(1)
    expect(run.firstFlushAtMs).toBeGreaterThanOrEqual(run.startedAtMs)
    expect(run.lastFlushAtMs).toBeGreaterThanOrEqual(run.firstFlushAtMs)
    expect(run.drainedThroughMs).toBeGreaterThanOrEqual(run.startedAtMs)
    expect(run.drainedThroughMs).toBeLessThanOrEqual(run.lastFlushAtMs)
    expect(run.flushIntervalMs).toBe(shadow.FLUSH_INTERVAL_MS)
  })

  let decidedRequestId = ''
  it('a decision on another org\'s request, committed: counted once as row=different, txn=commit, with a values-free sample', async () => {
    decidedRequestId = await createRequest()
    await settle()
    const before = await totals(APPROVE)
    const res = await call('POST', `/api/attendance/requests/${decidedRequestId}/approve`, approverCommit, orgA, { comment: 'ok' })
    expect(res.status, res.raw.slice(0, 300)).toBe(200)
    await settle()
    expect(delta(before, await totals(APPROVE))).toEqual({ attempted: 1, started: 1, written: 1 })
    const sample = await sampleFor(APPROVE, approverCommit)
    // Enforcement would answer 404 for a row of another org. The fixture's RBAC bypass grants attendance_admin.
    expect(sample.categories).toMatchObject({
      claim: 'present', selector: 'absent', proposed: 'not_found', row: 'different', txn: 'commit',
      applicant: 'other', actor_posture: 'attendance_admin', w4_posture: 'legacy',
    })
    expect(sample).toMatchObject({ target_source: 'claim', membership_bucket: '1', row_org_membership: 'non_member' })
    expect(JSON.stringify(sample)).not.toContain(orgB)
    expect(JSON.stringify(sample)).not.toContain(orgA)
  })

  it('the same observation on a decision that rolls back (the request is no longer pending): counted once as txn=rollback', async () => {
    expect(decidedRequestId).not.toBe('')
    await settle()
    const before = await totals(APPROVE)
    const res = await call('POST', `/api/attendance/requests/${decidedRequestId}/approve`, approverRollback, orgA, { comment: 'again' })
    expect(res.status, res.raw.slice(0, 300)).toBeGreaterThanOrEqual(400)
    await settle()
    expect(delta(before, await totals(APPROVE))).toEqual({ attempted: 1, started: 1, written: 1 })
    const sample = await sampleFor(APPROVE, approverRollback)
    expect(sample.categories).toMatchObject({ proposed: 'not_found', row: 'different', txn: 'rollback' })
  })

  // nextval survives rollback. The second BEFORE UPDATE can only run if the executor retries.
  async function forceOneUpdateRetry(requestId: string, act: () => Promise<HttpResponse>) {
    try {
      await pool!.query(`CREATE SEQUENCE ${retryObjects.sequence}`)
      await pool!.query(`
        CREATE FUNCTION ${retryObjects.fn}() RETURNS TRIGGER AS $$
        BEGIN
          IF nextval('${retryObjects.sequence}') = 1 THEN
            RAISE EXCEPTION 'forced update retry' USING ERRCODE = 'serialization_failure';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql`)
      await pool!.query(`
        CREATE TRIGGER ${retryObjects.trigger} BEFORE UPDATE ON attendance_requests
        FOR EACH ROW WHEN (OLD.id = '${requestId}'::uuid) EXECUTE FUNCTION ${retryObjects.fn}()`)
      const response = await act()
      const attempts = await pool!.query(`SELECT last_value::int AS n FROM ${retryObjects.sequence}`)
      expect(attempts.rows).toEqual([{ n: 2 }])
      return response
    } finally {
      await pool!.query(`DROP TRIGGER IF EXISTS ${retryObjects.trigger} ON attendance_requests`)
      await pool!.query(`DROP FUNCTION IF EXISTS ${retryObjects.fn}()`)
      await pool!.query(`DROP SEQUENCE IF EXISTS ${retryObjects.sequence}`)
    }
  }

  it('a decision the core executor runs twice (forced serialization failure) is counted once', async () => {
    const id = await createRequest()
    await settle()
    const before = await totals(APPROVE)
    const res = await forceOneUpdateRetry(id, () => call('POST', `/api/attendance/requests/${id}/approve`, approverRetry, orgA, { comment: 'ok' }))
    expect(res.status, res.body?.error?.code).toBe(200)
    await settle()
    expect(delta(before, await totals(APPROVE))).toEqual({ attempted: 1, started: 1, written: 1 })
    expect((await sampleFor(APPROVE, approverRetry)).categories).toMatchObject({ proposed: 'not_found', row: 'different', txn: 'commit' })
  })

  it('one approver deciding rows of two other orgs on one day gets two samples, one per membership word, in either order', async () => {
    const index = await pool!.query(
      `SELECT indexdef FROM pg_indexes WHERE tablename = $1 AND indexdef LIKE 'CREATE UNIQUE INDEX%'`,
      [SAMPLES],
    )
    expect(index.rows.map((row: { indexdef: string }) => row.indexdef.replace(/^.*\((.*)\)$/, '$1'))).toEqual([
      'day, route_family, user_id, fingerprint, row_org_membership, subject_membership',
    ])
    for (const [approver, orgs] of [[approverRelationBC, [orgB, orgC]], [approverRelationCB, [orgC, orgB]]] as Array<[string, string[]]>) {
      const ids: string[] = []
      for (const orgId of orgs) ids.push(await createRequest(orgId === orgB ? requester : requesterC, orgId))
      await settle()
      const before = await totals(APPROVE)
      for (const id of ids) {
        const res = await call('POST', `/api/attendance/requests/${id}/approve`, approver, orgA, { comment: 'ok' })
        expect(res.status, res.raw.slice(0, 300)).toBe(200)
      }
      // the first row org again, on a request that is no longer pending: same fingerprint but
      // txn=rollback, so take a fresh pending request of that org for an exact repeat
      const repeat = await createRequest(orgs[0] === orgB ? requester : requesterC, orgs[0])
      const repeated = await call('POST', `/api/attendance/requests/${repeat}/approve`, approver, orgA, { comment: 'ok' })
      expect(repeated.status, repeated.raw.slice(0, 300)).toBe(200)
      await settle()
      expect(delta(before, await totals(APPROVE)), orgs.join(',')).toEqual({ attempted: 3, started: 2, written: 2, deduped: 1 })
      const rows = await samplesFor(APPROVE, approver)
      // approver in orgA and orgC: the orgB row is non_member, the orgC row member
      expect(rows.map((row: { row_org_membership: string }) => row.row_org_membership).sort()).toEqual(['member', 'non_member'])
      expect(new Set(rows.map((row: { fingerprint: string }) => row.fingerprint)).size).toBe(1)
      for (const orgId of [orgA, orgB, orgC]) expect(JSON.stringify(rows)).not.toContain(orgId)
    }
  })

  it.each([
    [EDIT, 'PUT', ''],
    [CANCEL, 'POST', '/cancel'],
    [DELETE, 'DELETE', ''],
  ] as const)('%s counts a cross-org row once on commit and once on rollback', async (family, method, suffix) => {
    for (const txn of ['commit', 'rollback'] as const) {
      const requestId = await createRequest()
      const actor = txn === 'commit' ? approverCommit : approverRollback
      const invalidFingerprint = 'f'.repeat(64)
      const body = txn === 'commit' ? {} : method === 'PUT'
        ? { expectedTimezoneContextFingerprint: invalidFingerprint }
        : { expectedSnapshotFingerprint: invalidFingerprint }
      await settle()
      const before = await totals(family)
      const response = await call(method, `/api/attendance/requests/${requestId}${suffix}`, actor, orgA, body)
      expect(response.status, response.body?.error?.code).toBe(txn === 'commit' ? 200 : 409)
      if (txn === 'rollback') {
        expect(response.body?.error?.code).toBe(method === 'PUT' ? 'ATTENDANCE_TIMEZONE_CONTEXT_CHANGED' : 'REQUEST_SNAPSHOT_FINGERPRINT_CONFLICT')
      }
      await settle()
      expect(delta(before, await totals(family))).toEqual({ attempted: 1, started: 1, written: 1 })
      const sample = await sampleFor(family, actor)
      // The default RBAC bypass grants attendance_admin for these calls.
      expect(sample.categories).toMatchObject({
        proposed: 'not_found', row: 'different', txn,
        applicant: 'other', actor_posture: 'attendance_admin', w4_posture: 'legacy',
      })
      expect(sample.row_org_membership).toBe('non_member')
    }
  })

  it('samples legacy cross-org approve and cancel by platform and attendance admins with RBAC bypass off', async () => {
    for (const [family, action, status] of [[APPROVE, 'approve', 'approved'], [CANCEL, 'cancel', 'cancelled']] as const) {
      const platformRequest = await createRequest()
      const attendanceRequest = await createRequest()
      await settle()
      const before = await totals(family)
      const bypass = process.env.RBAC_BYPASS
      process.env.RBAC_BYPASS = 'false'
      try {
        const platform = await call('POST', `/api/attendance/requests/${platformRequest}/${action}`, posturePlatformAdmin, orgA, { comment: 'fixture' })
        expect(platform.status, platform.body?.error?.code).toBe(200)
        expect(platform.body?.data?.status).toBe(status)
        const attendance = await call('POST', `/api/attendance/requests/${attendanceRequest}/${action}`, postureAttendanceAdmin, orgA, { comment: 'fixture' }, 'viewer')
        expect(attendance.status, attendance.body?.error?.code).toBe(200)
        expect(attendance.body?.data?.status).toBe(status)
      } finally {
        if (bypass === undefined) delete process.env.RBAC_BYPASS
        else process.env.RBAC_BYPASS = bypass
      }
      await settle()
      expect(delta(before, await totals(family))).toEqual({ attempted: 2, started: 2, written: 2 })
      expect(await sampleFor(family, posturePlatformAdmin)).toMatchObject({
        row_org_membership: 'non_member',
        categories: { row: 'different', txn: 'commit', actor_posture: 'platform_admin', w4_posture: 'legacy' },
      })
      expect(await sampleFor(family, postureAttendanceAdmin)).toMatchObject({
        row_org_membership: 'member',
        categories: { row: 'different', txn: 'commit', actor_posture: 'attendance_admin', w4_posture: 'legacy' },
      })
    }
  })

  it.each([
    [EDIT, 'PUT', '', 'unreached'],
    [CANCEL, 'POST', '/cancel', 'na'],
    [DELETE, 'DELETE', '', 'na'],
  ] as const)('%s records one business-trip scope refusal before its transaction', async (family, method, suffix, derivation) => {
    // The scope check only reads the parent row's type and org. A complete trip detail
    // would require an immutable fixture even though the handler returns before reading it.
    const requestId = randomUUID()
    await pool!.query(
      `INSERT INTO attendance_requests (id, org_id, user_id, work_date, request_type)
       VALUES ($1, $2, $3, DATE '2000-01-01', 'business_trip')`,
      [requestId, orgB, requester],
    )
    await settle()
    const before = await totals(family)
    const response = await call(method, `/api/attendance/requests/${requestId}${suffix}`, requesterC, orgC, {})
    expect(response.status).toBe(404)
    expect(response.body).toEqual({ ok: false, error: { code: 'NOT_FOUND' } })
    await settle()
    expect(delta(before, await totals(family))).toEqual({ attempted: 1, started: 1, written: 1 })
    expect((await sampleFor(family, requesterC)).categories).toMatchObject({
      claim: 'present', row: 'unreached', derivation, txn: 'refused_pre_txn',
    })
  })

  it('an applicant cancelling in their other member org is sampled as self and a member of the row org', async () => {
    const requestId = await createRequest(approverRelationBC, orgC)
    await settle()
    const before = await totals(CANCEL)
    const response = await call('POST', `/api/attendance/requests/${requestId}/cancel`, approverRelationBC, orgA, {})
    expect(response.status, response.body?.error?.code).toBe(200)
    await settle()
    expect(delta(before, await totals(CANCEL))).toEqual({ attempted: 1, started: 1, written: 1 })
    const sample = await sampleFor(CANCEL, approverRelationBC)
    expect(sample.row_org_membership).toBe('member')
    expect(sample.categories).toMatchObject({
      row: 'different', proposed: 'not_found', txn: 'commit',
      applicant: 'self', actor_posture: 'self', w4_posture: 'legacy',
    })
  })

  it.each(['commit', 'rollback', 'retry'] as const)('edit of a non-member subject counts one subject_check on %s', async scenario => {
    const subject = editSubjects[scenario]
    const requestId = await createRequest(subject, orgA)
    // The pending request stays in A. Its applicant subsequently leaves A and joins B.
    await pool!.query('UPDATE user_orgs SET org_id = $1 WHERE user_id = $2 AND org_id = $3', [orgB, subject, orgA])
    const rollback = scenario === 'rollback'
    if (rollback) {
      // The unnamed legacy Lock-11 derivation refuses two active memberships.
      await pool!.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [subject, orgC])
    }
    const actor = { commit: approverRelationBC, rollback: approverRelationCB, retry: approverRetry }[scenario]
    const edit = () => call('PUT', `/api/attendance/requests/${requestId}`, actor, orgA, { reason: 'subject observation' })
    await settle()
    const before = await totals(EDIT)
    const response = scenario === 'retry' ? await forceOneUpdateRetry(requestId, edit) : await edit()
    expect(response.status, response.body?.error?.code).toBe(rollback ? 422 : 200)
    if (rollback) expect(response.body.error.code).toBe('APPROVAL_ORG_UNRESOLVED')
    await settle()
    expect(delta(before, await totals(EDIT))).toEqual({ attempted: 1, started: 1, written: 1 })
    const sample = await sampleFor(EDIT, actor)
    expect(sample.subject_membership).toBe('non_member')
    // The default RBAC bypass grants attendance_admin for these edits.
    expect(sample.categories).toMatchObject({
      proposed: 'subject_check', row: 'equal', applicant: 'other',
      actor_posture: 'attendance_admin', w4_posture: 'legacy',
      derivation: rollback ? 'rejected_unresolved' : 'different',
      txn: rollback ? 'rollback' : 'commit',
    })
  })

  it('an exact edit replay reaches neither the row nor the Lock-11 shadow point', async () => {
    const id = await createRequest()
    // Legacy posture skips snapshots, but stable edit IDs still require these fields to form the identity.
    const patch = { operationId: randomUUID(), reason: 'edit replay', expectedSnapshotVersion: 1, expectedSnapshotFingerprint: '0'.repeat(64) }
    const edit = () => call('PUT', `/api/attendance/requests/${id}`, requester, orgB, patch)
    const first = await edit()
    expect(first.status, first.body?.error?.code).toBe(200)
    await settle()
    const before = await totals(EDIT)
    const replay = await edit()
    expect(replay.status, replay.body?.error?.code).toBe(200)
    expect(replay.body).toEqual(first.body)
    await settle()
    expect(delta(before, await totals(EDIT))).toEqual({ attempted: 1, started: 1, written: 1 })
    const rows = await samplesFor(EDIT, requester)
    const replaySamples = rows.filter(row => row.categories.row === 'unreached')
    expect(replaySamples).toHaveLength(1)
    expect(replaySamples[0].categories).toMatchObject({ derivation: 'unreached', txn: 'commit' })
  })

  it('the core\'s no-session cancel-round entry reaches the row point without a slot: counted by kind and variant, no sample', async () => {
    const requestId = await createRequest()
    await settle()
    const port = getAttendanceCancellationExecutionPort()
    expect(port).toBeDefined()
    const samplesBefore = Number((await pool!.query(`SELECT count(*)::int AS n FROM ${SAMPLES}`)).rows[0].n)
    const before = await totals(shadow.ROUTE_FAMILY_NO_SLOT)
    const noSlotBefore = Number((await pool!.query(
      `SELECT COALESCE(SUM(count), 0)::int AS n FROM ${COUNTERS} WHERE route_family = $1 AND fingerprint = $2 AND outcome = 'reached'`,
      [shadow.ROUTE_FAMILY_NO_SLOT, NO_SLOT_CANCEL],
    )).rows[0].n)
    const client = await pool!.connect()
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE')
      const trx = client as unknown as AttendanceW4TransactionClientV1
      await acquireAttendanceCalculationRolloutLock(trx, parseCanonicalAttendanceRolloutOrgKeyV1(orgB), 'shared')
      await acquireBusinessTripRequestPrefixV1(trx, { orgId: orgB, requestId })
      const input: AttendanceRequestOperationExternalTransactionInputV1 = {
        client: client as unknown as AttendanceRequestOperationExternalTransactionInputV1['client'],
        kind: 'request_cancel',
        operationId: randomUUID(),
        correlationId: `aoi0-no-session-${tag}`,
        routeVariant: null,
        routeInput: {
          actorId: requester,
          tokenSubjectUserId: requester,
          actorName: requester,
          orgId: orgB,
          requestId,
          requestBody: {},
          ipAddress: null,
          userAgent: null,
        },
      }
      await port!.executeInExternalTransaction(input).catch(() => undefined)
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
    await settle()
    const noSlotAfter = Number((await pool!.query(
      `SELECT COALESCE(SUM(count), 0)::int AS n FROM ${COUNTERS} WHERE route_family = $1 AND fingerprint = $2 AND outcome = 'reached'`,
      [shadow.ROUTE_FAMILY_NO_SLOT, NO_SLOT_CANCEL],
    )).rows[0].n)
    expect(noSlotAfter - noSlotBefore).toBe(1)
    expect(delta(before, await totals(shadow.ROUTE_FAMILY_NO_SLOT))).toEqual({ reached: 1 })
    expect(Number((await pool!.query(`SELECT count(*)::int AS n FROM ${SAMPLES}`)).rows[0].n)).toBe(samplesBefore)
  })

  it('increments and heartbeat commit together: a beat that cannot write the increments does not move the heartbeat either', async () => {
    const active = recorder()
    await settle()
    const [before] = await runRows([active.runId])
    await pool!.query(`ALTER TABLE ${COUNTERS} RENAME TO ${COUNTERS}_aoi0_away`)
    try {
      active.observeRoute({ routeFamily: atomicFamily, req: { authenticatedTenantId: orgA, body: {}, query: {}, headers: {} }, userId: 'atomic-user', legacyOrgId: orgA })
      expect(await active.flush()).toEqual({ ok: false })
      const [during] = await runRows([active.runId])
      expect(during.flushCount).toBe(before.flushCount)
      expect(during.lastFlushAtMs).toBe(before.lastFlushAtMs)
    } finally {
      await pool!.query(`ALTER TABLE ${COUNTERS}_aoi0_away RENAME TO ${COUNTERS}`)
    }
    expect(await active.flush()).toEqual({ ok: true })
    const [after] = await runRows([active.runId])
    expect(after.flushCount).toBe(before.flushCount + 1)
    expect(Object.fromEntries(await totals(atomicFamily))).toEqual({ attempted: 1, trivial: 1 })
  })

  it('a batch whose COMMIT went through but whose acknowledgement was lost is not applied twice', async () => {
    const family = `aoi0-lost-ack-${tag}`
    childFamilies.push(family)
    let loseAck = false
    const local = localRecorder(() => {
      if (!loseAck) return
      loseAck = false
      throw Object.assign(new Error('connection terminated'), { code: '08006' })
    })
    try {
      expect(await local.flush()).toEqual({ ok: true }) // run row, calibrated day
      local.observeRoute({ routeFamily: family, req: { authenticatedTenantId: orgA, body: {}, query: {}, headers: {} }, userId: 'lost-ack-user', legacyOrgId: orgA })
      loseAck = true
      expect(await local.flush()).toEqual({ ok: false }) // committed; the caller saw an error
      expect(Object.fromEntries(await totals(family))).toEqual({ attempted: 1, trivial: 1 })
      const [committed] = await runRows([local.runId])
      // nothing was held back from that batch: it drained everything up to its own transaction start
      expect(committed.drainedThroughMs).toBe(committed.lastFlushAtMs)
      await pause(400)
      expect(await local.flush()).toEqual({ ok: true }) // the kept batch again: skipped by its sequence
      expect(Object.fromEntries(await totals(family))).toEqual({ attempted: 1, trivial: 1 })
      const run = await pool!.query(`SELECT last_applied_seq::int AS seq, flush_count FROM ${RUNS} WHERE run_id = $1`, [local.runId])
      expect(run.rows[0].seq).toBe(1)
      // H2a: the replay carries the batch's own coverage point, so drained_through stays where the
      // batch left it (give or take the local-to-database clock jitter), not at the replay's time
      const [replayed] = await runRows([local.runId])
      expect(replayed.lastFlushAtMs - committed.lastFlushAtMs).toBeGreaterThanOrEqual(400)
      expect(replayed.drainedThroughMs - committed.drainedThroughMs).toBeGreaterThanOrEqual(0)
      expect(replayed.drainedThroughMs - committed.drainedThroughMs).toBeLessThan(100)
      expect(replayed.beatsMissed).toBe(1) // the lost acknowledgement counted as a missed beat
      local.observeRoute({ routeFamily: family, req: { authenticatedTenantId: orgA, body: {}, query: {}, headers: {} }, userId: 'lost-ack-user', legacyOrgId: orgA })
      expect(await local.flush()).toEqual({ ok: true })
      expect(Object.fromEntries(await totals(family))).toEqual({ attempted: 2, trivial: 2 })
      expect((await pool!.query(`SELECT last_applied_seq::int AS seq FROM ${RUNS} WHERE run_id = $1`, [local.runId])).rows[0].seq).toBe(2)
      // a fresh batch drains up to its own beat again
      const [fresh] = await runRows([local.runId])
      expect(fresh.drainedThroughMs).toBe(fresh.lastFlushAtMs)
    } finally {
      await local.stop({ flush: false })
    }
  })

  it('the heartbeat upsert keeps started_at and first_flush_at, and never moves drained_through, beats_missed or last_applied_seq back', async () => {
    const runId = randomUUID()
    localRunIds.push(runId)
    // $1 run, $2 ms since the activation, $3 ms since the batch's coverage point, $4 interval,
    // $5 beats missed, $6 dedupe capacity, $7 sample cap, $8 in flight, $9 in-flight keys, $10 sequence
    const beat = async (startedAgoMs: number, drainedAgoMs: number, beatsMissed: number, seq: number) => {
      const client = await pool!.connect()
      try {
        await client.query('BEGIN')
        await client.query(shadow.HEARTBEAT_SQL, [runId, startedAgoMs, drainedAgoMs, 60_000, beatsMissed, 20_000, 1, 0, '[]', seq])
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        client.release()
      }
    }
    const lastSeq = async () => Number((await pool!.query(`SELECT last_applied_seq::int AS seq FROM ${RUNS} WHERE run_id = $1`, [runId])).rows[0].seq)
    await beat(500, 0, 2, 3)
    const [first] = await runRows([runId])
    expect(first.firstFlushAtMs - first.startedAtMs).toBe(500)
    expect(first.firstFlushAtMs).toBe(first.lastFlushAtMs)
    expect(first.drainedThroughMs).toBe(first.lastFlushAtMs)
    expect(await lastSeq()).toBe(3)
    await pause(50)
    // a later beat that claims an older activation, covers less, missed fewer beats and carries an
    // older sequence (a replay): only last_flush_at and flush_count move
    await beat(999_999, 10_000, 1, 2)
    const [second] = await runRows([runId])
    expect(second).toMatchObject({
      startedAtMs: first.startedAtMs,
      firstFlushAtMs: first.firstFlushAtMs,
      drainedThroughMs: first.drainedThroughMs,
      beatsMissed: 2,
      flushCount: 2,
    })
    expect(second.lastFlushAtMs).toBeGreaterThan(first.lastFlushAtMs)
    expect(await lastSeq()).toBe(3)
    // a beat that covers up to itself moves drained_through forward, with more missed beats and a newer sequence
    await beat(0, 0, 4, 5)
    const [third] = await runRows([runId])
    expect(third.drainedThroughMs).toBe(third.lastFlushAtMs)
    expect(third).toMatchObject({ startedAtMs: first.startedAtMs, firstFlushAtMs: first.firstFlushAtMs, beatsMissed: 4, flushCount: 3 })
    expect(await lastSeq()).toBe(5)
    // the activation cannot be written later than the first beat
    await expect(pool!.query(
      `INSERT INTO ${RUNS} (run_id, started_at, first_flush_at, last_flush_at, drained_through, flush_interval_ms, flush_count,
         dedupe_capacity, sample_cap, samples_in_flight, last_applied_seq)
       VALUES ($1::uuid, now() + interval '1 second', now(), now(), now(), 60000, 1, 20000, 1, 0, 0)`,
      [randomUUID()],
    )).rejects.toMatchObject({ code: '23514' })
  })

  it('a sample the unique index absorbs is counted as duplicate, not written', async () => {
    const family = `aoi0-duplicate-${tag}`
    childFamilies.push(family)
    const approver = randomUUID() // no memberships: every row org below is a non_member row
    const local = localRecorder()
    const decide = (rowOrgId: string) => shadow.runAttendanceSessionOrgShadowSlotV1(
      local,
      { routeFamily: family, req: { authenticatedTenantId: orgA, body: {}, query: {}, headers: {} }, userId: approver, expects: shadow.EXPECTS_ROW },
      async () => shadow.observeAttendanceSessionOrgShadowRowV1(local, rowOrgId),
    )
    try {
      expect(await local.flush()).toEqual({ ok: true })
      // two row orgs: two relations, so two samples start; both carry the same membership word, so
      // the second one's row is the first one's under the unique index
      await decide(randomUUID())
      await local.whenIdleForTesting()
      await decide(randomUUID())
      await local.whenIdleForTesting()
      expect(await local.flush()).toEqual({ ok: true })
      expect(Object.fromEntries(await totals(family))).toEqual({ attempted: 2, started: 2, written: 1, duplicate: 1 })
      const rows = await samplesFor(family, approver)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ row_org_membership: 'non_member', run_id: local.runId })
    } finally {
      await local.stop({ flush: false })
    }
  })

  it('a first beat skipped for pool occupancy: started_at stays the activation, the gap to the first durable beat is the start loss', async () => {
    let admit = false
    const local = localRecorder(undefined, () => (admit ? { total: 0, idle: 0, waiting: 0, max: 10 } : { total: 10, idle: 0, waiting: 1, max: 10 }))
    try {
      expect(await local.flush()).toEqual({ ok: false, skipped: 'pool' })
      expect((await pool!.query(`SELECT 1 FROM ${RUNS} WHERE run_id = $1`, [local.runId])).rows).toHaveLength(0)
      await pause(400)
      admit = true
      expect(await local.flush()).toEqual({ ok: true })
      const [run] = await runRows([local.runId])
      // first_flush_at and last_flush_at are that beat's now(); started_at is now() minus the local
      // time since the activation, at least the 400 ms waited
      expect(run.firstFlushAtMs).toBe(run.lastFlushAtMs)
      expect(run.firstFlushAtMs - run.startedAtMs).toBeGreaterThanOrEqual(399)
      expect(run.firstFlushAtMs - run.startedAtMs).toBeLessThan(5000)
      expect(run.beatsMissed).toBe(1)
      expect(run.flushCount).toBe(1)
      // a second beat keeps started_at and first_flush_at, and the count of missed beats
      expect(await local.flush()).toEqual({ ok: true })
      const [again] = await runRows([local.runId])
      expect(again).toMatchObject({ startedAtMs: run.startedAtMs, firstFlushAtMs: run.firstFlushAtMs, beatsMissed: 1, flushCount: 2 })
      const evaluation = shadow.evaluateAttendanceSessionOrgShadowRunsV1([again], await dbNowMs())
      expect(evaluation.runs[0]).toMatchObject({ ended: false, startLossMs: run.firstFlushAtMs - run.startedAtMs })
    } finally {
      await local.stop({ flush: false })
    }
  })

  it('I3: a first beat delayed by a slow checkout: its start gap includes the wait; a slow statement after the first does not enter it, a slow first statement does', async () => {
    const checkoutMs = 1_200
    const slowMs = 800
    const startGap = async (slowStatement?: number) => {
      // Keep the actual waits and PostgreSQL transaction. Charge each completed delay to the
      // recorder's clock exactly once, independently of OS timer jitter and wall-clock rounding.
      let localMs = Date.now()
      const delay = async (ms: number) => {
        await pause(ms)
        localMs += ms
      }
      const local = localRecorder(undefined, undefined, {
        now: () => localMs,
        beforeCheckout: () => delay(checkoutMs),
        afterStatement: (index) => index === slowStatement ? delay(slowMs) : undefined,
      })
      try {
        expect(await local.flush()).toEqual({ ok: true })
        const [run] = await runRows([local.runId])
        return run.firstFlushAtMs - run.startedAtMs
      } finally {
        await local.stop({ flush: false })
      }
    }
    expect(await startGap()).toBe(checkoutMs)
    // index 0 is the first SET, index 1 the second
    expect(await startGap(1)).toBe(checkoutMs)
    expect(await startGap(0)).toBe(checkoutMs + slowMs)
  })

  it('I3: started_at is never later than the activation, even when the heartbeat statement waits for a lock', async () => {
    let backendPid = 0
    const local = localRecorder(undefined, undefined, { onConnect: (pid) => { backendPid = pid } })
    const locker = await pool!.connect()
    try {
      const activatedBy = await dbNowMs() // the recorder was built before this reading
      await pause(900) // longer than the lock is held below
      await locker.query('BEGIN')
      await locker.query(`LOCK TABLE ${RUNS} IN SHARE MODE`)
      const beat = local.flush() // an empty batch: the heartbeat is the first statement on the table
      let waiting = 0
      for (let i = 0; i < 200 && waiting === 0; i += 1) {
        if (backendPid !== 0) {
          waiting = Number((await pool!.query(
            `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid = $1 AND relation = '${RUNS}'::regclass`, [backendPid],
          )).rows[0].n)
        }
        if (waiting === 0) await pause(5)
      }
      expect(waiting, 'the heartbeat waits on the lock').toBe(1)
      await pause(600) // well inside LOCK_TIMEOUT_MS
      await locker.query('ROLLBACK')
      expect(await beat).toEqual({ ok: true })
      const [run] = await runRows([local.runId])
      expect(run.startedAtMs).toBeLessThanOrEqual(activatedBy)
      expect(run.firstFlushAtMs - run.startedAtMs).toBeGreaterThanOrEqual(900)
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined)
      locker.release()
      await local.stop({ flush: false })
    }
  })

  it('a locked shadow table holds a shadow connection for the lock timeout, not the statement timeout', async () => {
    const family = `aoi0-locked-${tag}`
    childFamilies.push(family)
    const local = localRecorder()
    const locker = await pool!.connect()
    try {
      expect(await local.flush()).toEqual({ ok: true })
      await locker.query('BEGIN')
      await locker.query(`LOCK TABLE ${SAMPLES} IN ACCESS EXCLUSIVE MODE`)
      const startedAt = Date.now()
      local.observeRoute({ routeFamily: family, req: { authenticatedTenantId: orgA, body: { orgId: orgB }, query: {}, headers: {} }, userId: 'locked-user', legacyOrgId: orgB })
      await local.whenIdleForTesting()
      const elapsed = Date.now() - startedAt
      expect(elapsed).toBeGreaterThanOrEqual(shadow.LOCK_TIMEOUT_MS - 100)
      expect(elapsed).toBeLessThan(shadow.LOCK_TIMEOUT_MS + 1500) // the statement timeout is 4 s
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined)
      locker.release()
    }
    expect(await local.flush()).toEqual({ ok: true })
    expect(Object.fromEntries(await totals(family))).toEqual({ attempted: 1, started: 1, failed: 1 })
    await local.stop({ flush: false })
  })

  it('a process killed after a flush (never deactivated): its counts remain, its run is found ended; no successor, so uncertain: its day ineligible, nothing charged', async () => {
    const family = `aoi0-child-a-${tag}`
    childFamilies.push(family)
    const { child, runId, beatsMissed } = await spawnChild(family, 300, 3)
    await killChild(child)
    expect(beatsMissed, 'the child missed no beat before it was killed').toBe(0)
    expect(Object.fromEntries(await totals(family))).toEqual({ attempted: 3, trivial: 3 })
    await pause(1500)
    const runs = await runRows([runId])
    expect(runs[0].beatsMissed).toBe(0)
    // nothing was held back at its last beat: drained up to that beat
    expect(runs[0].drainedThroughMs).toBe(runs[0].lastFlushAtMs)
    const evaluatedAt = await dbNowMs()
    const evaluation = shadow.evaluateAttendanceSessionOrgShadowRunsV1(runs, evaluatedAt)
    // no later run: the uncertain span runs from drained_through to the evaluation time (I2(a)); a span
    // of seconds touches one day, or two across a UTC midnight
    const spanDays = [...new Set([utcDayOf(runs[0].drainedThroughMs), utcDayOf(evaluatedAt - 1)])]
    expect(evaluation.runs[0]).toMatchObject({
      runId, ended: true, lossMs: 0, basis: 'uncertain', uncertainFromMs: runs[0].drainedThroughMs, uncertainToMs: evaluatedAt, ineligibleDays: spanDays,
    })
    expect(evaluation.runs[0].chargedMs).toBe(evaluation.runs[0].startLossMs) // only its start gap
    expect(evaluation.ineligibleDays).toEqual(spanDays)
  })

  it('a process killed before its first interval is still found (first beat at start); ended with no successor, it is uncertain: its day ineligible', async () => {
    const family = `aoi0-child-b-${tag}`
    childFamilies.push(family)
    const { child, runId } = await spawnChild(family, 5000, 0)
    await killChild(child)
    const [run] = await runRows([runId])
    expect(run.flushCount).toBe(1)
    // one beat: its now() is both first_flush_at and last_flush_at; started_at is the activation, at
    // most the few milliseconds between building the recorder and starting it earlier
    expect(run.firstFlushAtMs).toBe(run.lastFlushAtMs)
    expect(run.lastFlushAtMs - run.startedAtMs).toBeGreaterThanOrEqual(0)
    expect(run.lastFlushAtMs - run.startedAtMs).toBeLessThan(1000)
    expect(run.drainedThroughMs).toBe(run.lastFlushAtMs)
    expect(run.beatsMissed).toBe(0)
    // evaluated at database times: alive up to three intervals after its last beat, ended after
    expect(shadow.evaluateAttendanceSessionOrgShadowRunsV1([run], run.lastFlushAtMs + 3 * 5000).runs[0].ended).toBe(false)
    const endedAt = run.lastFlushAtMs + 3 * 5000 + 1
    expect(shadow.evaluateAttendanceSessionOrgShadowRunsV1([run], endedAt).runs[0])
      .toMatchObject({ ended: true, lossMs: 0, basis: 'uncertain', ineligibleDays: [...new Set([utcDayOf(run.drainedThroughMs), utcDayOf(endedAt - 1)])] })
  })

  it('with the successor run visible, the loss is the real gap between the two runs', async () => {
    const family = `aoi0-child-c-${tag}`
    childFamilies.push(family)
    const first = await spawnChild(family, 300, 2)
    await killChild(first.child)
    await pause(1200)
    const second = await spawnChild(family, 300, 0)
    const runs = await runRows([first.runId, second.runId])
    const evaluation = shadow.evaluateAttendanceSessionOrgShadowRunsV1(runs, await dbNowMs())
    expect(runs[0].drainedThroughMs).toBe(runs[0].lastFlushAtMs)
    const gap = runs[1].startedAtMs - runs[0].drainedThroughMs
    expect(gap).toBeGreaterThan(300)
    expect(evaluation.runs.find((run: { runId: string }) => run.runId === first.runId)).toMatchObject({ ended: true, lossMs: gap, basis: 'successor_gap' })
    expect(evaluation.runs.find((run: { runId: string }) => run.runId === second.runId)).toMatchObject({ ended: false })
    await killChild(second.child)
  })
})
