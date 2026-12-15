/**
 * Route-level coverage, against real PostgreSQL, for the punch route under the attendance
 * self-service org shadow — since AOI-0 (ADR census-and-adr v3.1 §3.5) the shadow v2 recorder in
 * plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs. The v1 per-request audit table
 * (attendance_org_resolution_shadow) is no longer written; this file keeps its name, its harness and
 * its switch-transition cases, and now asserts the v2 tables.
 *
 * One real MetaSheetServer boots with the real plugin. `ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1`
 * and `ATTENDANCE_SESSION_ORG_ENFORCE_V1` are read once, inside activate(), so the cases switch them
 * through the admin plugin reload API, the mechanism an operator uses, instead of a second boot.
 *
 * Cases, in order:
 *   (a) every switch off: punch answers as before and nothing touches a shadow table, old or new;
 *   shadow mode: one recorder; the membership matrix for callers with no claim (0, 1, 2 memberships,
 *       a deactivated membership, only 'default') and one with a claim, asserting target_source and
 *       the membership buckets of each sample; the old table stays empty;
 *   (SEL) a claim with a selector naming an org the caller does not belong to: today's resolution
 *       refuses (legacy=rejected), enforcement would answer 404 (proposed=not_found);
 *   (EQ) a claim equal to the org today's resolution picks: trivial, counted, no sample;
 *   (P2-1) blank body.orgId plus an x-org-id header equal to the claim: today's resolution reads
 *       past the blank body to the header and writes the record under that org (the ground truth,
 *       read from attendance_records), so the request is trivial. The route's own getOrgId(req)
 *       would stop at the blank body and answer 'default'; handing that to the shadow makes this
 *       case non-trivial (the mutation it pins);
 *   (LB) the punch response does not wait for the sample write; a beat while the sample is held
 *       reports it in flight (samples_in_flight, samples_in_flight_keys), and started equals settled
 *       plus in flight, exactly, before and after it settles (round 2, H8);
 *   (ST) a stuck sample statement is cancelled by PostgreSQL at the statement timeout and counted
 *       as failed;
 *   tables absent: activation still succeeds, in mode off and in shadow mode, and punch still answers;
 *   enforcement switch on while the build is not sealed: the reload fails closed without echoing a
 *       value, the prior recorder is stopped (stop-before-start), and the routes are gone (404);
 *   an unsupported shadow value fails closed without echoing it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import type { MetaSheetServer } from '../../src/index'

const dbUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
const describeDb = dbUrl ? describe : describe.skip
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.join(HERE, '../../../../')
const ATTENDANCE_PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'plugin-attendance')
const OLD_TABLE = 'attendance_org_resolution_shadow'
const COUNTERS = 'attendance_session_org_shadow_counters'
const SAMPLES = 'attendance_session_org_shadow_samples'
const RUNS = 'attendance_session_org_shadow_runs'
const NEW_TABLES = [COUNTERS, SAMPLES, RUNS]
const SHADOW_ENV_VAR = 'ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1'
const ENFORCE_ENV_VAR = 'ATTENDANCE_SESSION_ORG_ENFORCE_V1'
const FANOUT_ENV_VAR = 'ATTENDANCE_JOB_ORG_FANOUT_V1'
const PUNCH = 'POST /api/attendance/punch'

// Same absolute path as the plugin's own require: the module instance the route calls.
const requireCjs = createRequire(import.meta.url)
const shadow = requireCjs(path.join(ATTENDANCE_PLUGIN_DIR, 'lib', 'attendance-session-org-shadow.cjs')) as any

type HttpResponse = { status: number; body?: any; raw: string }
function requestJson(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const req = http.request(
      { method: options.method || 'GET', hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, headers: options.headers },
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

describeDb('POST /api/attendance/punch — session-org shadow v2 (real PostgreSQL)', () => {
  let server: MetaSheetServer | undefined
  let pool: Pool | undefined
  let baseUrl = ''
  const prior: Record<string, string | undefined> = {}

  const orgX = randomUUID()
  const orgY = randomUUID()
  const tag = randomUUID().slice(0, 8)

  const adminUser = randomUUID()
  const userOff = randomUUID() // (a) every switch off
  const userNone = randomUUID() // no membership, no claim
  const userOne = randomUUID() // one membership (orgX), no claim
  const userTwo = randomUUID() // two memberships (orgX, orgY), no claim
  const userDeactivated = randomUUID() // orgX active + orgY deactivated, no claim
  const userDefaultOnly = randomUUID() // only 'default', no claim
  const userClaim = randomUUID() // one membership (orgX) with the claim orgX
  const userLB = randomUUID()
  const userST = randomUUID()
  const userAbsent = randomUUID()
  const userAbsentOff = randomUUID() // mode off while the new tables are absent
  const userF = randomUUID() // never punched before the 404 case
  const userSelector = randomUUID() // (SEL) member of orgX, claim orgX, selector orgY
  const userEqual = randomUUID() // (EQ) member of orgX, claim orgX, selector orgX
  const userP2 = randomUUID() // (P2-1) sole membership orgY, claim orgY, body.orgId '' + x-org-id orgY

  const allUserIds = [adminUser, userOff, userNone, userOne, userTwo, userDeactivated, userDefaultOnly, userClaim, userLB, userST, userAbsent, userAbsentOff, userF, userSelector, userEqual, userP2]
  const defaultRuleIds = [randomUUID(), randomUUID()]
  const seededLegacyDefaultRuleIds: string[] = []
  const delay = { fn: `aoi0_sample_delay_fn_${tag}`, trigger: `aoi0_sample_delay_trg_${tag}` }

  const mintToken = async (userId: string, tenantId?: string): Promise<string> => {
    const tenantParam = tenantId ? `&tenantId=${encodeURIComponent(tenantId)}` : ''
    const res = await requestJson(
      `${baseUrl}/api/auth/dev-token?userId=${encodeURIComponent(userId)}&roles=admin&perms=${encodeURIComponent('attendance:read,attendance:write,attendance:admin')}${tenantParam}`,
    )
    return (res.body as { token?: string } | undefined)?.token ?? ''
  }

  const punch = async (userId: string, tenantId?: string, opts: { orgId?: string; xOrgIdHeader?: string } = {}) =>
    requestJson(`${baseUrl}/api/attendance/punch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await mintToken(userId, tenantId)}`,
        'Content-Type': 'application/json',
        // only when asked: an absent header must not become the string 'undefined'
        ...(opts.xOrgIdHeader !== undefined ? { 'x-org-id': opts.xOrgIdHeader } : {}),
      },
      // `!== undefined`, so (P2-1) can send a literal empty string
      body: JSON.stringify({ eventType: 'check_in', operationId: randomUUID(), ...(opts.orgId !== undefined ? { orgId: opts.orgId } : {}) }),
    })

  const reactivateAttendancePlugin = async (): Promise<HttpResponse> => {
    const token = await mintToken(adminUser)
    return requestJson(`${baseUrl}/api/admin/plugins/plugin-attendance/enable`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    })
  }

  const tableRowCounts = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {}
    for (const table of [OLD_TABLE, ...NEW_TABLES]) {
      out[table] = Number((await pool!.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n)
    }
    return out
  }
  const oldRowsFor = async (userIds: string[]) =>
    Number((await pool!.query(`SELECT count(*)::int AS n FROM ${OLD_TABLE} WHERE user_id = ANY($1::text[])`, [userIds])).rows[0].n)
  const sampleRowsFor = async (userId: string) =>
    (await pool!.query(`SELECT * FROM ${SAMPLES} WHERE route_family = $1 AND user_id = $2`, [PUNCH, userId])).rows
  const punchTotals = async (): Promise<Map<string, number>> => {
    const result = await pool!.query(`SELECT outcome, SUM(count)::int AS n FROM ${COUNTERS} WHERE route_family = $1 GROUP BY outcome`, [PUNCH])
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
  const activeRecorder = () => {
    const active = shadow.getActiveSessionOrgShadowRecordersForTestingV1()
    expect(active).toHaveLength(1)
    return active[0]
  }
  const settle = async () => {
    const recorder = activeRecorder()
    await recorder.whenIdleForTesting()
    return recorder.flush()
  }
  const installSampleDelay = async (userId: string, sleepSeconds: number) => {
    await pool!.query(`
      CREATE OR REPLACE FUNCTION ${delay.fn}() RETURNS TRIGGER AS $$
      BEGIN
        PERFORM pg_sleep(${sleepSeconds});
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql`)
    await pool!.query(`
      CREATE TRIGGER ${delay.trigger} BEFORE INSERT ON ${SAMPLES}
      FOR EACH ROW WHEN (NEW.user_id = '${userId}') EXECUTE FUNCTION ${delay.fn}()`)
  }
  const removeSampleDelay = async () => {
    await pool!.query(`DROP TRIGGER IF EXISTS ${delay.trigger} ON ${SAMPLES}`).catch(() => undefined)
    await pool!.query(`DROP FUNCTION IF EXISTS ${delay.fn}()`).catch(() => undefined)
  }

  beforeAll(async () => {
    const canListen: boolean = await new Promise((resolve) => {
      const probe = net.createServer()
      probe.once('error', () => resolve(false))
      probe.listen(0, '127.0.0.1', () => probe.close(() => resolve(true)))
    })
    if (!canListen || !dbUrl) throw new Error('suite needs loopback + DATABASE_URL')

    for (const name of [SHADOW_ENV_VAR, ENFORCE_ENV_VAR, FANOUT_ENV_VAR, 'RBAC_BYPASS', 'SKIP_PLUGINS', 'DATABASE_URL']) prior[name] = process.env[name]
    for (const name of [SHADOW_ENV_VAR, ENFORCE_ENV_VAR, FANOUT_ENV_VAR]) delete process.env[name] // boot with every switch off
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

    for (const [index, orgId] of [orgX, orgY].entries()) {
      await pool.query(
        `INSERT INTO attendance_rules
         (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
         VALUES ($1, $2, 'org resolution timezone fixture', 'UTC', 1, '09:00', '18:00', '[1,2,3,4,5]'::jsonb, true)`,
        [defaultRuleIds[index], orgId],
      )
    }
    const legacyDefault = await pool.query<{ id: string }>(
      `INSERT INTO attendance_rules
       (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
       SELECT $1, 'default', 'org resolution legacy timezone fixture', 'UTC', 1, '09:00', '18:00', '[1,2,3,4,5]'::jsonb, true
       WHERE NOT EXISTS (SELECT 1 FROM attendance_rules WHERE org_id = 'default' AND is_default = true)
       RETURNING id`,
      [randomUUID()],
    )
    seededLegacyDefaultRuleIds.push(...legacyDefault.rows.map((row) => row.id))
    for (const userId of allUserIds) {
      await pool.query(
        `INSERT INTO users (id, email, username, name, password_hash, role, permissions, is_active, is_admin, created_at, updated_at)
         VALUES ($1, $2, $1, 'org resolution shadow fixture', 'x', 'user', '[]'::jsonb, true, false, now(), now())
         ON CONFLICT (id) DO NOTHING`,
        [userId, `${userId}@org-resolution-shadow.test`],
      )
    }
    // Real RBAC admin row for the core admin reload route (RBAC_BYPASS only short-circuits the
    // plugin's own attendance:* helper).
    await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [adminUser])

    const membership = (userId: string, orgId: string, active = true) =>
      pool!.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [userId, orgId, active])
    await membership(userOff, 'default')
    await membership(userOne, orgX)
    await membership(userTwo, orgX)
    await membership(userTwo, orgY)
    await membership(userDeactivated, orgX)
    await membership(userDeactivated, orgY, false)
    await membership(userDefaultOnly, 'default')
    await membership(userClaim, orgX)
    for (const userId of [userLB, userST, userAbsent, userAbsentOff, userF]) await membership(userId, 'default')
    await membership(userSelector, orgX)
    await membership(userEqual, orgX)
    await membership(userP2, orgY)
  }, 180_000)

  afterAll(async () => {
    await removeSampleDelay()
    for (const table of NEW_TABLES) {
      await pool?.query(`ALTER TABLE IF EXISTS ${table}_aoi0_away RENAME TO ${table}`).catch(() => undefined)
    }
    await pool?.query(`DELETE FROM ${SAMPLES} WHERE user_id = ANY($1::text[])`, [allUserIds]).catch(() => undefined)
    for (const table of ['attendance_record_segments', 'attendance_record_calculations', 'attendance_records', 'attendance_events']) {
      await pool?.query(`DELETE FROM ${table} WHERE user_id = ANY($1::text[])`, [allUserIds]).catch(() => undefined)
    }
    await pool?.query('DELETE FROM user_orgs WHERE user_id = ANY($1::text[])', [allUserIds]).catch(() => undefined)
    await pool?.query('DELETE FROM user_roles WHERE user_id = $1', [adminUser]).catch(() => undefined)
    await pool?.query('DELETE FROM users WHERE id = ANY($1::text[])', [allUserIds]).catch(() => undefined)
    await pool?.query('DELETE FROM attendance_rules WHERE id = ANY($1::uuid[])', [...defaultRuleIds, ...seededLegacyDefaultRuleIds]).catch(() => undefined)
    await pool?.end()
    await server?.stop?.()
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }, 60_000)

  it('(a) every switch off: punch answers as before and no shadow table, old or new, gains a row; no recorder runs', async () => {
    const before = await tableRowCounts()
    const res = await punch(userOff)
    expect(res.status, res.raw.slice(0, 200)).toBe(200)
    expect(shadow.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])
    expect(await tableRowCounts()).toEqual(before)
  })

  it('switches the plugin to shadow mode via the admin reload API; one recorder runs', async () => {
    process.env[SHADOW_ENV_VAR] = 'shadow'
    const res = await reactivateAttendancePlugin()
    expect(res.status).toBe(200)
    expect(res.body?.runtime?.status).toBe('active')
    activeRecorder()
  })

  it('membership matrix: target_source and buckets for 0, 1, 2 memberships, a deactivated one, only default, and a claim', async () => {
    await settle()
    const before = await punchTotals()
    // Today's answer, unchanged by shadow mode. No case names an org, so the punch org is
    // getOrgId(req), which never reads the session claim and falls back to 'default'; the W4 write
    // boundary then requires an active membership in that org (requireActiveMembership in
    // src/attendance/w4c0-authorization.ts). Only the caller whose single membership is 'default'
    // writes; every other caller, the one with a claim included, is refused there. The shadow
    // observation runs before that refusal, so every case still leaves exactly one sample.
    const refused = { status: 403, code: 'ATTENDANCE_WRITE_NOT_AUTHORIZED' }
    const written = { status: 200, code: undefined }
    const cases: Array<[string, string, string | undefined, Record<string, string>, { status: number; code?: string }]> = [
      ['zero memberships', userNone, undefined, { target_source: 'none', membership_bucket: '0', non_shared_membership_bucket: '0' }, refused],
      ['one membership', userOne, undefined, { target_source: 'fallback', membership_bucket: '1', non_shared_membership_bucket: '1' }, refused],
      ['two memberships', userTwo, undefined, { target_source: 'none', membership_bucket: '2+', non_shared_membership_bucket: '2+' }, refused],
      ['one active + one deactivated', userDeactivated, undefined, { target_source: 'fallback', membership_bucket: '1', non_shared_membership_bucket: '1' }, refused],
      ["only 'default'", userDefaultOnly, undefined, { target_source: 'fallback', membership_bucket: '1', non_shared_membership_bucket: '0' }, written],
      ['claim', userClaim, orgX, { target_source: 'claim', membership_bucket: '1', non_shared_membership_bucket: '1' }, refused],
    ]
    for (const [label, userId, claim, , answer] of cases) {
      const res = await punch(userId, claim)
      const code = (res.body as { error?: { code?: string } } | undefined)?.error?.code
      expect({ status: res.status, code }, `${label}: ${res.raw.slice(0, 200)}`).toEqual(answer)
    }
    expect(await settle()).toEqual({ ok: true })
    for (const [label, userId, claim, expected] of cases) {
      const rows = await sampleRowsFor(userId)
      expect(rows, label).toHaveLength(1)
      expect(rows[0], label).toMatchObject(expected)
      expect(rows[0].categories, label).toMatchObject(claim
        ? { claim: 'present', selector: 'absent', legacy: 'different', proposed: 'pass' }
        : { claim: 'absent', selector: 'absent', legacy: 'no_claim', proposed: 'session_org_required' })
      expect(JSON.stringify(rows[0]), label).not.toContain(orgX)
      expect(JSON.stringify(rows[0]), label).not.toContain(orgY)
    }
    expect(delta(before, await punchTotals())).toEqual({ attempted: 6, started: 6, written: 6 })
    expect(await oldRowsFor(cases.map(([, userId]) => userId))).toBe(0)
  })

  it('(SEL) a claim with a selector naming a non-member org: legacy=rejected, proposed=not_found, answered as today', async () => {
    await settle()
    const before = await punchTotals()
    const res = await punch(userSelector, orgX, { orgId: orgY })
    expect({ status: res.status, code: res.body?.error?.code }, res.raw.slice(0, 200)).toEqual({ status: 403, code: 'ATTENDANCE_PUNCH_ORG_NOT_PERMITTED' })
    expect(await settle()).toEqual({ ok: true })
    expect(delta(before, await punchTotals())).toEqual({ attempted: 1, started: 1, written: 1 })
    const rows = await sampleRowsFor(userSelector)
    expect(rows).toHaveLength(1)
    expect(rows[0].categories).toEqual({
      claim: 'present', selector: 'mismatch', legacy: 'rejected', proposed: 'not_found', row: 'na', derivation: 'na', txn: 'na',
    })
    expect(JSON.stringify(rows[0])).not.toContain(orgX)
    expect(JSON.stringify(rows[0])).not.toContain(orgY)
  })

  it('(EQ) a claim equal to the org today\'s resolution picks is trivial: counted, no sample', async () => {
    await settle()
    const before = await punchTotals()
    const res = await punch(userEqual, orgX, { orgId: orgX })
    expect(res.status, res.raw.slice(0, 200)).toBe(200)
    expect(await settle()).toEqual({ ok: true })
    expect(delta(before, await punchTotals())).toEqual({ attempted: 1, trivial: 1 })
    expect(await sampleRowsFor(userEqual)).toHaveLength(0)
    expect((await pool!.query('SELECT org_id FROM attendance_records WHERE user_id = $1', [userEqual])).rows.map((row) => row.org_id)).toEqual([orgX])
  })

  it('(P2-1) blank body.orgId plus x-org-id equal to the claim: written under that org (ground truth) and trivial', async () => {
    await settle()
    const before = await punchTotals()
    const res = await punch(userP2, orgY, { orgId: '', xOrgIdHeader: orgY })
    expect(res.status, res.raw.slice(0, 200)).toBe(200)
    expect(await settle()).toEqual({ ok: true })
    // ground truth, independent of the shadow tables: the org the punch was actually written under
    expect((await pool!.query('SELECT org_id FROM attendance_records WHERE user_id = $1', [userP2])).rows.map((row) => row.org_id)).toEqual([orgY])
    expect(delta(before, await punchTotals())).toEqual({ attempted: 1, trivial: 1 })
    expect(await sampleRowsFor(userP2)).toHaveLength(0)
  })

  it('(LB) the punch response does not wait for the sample write; a beat meanwhile reports it in flight', async () => {
    await settle()
    const before = await punchTotals()
    const recorder = activeRecorder()
    const runRow = async () => (await pool!.query(
      `SELECT samples_in_flight::int AS n, samples_in_flight_keys AS keys, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS today
         FROM ${RUNS} WHERE run_id = $1`,
      [recorder.runId],
    )).rows[0]
    await installSampleDelay(userLB, 2)
    try {
      const res = await punch(userLB)
      expect(res.status).toBe(200)
      expect(recorder.snapshotForTesting().inFlight).toBe(1)
      expect(await sampleRowsFor(userLB)).toHaveLength(0)
      // a beat while the sample is held: started is durable, the sample is reported in flight
      expect(await recorder.flush()).toEqual({ ok: true })
      const during = await runRow()
      expect(during.n).toBe(1)
      expect(during.keys).toEqual([{ day: during.today, route_family: PUNCH, count: 1 }])
      const heldTotals = await punchTotals()
      expect(delta(before, heldTotals)).toEqual({ attempted: 1, started: 1 })
      const heldTally = shadow.tallyAttendanceSessionOrgShadowCountersV1(
        Object.entries(delta(before, heldTotals)).map(([outcome, count]) => ({ outcome, count })),
        shadow.inFlightOfAttendanceSessionOrgShadowRunsV1([{ samples_in_flight_keys: during.keys }], during.today, PUNCH),
      )
      expect(heldTally).toMatchObject({ started: 1, settled: 0, inFlight: 1, startedEqualsSettledPlusInFlight: true })
      await recorder.whenIdleForTesting()
      expect(await sampleRowsFor(userLB)).toHaveLength(1)
    } finally {
      await removeSampleDelay()
    }
    expect(await settle()).toEqual({ ok: true })
    const after = await runRow()
    expect(after.n).toBe(0)
    expect(after.keys).toEqual([])
    const settledDelta = delta(before, await punchTotals())
    expect(settledDelta).toEqual({ attempted: 1, started: 1, written: 1 })
    expect(shadow.tallyAttendanceSessionOrgShadowCountersV1(Object.entries(settledDelta).map(([outcome, count]) => ({ outcome, count })), 0))
      .toMatchObject({ started: 1, settled: 1, inFlight: 0, startedEqualsSettledPlusInFlight: true })
  })

  it('(ST) a sample statement stuck past the statement timeout is cancelled by PostgreSQL and counted as failed', async () => {
    expect(shadow.STATEMENT_TIMEOUT_MS).toBeLessThan(shadow.SAMPLE_WATCH_MS)
    await settle()
    const before = await punchTotals()
    await installSampleDelay(userST, Math.ceil(shadow.STATEMENT_TIMEOUT_MS / 1000) + 3)
    try {
      const started = Date.now()
      const res = await punch(userST)
      expect(res.status).toBe(200)
      await activeRecorder().whenIdleForTesting()
      expect(Date.now() - started).toBeLessThan(shadow.STATEMENT_TIMEOUT_MS + 3000)
    } finally {
      await removeSampleDelay()
    }
    await settle()
    expect(delta(before, await punchTotals())).toEqual({ attempted: 1, started: 1, failed: 1 })
    expect(await sampleRowsFor(userST)).toHaveLength(0)
  }, 30_000)

  it('with the new tables absent, activation succeeds in mode off (nothing reads them) and in shadow mode, and punch still answers', async () => {
    for (const table of NEW_TABLES) await pool!.query(`ALTER TABLE ${table} RENAME TO ${table}_aoi0_away`)
    try {
      process.env[SHADOW_ENV_VAR] = 'off'
      const off = await reactivateAttendancePlugin()
      expect(off.body?.runtime?.status).toBe('active')
      expect(shadow.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])
      expect((await punch(userAbsentOff)).status).toBe(200)

      process.env[SHADOW_ENV_VAR] = 'shadow'
      const res = await reactivateAttendancePlugin()
      expect(res.body?.runtime?.status).toBe('active')
      const punched = await punch(userAbsent)
      expect(punched.status).toBe(200)
      expect(await settle()).toEqual({ ok: false })
    } finally {
      process.env[SHADOW_ENV_VAR] = 'shadow'
      for (const table of NEW_TABLES) await pool!.query(`ALTER TABLE ${table}_aoi0_away RENAME TO ${table}`)
    }
    const res = await reactivateAttendancePlugin()
    expect(res.body?.runtime?.status).toBe('active')
    expect(await oldRowsFor([userAbsent, userAbsentOff])).toBe(0)
  })

  it('enforcement switch on while the build is not sealed: the reload fails closed without echoing a value', async () => {
    activeRecorder()
    process.env[ENFORCE_ENV_VAR] = 'true'
    const res = await reactivateAttendancePlugin()
    expect(res.status).toBe(200)
    expect(res.body?.runtime?.status).toBe('failed')
    const error = String(res.body?.runtime?.error ?? '')
    expect(error).toContain(ENFORCE_ENV_VAR)
    expect(error).not.toMatch(new RegExp(`${ENFORCE_ENV_VAR}\\s*=`))
  })

  it('(P3-1) the prior shadow activation\'s recorder was stopped before the refused reactivation threw', () => {
    expect(shadow.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])
  })

  it('(f) once activation failed closed, POST /api/attendance/punch is no longer mounted: 404 for a fresh user', async () => {
    const res = await punch(userF)
    expect(res.status).toBe(404)
  })

  it('an unsupported shadow value fails closed and is not echoed; restoring the switches brings the plugin back', async () => {
    delete process.env[ENFORCE_ENV_VAR]
    const sentinel = `zz-sentinel-${tag}`
    process.env[SHADOW_ENV_VAR] = sentinel
    const failed = await reactivateAttendancePlugin()
    expect(failed.body?.runtime?.status).toBe('failed')
    expect(String(failed.body?.runtime?.error ?? '')).toContain(SHADOW_ENV_VAR)
    expect(JSON.stringify(failed.body)).not.toContain(sentinel)
    process.env[SHADOW_ENV_VAR] = 'shadow'
    const restored = await reactivateAttendancePlugin()
    expect(restored.body?.runtime?.status).toBe('active')
  })
})
