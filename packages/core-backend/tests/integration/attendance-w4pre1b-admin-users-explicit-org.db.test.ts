import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import net from 'net'
import http from 'http'
import { Pool } from 'pg'
import { buildAttendanceTimezoneRuntimeOrgLockKeyV1 } from '../../src/attendance/attendance-timezone-runtime-locks'
import type { MetaSheetServer } from '../../src/index'
import { query, transaction } from '../../src/db/pg'

/**
 * W4-PRE-1b item D (F6) — `POST /api/admin/users` accepts an independent explicit
 * `attendanceOrgId` body param, unconditionally sufficient (no `attendanceGroupId`/
 * `defaultShiftId` required) to onboard `user_orgs` membership. Closes the exact circular
 * dependency owner named (admin-users.ts:3172 previously resolved an org ONLY when a group/shift
 * id was ALSO submitted, so a brand-new org's first member could never complete step① — you
 * needed a group/shift to get an org, and a group/shift needs an org).
 *
 * The dev token exercises the route grant. The birth command independently checks the actor's
 * current platform administrator role inside the write transaction.
 */
async function canListenOnEphemeralPort(): Promise<boolean> {
  return await new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(0, '127.0.0.1', () => s.close(() => resolve(true)))
  })
}

interface HttpResponse {
  status: number
  body: { ok?: boolean; error?: { code?: string; message?: string }; data?: Record<string, unknown> } & Record<string, unknown>
}

function requestJson(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const req = http.request(
      { method: options.method || 'GET', hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, headers: options.headers },
      (res) => {
        let data = ''
        res.on('data', (chunk) => (data += chunk))
        res.on('end', () => {
          let body: unknown
          try {
            body = data ? JSON.parse(data) : {}
          } catch {
            body = {}
          }
          resolve({ status: res.statusCode || 0, body: body as HttpResponse['body'] })
        })
      },
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

const dbUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
const describeIfDatabase = dbUrl ? describe : describe.skip

const TS = Date.now()
const NS = `w4pre1badminorg${TS}`

describeIfDatabase('W4-PRE-1b item D (F6) — POST /api/admin/users explicit attendanceOrgId (real DB, real endpoint)', () => {
  let server: MetaSheetServer | undefined
  let baseUrl = ''
  let adminToken = ''
  const platformActorId = `${NS}-platform-admin`
  const claimOnlyActorId = `${NS}-claim-only`
  const requestedEmails = new Set<string>()
  const freshOrg = `${NS}-fresh-org`
  const groupDerivedOrg = `${NS}-group-org`
  const conflictOrg = `${NS}-conflict-org`
  const prefixOrg = `${NS}-prefix-org`

  async function devToken(userId: string, tenantId?: string): Promise<string> {
    const params = new URLSearchParams({ userId, roles: 'admin', perms: '*:*' })
    if (tenantId) params.set('tenantId', tenantId)
    const res = await requestJson(`${baseUrl}/api/auth/dev-token?${params}`)
    const { token, payload } = res.body as { token?: string; payload?: { tenantId?: string } }
    expect(payload?.tenantId).toBe(tenantId)
    if (!token) throw new Error('dev-token issuance failed')
    return token
  }

  async function createUser(
    body: Record<string, unknown>,
    token = adminToken,
    selectors: { queryOrgId?: string; headerOrgId?: string; headerTenantId?: string } = {},
  ): Promise<HttpResponse> {
    if (typeof body.email === 'string') requestedEmails.add(body.email)
    const url = new URL('/api/admin/users', baseUrl)
    if (selectors.queryOrgId) url.searchParams.set('orgId', selectors.queryOrgId)
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    if (selectors.headerOrgId) headers['x-org-id'] = selectors.headerOrgId
    if (selectors.headerTenantId) headers['x-tenant-id'] = selectors.headerTenantId
    return requestJson(url.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
  }

  async function membershipRow(userId: string, orgId: string): Promise<{ is_active: boolean } | undefined> {
    const rows = await query<{ is_active: boolean }>(`SELECT is_active FROM user_orgs WHERE user_id = $1 AND org_id = $2`, [userId, orgId])
    return rows.rows[0]
  }

  async function attendanceScaffoldCounts(orgId: string): Promise<{ groups: number; shifts: number }> {
    const [groups, shifts] = await Promise.all([
      query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM attendance_groups WHERE org_id = $1`, [orgId]),
      query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM attendance_shifts WHERE org_id = $1`, [orgId]),
    ])
    return { groups: Number(groups.rows[0]?.count ?? 0), shifts: Number(shifts.rows[0]?.count ?? 0) }
  }

  beforeAll(async () => {
    if (!(await canListenOnEphemeralPort())) throw new Error('F6 test requires an available loopback port')
    if (!dbUrl) throw new Error('DATABASE_URL / ATTENDANCE_TEST_DATABASE_URL is required')
    process.env.DATABASE_URL = dbUrl

    // `freshOrg` is genuinely new-to-ATTENDANCE (zero attendance_groups/attendance_shifts rows —
    // asserted explicitly in the F6 test below, not just implied by NS-scoped uniqueness) but
    // already carries a `directory_integrations` anchor (local provider) — the SHIPPED reading of
    // the owner's item-D ask ("支持显式 attendanceOrgId（不依赖考勤组/班次）⇒ canonical surface
    // 变为真无条件"): validate-can-fail against `directory_integrations`, not auto-vivify from
    // client input (see PR body deviation #1 for the alternate reading, requested for owner
    // ruling). This is what "fresh-org" means in F6: fresh to the OLD group/shift-derivation
    // circular dependency, not unanchored at the directory layer.
    await query(
      `INSERT INTO directory_integrations (org_id, name, corp_id, provider, status)
       VALUES ($1, $2, $3, 'local', 'active')`,
      [freshOrg, `${NS}-fresh-int`, `local:${freshOrg}`],
    )
    await query(
      `INSERT INTO directory_integrations (org_id, name, corp_id, provider, status)
       VALUES ($1, $2, $3, 'local', 'active')`,
      [conflictOrg, `${NS}-conflict-int`, `local:${conflictOrg}`],
    )

    const { MetaSheetServer } = await import('../../src/index')
    server = new MetaSheetServer({ port: 0, host: '127.0.0.1', pluginDirs: [] })
    await server.start()
    const address = server.getAddress()
    if (!address || typeof address === 'string') throw new Error('server did not expose a TCP address')
    baseUrl = `http://127.0.0.1:${address.port}`
    await query(
      `INSERT INTO users (id, username, name, password_hash, role, is_active, activation_status)
       VALUES ($1, $1, 'Synthetic attendance administrator', 'unused', 'admin', TRUE, 'activated')`,
      [platformActorId],
    )
    adminToken = await devToken(platformActorId)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    // A failure after the birth transaction commits need not return the new user's ID.
    const users = await query<{ id: string }>('SELECT id FROM users WHERE email = ANY($1::text[])', [[...requestedEmails]])
    const ids = users.rows.map(row => row.id)
    if (ids.length) {
      await query('DELETE FROM attendance_shift_assignments WHERE user_id = ANY($1::text[])', [ids])
      await query('DELETE FROM attendance_group_members WHERE user_id = ANY($1::text[])', [ids])
      await query('DELETE FROM user_orgs WHERE user_id = ANY($1::text[])', [ids])
      await query('DELETE FROM user_invites WHERE user_id = ANY($1::text[])', [ids])
      await query("DELETE FROM audit_logs WHERE resource_type = 'user' AND resource_id = ANY($1::text[])", [ids])
      await query('DELETE FROM users WHERE id = ANY($1::text[])', [ids])
      await query('DELETE FROM subject_authorization_versions WHERE subject_id = ANY($1::text[])', [ids])
    }
    requestedEmails.clear()
  })

  afterAll(async () => {
    await query(`DELETE FROM directory_integrations WHERE org_id = ANY($1::text[])`, [[freshOrg, groupDerivedOrg, conflictOrg]])
    await query('DELETE FROM user_sessions WHERE user_id = ANY($1::text[])', [[platformActorId, claimOnlyActorId]])
    await query('DELETE FROM users WHERE id = $1', [platformActorId])
    await query('DELETE FROM subject_authorization_versions WHERE subject_id = ANY($1::text[])', [[platformActorId, claimOnlyActorId]])
    if (server) await server.stop()
  })

  it('refuses a token with an admin claim when the actor has no database authority', async () => {
    const email = `${NS}-refused@example.test`
    const res = await createUser({ name: 'Refused', email, attendanceOrgId: freshOrg }, await devToken(claimOnlyActorId))
    expect(res.status).toBe(403)
    expect(res.body.error?.code).toBe('FORBIDDEN')
    expect((await query('SELECT id FROM users WHERE email = $1', [email])).rows).toEqual([])
  })

  it('fresh-org explicit attendanceOrgId with ZERO attendanceGroupId/defaultShiftId creates active membership (falsifies the old circular dependency)', async () => {
    // Self-verify the "fresh" claim (#4526 review) rather than relying solely on NS-scoped
    // uniqueness: freshOrg has zero attendance_groups/attendance_shifts BEFORE the call.
    expect(await attendanceScaffoldCounts(freshOrg)).toEqual({ groups: 0, shifts: 0 })

    const res = await createUser({
      name: 'F6 Fresh',
      email: `${NS}-fresh@example.test`,
      attendanceOrgId: freshOrg,
    })
    expect(res.status).toBe(200)
    const userId = (res.body?.data as { user?: { id?: string } } | undefined)?.user?.id
    expect(userId).toBeTruthy()
    expect(await membershipRow(userId!, freshOrg)).toEqual({ is_active: true })

    // ...and stays zero AFTER: the explicit-org path must not silently scaffold an attendance
    // group/shift as a side effect of onboarding.
    expect(await attendanceScaffoldCounts(freshOrg)).toEqual({ groups: 0, shifts: 0 })
  })

  it('unknown attendanceOrgId (no directory_integrations anchor) → 404 ATTENDANCE_ORG_NOT_FOUND', async () => {
    const res = await createUser({
      name: 'F6 Unknown Org',
      email: `${NS}-unknown@example.test`,
      attendanceOrgId: `${NS}-org-that-does-not-exist`,
    })
    expect(res.status).toBe(404)
    expect(res.body?.error?.code).toBe('ATTENDANCE_ORG_NOT_FOUND')
  })

  it('malformed attendanceOrgId (non-string) → 400 INVALID_ATTENDANCE_ORG_ID', async () => {
    const res = await createUser({
      name: 'F6 Bad Org',
      email: `${NS}-badorg@example.test`,
      attendanceOrgId: 12345,
    })
    expect(res.status).toBe(400)
    expect(res.body?.error?.code).toBe('INVALID_ATTENDANCE_ORG_ID')
  })

  it('backward compat: group/shift-derived path (no attendanceOrgId) is unchanged', async () => {
    const res = await createUser({
      name: 'F6 Legacy Path',
      email: `${NS}-legacy@example.test`,
    })
    expect(res.status).toBe(200)
    // No attendanceGroupId/defaultShiftId AND no attendanceOrgId submitted → attendanceOrgId
    // resolution never triggers (matches pre-W4-PRE-1b-item-D behavior byte-for-byte).
    expect(res.body?.data && (res.body.data as { attendanceOnboarding?: unknown }).attendanceOnboarding).toBeNull()
  })

  it('returns a retryable conflict under the org prefix and commits one onboarding on resubmission after release', async () => {
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    const orgId = prefixOrg
    const email = NS + '-prefix@example.test'
    await query(
      `INSERT INTO directory_integrations (org_id, name, corp_id, provider, status)
       VALUES ($1, $2, $3, 'local', 'active')`,
      [orgId, NS + '-prefix-integration', 'local:' + orgId],
    )
    const group = await query<{ id: string }>(
      "INSERT INTO attendance_groups (org_id,name,timezone) VALUES ($1,$2,'UTC') RETURNING id",
      [orgId, NS + '-prefix-group'],
    )
    const groupId = group.rows[0].id
    const body = { name: 'Prefix onboarding', email, orgId, attendanceOrgId: orgId, attendanceGroupId: groupId }
    const lockKey = buildAttendanceTimezoneRuntimeOrgLockKeyV1(orgId)
    const blockerPool = new Pool({ connectionString: dbUrl, max: 1 })
    const blocker = await blockerPool.connect()
    const holderPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid

    async function holderLock() {
      return (await query<{ mode: string }>(
        `SELECT mode FROM pg_locks
          WHERE pid = $1 AND granted AND locktype = 'advisory'
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND classid = ((hashtextextended($2,0) >> 32) & 4294967295)::oid
            AND objid = (hashtextextended($2,0) & 4294967295)::oid AND objsubid = 1`,
        [holderPid, lockKey],
      )).rows
    }
    async function effectRows() {
      return (await query(
        `SELECT ARRAY(SELECT id::text FROM users WHERE email = $1) AS users,
                ARRAY(SELECT kind || ':' || user_id::text FROM user_login_aliases WHERE normalized_value = $1) AS aliases,
                ARRAY(SELECT user_id::text FROM user_orgs WHERE org_id = $2) AS memberships,
                ARRAY(SELECT user_id::text FROM attendance_group_members WHERE group_id = $3) AS members`,
        [email, orgId, groupId],
      )).rows
    }

    const empty = [{ users: [], aliases: [], memberships: [], members: [] }]
    let pending: Promise<HttpResponse> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      expect(await effectRows()).toEqual(empty)
      await blocker.query('BEGIN')
      await blocker.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))', [lockKey])
      expect(await holderLock()).toEqual([{ mode: 'ShareLock' }])

      pending = createUser(body)
      const busy = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Onboarding did not respond while the org lock was held')), 10_000)
        }),
      ])
      expect(busy).toEqual({
        status: 409,
        body: {
          ok: false,
          error: {
            code: 'AUTHORIZATION_INPUT_BUSY',
            message: 'Authorization inputs are busy; retry this change.',
            details: { retryable: true },
          },
        },
      })
      expect(await holderLock()).toEqual([{ mode: 'ShareLock' }])
      expect(await effectRows()).toEqual(empty)

      await blocker.query('COMMIT')
      expect(await holderLock()).toEqual([])
      const created = await createUser(body)
      expect(created.status).toBe(200)
      const userId = (created.body.data as { user: { id: string } }).user.id
      expect(typeof userId).toBe('string')
      expect(await effectRows()).toEqual([{ users: [userId], aliases: ['email:' + userId], memberships: [userId], members: [userId] }])
      expect(await membershipRow(userId, orgId)).toEqual({ is_active: true })
    } finally {
      clearTimeout(deadline)
      await blocker.query('ROLLBACK')
      blocker.release()
      await blockerPool.end()
      if (pending) await pending
      await query('DELETE FROM attendance_group_members WHERE group_id=$1', [groupId])
      await query('DELETE FROM attendance_groups WHERE id=$1', [groupId])
      await query('DELETE FROM directory_integrations WHERE org_id=$1', [orgId])
    }
  }, 20_000)

  it('explicit attendanceOrgId conflicting with the group/shift-derived org → 400 ATTENDANCE_ORG_CONFLICT', async () => {
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    // Seed a real attendance_group under `groupDerivedOrg` so resolveAttendanceOnboardingOrgId's
    // derivation path has something concrete to disagree with `conflictOrg` about. orgId is
    // supplied via body.orgId (resolveAttendanceOnboardingOrgId's own precedence chain).
    const groupId = (
      await query<{ id: string }>(
        `INSERT INTO attendance_groups (org_id, name, timezone, created_at, updated_at)
         VALUES ($1, 'F6 Conflict Group', 'UTC', NOW(), NOW()) RETURNING id`,
        [groupDerivedOrg],
      )
    ).rows[0].id
    try {
      const res = await createUser({
        name: 'F6 Conflict',
        email: `${NS}-conflict@example.test`,
        orgId: groupDerivedOrg,
        attendanceGroupId: groupId,
        attendanceOrgId: conflictOrg,
      })
      expect(res.status).toBe(400)
      expect(res.body?.error?.code).toBe('ATTENDANCE_ORG_CONFLICT')
    } finally {
      await query(`DELETE FROM attendance_groups WHERE id = $1`, [groupId])
    }
  })

  describe('AOI-9 attendance onboarding through the mounted admin endpoint', () => {
    const sessionOrg = freshOrg
    const otherOrg = conflictOrg
    const email = `${NS}-aoi9@example.test`
    const account = { email, name: 'Synthetic AOI-9 user' }
    const groupIds: string[] = []
    const shiftIds: string[] = []
    let sessionToken: string
    let otherOrgToken: string

    beforeAll(async () => {
      await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [platformActorId, sessionOrg])
      sessionToken = await devToken(platformActorId, sessionOrg)
      otherOrgToken = await devToken(platformActorId, otherOrg)
    })
    beforeEach(() => {
      vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
      vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    })
    afterEach(async () => {
      // Member and assignment foreign keys cascade even if a failed request did not leave a user.
      await query('DELETE FROM attendance_groups WHERE id = ANY($1::uuid[])', [groupIds])
      await query('DELETE FROM attendance_shifts WHERE id = ANY($1::uuid[])', [shiftIds])
      groupIds.length = 0
      shiftIds.length = 0
    })
    afterAll(async () => {
      await query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [platformActorId, sessionOrg])
    })

    async function group(orgId: string): Promise<string> {
      const id = randomUUID()
      groupIds.push(id)
      await query('INSERT INTO attendance_groups (id, org_id, name) VALUES ($1, $2, $3)', [id, orgId, `${NS}-group`])
      return id
    }

    async function shift(orgId: string): Promise<string> {
      const id = randomUUID()
      shiftIds.push(id)
      await query('INSERT INTO attendance_shifts (id, org_id, name) VALUES ($1, $2, $3)', [id, orgId, `${NS}-shift`])
      return id
    }

    async function expectCreated(res: HttpResponse, orgId: string | null, groupId?: string, shiftId?: string) {
      expect(res.status, res.body.error?.code).toBe(200)
      const userId = (res.body.data?.user as { id: string }).id
      expect((await query('SELECT id FROM users WHERE email = $1', [email])).rows).toEqual([{ id: userId }])
      expect((await query('SELECT org_id, is_active FROM user_orgs WHERE user_id = $1', [userId])).rows)
        .toEqual(orgId ? [{ org_id: orgId, is_active: true }] : [])
      expect((await query('SELECT org_id, group_id FROM attendance_group_members WHERE user_id = $1', [userId])).rows)
        .toEqual(groupId ? [{ org_id: orgId, group_id: groupId }] : [])
      expect((await query('SELECT org_id, shift_id FROM attendance_shift_assignments WHERE user_id = $1', [userId])).rows)
        .toEqual(shiftId ? [{ org_id: orgId, shift_id: shiftId }] : [])
    }

    async function expectRejected(res: HttpResponse, status: number, code: string) {
      expect(res.status).toBe(status)
      expect(res.body).toEqual({ ok: false, error: { code, message: expect.any(String) } })
      expect((await query('SELECT id FROM users WHERE email = $1', [email])).rows).toEqual([])
      expect((await query('SELECT user_id FROM user_login_aliases WHERE normalized_value = $1', [email])).rows).toEqual([])
      expect((await query(
        'SELECT user_id FROM user_orgs WHERE org_id = ANY($1::text[]) AND user_id <> $2',
        [[sessionOrg, otherOrg], platformActorId],
      )).rows).toEqual([])
      expect((await query('SELECT id FROM attendance_group_members WHERE group_id = ANY($1::uuid[])', [groupIds])).rows).toEqual([])
      expect((await query('SELECT id FROM attendance_shift_assignments WHERE shift_id = ANY($1::uuid[])', [shiftIds])).rows).toEqual([])
    }

    it.each([false, true])('writes the user, membership, group member and shift assignment with the session organization (explicit attendance org = %s)', async explicit => {
      const attendanceGroupId = await group(sessionOrg)
      const defaultShiftId = await shift(sessionOrg)
      const res = await createUser({
        ...account, attendanceGroupId, defaultShiftId, ...(explicit ? { attendanceOrgId: sessionOrg } : {}),
      }, sessionToken)
      await expectCreated(res, sessionOrg, attendanceGroupId, defaultShiftId)
    })

    it.each(['body.orgId', 'query.orgId', 'x-org-id'])('ignores a foreign %s with a session group', async selector => {
      const attendanceGroupId = await group(sessionOrg)
      const res = await createUser({
        ...account, attendanceGroupId, ...(selector === 'body.orgId' ? { orgId: otherOrg } : {}),
      }, sessionToken, {
        queryOrgId: selector === 'query.orgId' ? otherOrg : undefined,
        headerOrgId: selector === 'x-org-id' ? otherOrg : undefined,
      })
      await expectCreated(res, sessionOrg, attendanceGroupId)
    })

    it.each([false, true])('refuses a tenantless admin with a group (explicit attendance org = %s)', async explicit => {
      const attendanceGroupId = await group(sessionOrg)
      const res = await createUser({
        ...account, attendanceGroupId, orgId: sessionOrg, ...(explicit ? { attendanceOrgId: sessionOrg } : {}),
      }, adminToken)
      await expectRejected(res, 403, 'SESSION_ORG_REQUIRED')
    })

    it('refuses a tenantless admin before looking up an unknown explicit attendance org', async () => {
      const attendanceGroupId = await group(sessionOrg)
      const res = await createUser({ ...account, attendanceGroupId, attendanceOrgId: `${NS}-unknown` }, adminToken)
      await expectRejected(res, 403, 'SESSION_ORG_REQUIRED')
    })

    it('refuses a tenantless admin even when x-tenant-id names the group organization', async () => {
      const attendanceGroupId = await group(sessionOrg)
      const res = await createUser({ ...account, attendanceGroupId }, adminToken, { headerTenantId: sessionOrg })
      await expectRejected(res, 403, 'SESSION_ORG_REQUIRED')
    })

    it.each(['absent', 'inactive'])('refuses a claimed organization where the admin membership is %s', async membership => {
      const attendanceGroupId = await group(otherOrg)
      const inactive = membership === 'inactive'
      try {
        if (inactive) {
          await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, false)', [platformActorId, otherOrg])
        }
        expect(await membershipRow(platformActorId, otherOrg)).toEqual(inactive ? { is_active: false } : undefined)
        const res = await createUser({ ...account, attendanceGroupId }, otherOrgToken)
        await expectRejected(res, 403, 'SESSION_ORG_REQUIRED')
      } finally {
        if (inactive) {
          await query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [platformActorId, otherOrg])
        }
      }
    })

    it('refuses a known explicit organization different from the session org with a group', async () => {
      const attendanceGroupId = await group(otherOrg)
      const res = await createUser({ ...account, attendanceOrgId: otherOrg, attendanceGroupId }, sessionToken)
      await expectRejected(res, 400, 'ATTENDANCE_ORG_CONFLICT')
    })

    it('checks an explicit organization exists before checking conflict with the session org', async () => {
      const attendanceGroupId = await group(sessionOrg)
      const res = await createUser({ ...account, attendanceOrgId: `${NS}-unknown`, attendanceGroupId }, sessionToken)
      await expectRejected(res, 404, 'ATTENDANCE_ORG_NOT_FOUND')
    })

    it('refuses a group belonging to another organization', async () => {
      const attendanceGroupId = await group(otherOrg)
      const res = await createUser({ ...account, orgId: otherOrg, attendanceGroupId }, sessionToken)
      await expectRejected(res, 404, 'ATTENDANCE_GROUP_NOT_FOUND')
    })

    it('refuses a shift belonging to another organization when only a shift is supplied', async () => {
      const defaultShiftId = await shift(otherOrg)
      const res = await createUser({ ...account, orgId: otherOrg, defaultShiftId }, sessionToken)
      await expectRejected(res, 404, 'DEFAULT_SHIFT_NOT_FOUND')
    })

    it('refuses a foreign shift even when the group belongs to the session organization', async () => {
      const attendanceGroupId = await group(sessionOrg)
      const defaultShiftId = await shift(otherOrg)
      const res = await createUser({ ...account, attendanceGroupId, defaultShiftId }, sessionToken)
      await expectRejected(res, 404, 'DEFAULT_SHIFT_NOT_FOUND')
    })

    it.each(['true', 'false'])('grants explicit membership in another org without a group or shift (enforce = %s)', async mode => {
      vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode)
      const res = await createUser({ ...account, attendanceOrgId: otherOrg }, sessionToken)
      await expectCreated(res, otherOrg)
    })

    it('creates an account without attendance inputs for a tenantless admin', async () => {
      const res = await createUser(account, adminToken)
      await expectCreated(res, null)
      expect(res.body.data?.attendanceOnboarding).toBeNull()
    })

    it.each(['body.orgId', 'default'])('preserves the %s org source with enforcement off', async source => {
      vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
      const orgId = source === 'body.orgId' ? otherOrg : 'default'
      const attendanceGroupId = await group(orgId)
      const res = await createUser({
        ...account, attendanceGroupId, ...(source === 'body.orgId' ? { orgId } : {}),
      }, sessionToken)
      await expectCreated(res, orgId, attendanceGroupId)
    })
  })
})
