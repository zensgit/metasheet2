import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import { down, up } from '../../src/db/migrations/zzzz20261222150000_create_attendance_display_timezones'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) {
  throw new Error('ATTENDANCE_TIMEZONE_WRITE_ROUTES_REAL_DATABASE_REQUIRED')
}

describe('attendance timezone policy admin writes (real HTTP/PostgreSQL)', () => {
  const live = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
  let actor: Awaited<ReturnType<typeof live.user>>
  let subject: Awaited<ReturnType<typeof live.user>>
  const policyRoute = '/api/attendance/timezone-policy'
  const createRoute = () => policyRoute + '/employees/' + subject.userId
  const send = (route: string, body: Record<string, unknown>, method = 'POST', token = actor.token) =>
    live.request(route, token, body, method)
  async function state() {
    const values = [live.orgId]
    return {
      policy: (await live.pool.query('SELECT enabled,version FROM attendance_timezone_policies WHERE org_id=$1', values)).rows,
      overrides: (await live.pool.query('SELECT id,user_id,timezone,version,effective_from,effective_to FROM attendance_employee_timezone_overrides WHERE org_id=$1 ORDER BY id', values)).rows,
      audit: (await live.pool.query('SELECT id,action,reference_id,version FROM attendance_timezone_policy_audit WHERE org_id=$1 ORDER BY id', values)).rows,
    }
  }
  const current = async () => (await state()).policy[0] ?? { enabled: false, version: 0 }
  const zero = { events: 0, records: 0, requests: 0, operations: 0 }
  beforeAll(async () => {
    punchClock.setOnlinePunchInstantForTests('2026-01-06T20:00:00.000Z')
    actor = await live.start()
    subject = await live.user(false)
    expect(process.env.RBAC_BYPASS).toBe('false')
    expect(process.env.RBAC_TOKEN_TRUST).toBe('false')
  }, 180_000)
  afterAll(async () => { await live.stop() }, 60_000)

  it.each(['policy', 'create', 'close'])('refuses reader configuration write %s before source or audit mutation', async kind => {
    const before = await state()
    const route = kind === 'policy' ? policyRoute : createRoute() + (kind === 'close' ? '/' + randomUUID() + '/close' : '')
    const body = kind === 'policy' ? { enabled: true, expectedVersion: 0 }
      : kind === 'create' ? { timezone: 'Asia/Singapore', effectiveFrom: '2026-01-08T00:00:00Z', effectiveTo: null, expectedPolicyVersion: 0 }
        : { endAt: '2026-01-09T00:00:00Z', expectedVersion: 1 }
    const response = await send(route, body, kind === 'policy' ? 'PUT' : 'POST', subject.token)
    expect({ status: response.status, body: response.body }).toEqual({
      status: 403, body: { ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } },
    })
    expect(await state()).toEqual(before)
  })
  it('enables through actual transaction authorization and source guards at the expected revision', async () => {
    const old = await current()
    const response = await send(policyRoute, { enabled: true, expectedVersion: old.version }, 'PUT')
    expect({ status: response.status, body: response.body }).toEqual({
      status: 200, body: { ok: true, data: { enabled: true, version: old.version + 1 } },
    })
    expect((await state()).audit.map(row => ({ action: row.action, version: row.version }))).toEqual([{ action: 'policy_set', version: 1 }])
    expect(await live.counts(subject.userId)).toEqual(zero)
  })
  it('rejects stale policy CAS without changing configuration or audit', async () => {
    const before = await state()
    const response = await send(policyRoute, { enabled: false, expectedVersion: 0 }, 'PUT')
    expect({ status: response.status, body: response.body }).toEqual({
      status: 409, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_CONFIG_CHANGED' } },
    })
    expect(await state()).toEqual(before)
  })
  it('creates and closes a future employee interval with exact UTC provenance and close CAS', async () => {
    const created = await send(createRoute(), { timezone: 'Asia/Singapore', effectiveFrom: '2026-01-08T09:00:00+08:00',
      effectiveTo: null, expectedPolicyVersion: (await current()).version })
    const referenceId = created.body.data?.referenceId as string
    expect(typeof referenceId).toBe('string')
    const expected = { orgId: live.orgId, userId: subject.userId, referenceId, timezone: 'Asia/Singapore',
      version: 1, effectiveFrom: '2026-01-08T01:00:00.000Z', effectiveTo: null }
    expect({ status: created.status, body: created.body }).toEqual({ status: 201, body: { ok: true, data: expected } })
    const close = createRoute() + '/' + referenceId + '/close'
    const closed = await send(close, { endAt: '2026-01-09T09:00:00+08:00', expectedVersion: 1 })
    expect({ status: closed.status, body: closed.body }).toEqual({
      status: 200, body: { ok: true, data: { ...expected, version: 2, effectiveTo: '2026-01-09T01:00:00.000Z' } },
    })
    const before = await state()
    expect((await send(close, { endAt: '2026-01-09T00:00:00Z', expectedVersion: 1 })).status).toBe(409)
    expect(await state()).toEqual(before)
    expect((await state()).audit.map(row => row.action).sort()).toEqual(['override_closed', 'override_created', 'policy_set'])
  })
  it('refuses a foreign employee write without changing source or audit', async () => {
    const foreign = await live.user(false)
    await live.pool.query('UPDATE user_orgs SET org_id=$1 WHERE user_id=$2 AND org_id=$3', [randomUUID(), foreign.userId, live.orgId])
    const before = await state()
    const response = await send(policyRoute + '/employees/' + foreign.userId, { timezone: 'Asia/Tokyo',
      effectiveFrom: '2026-01-10T00:00:00Z', effectiveTo: null, expectedPolicyVersion: (await current()).version })
    expect({ status: response.status, body: response.body }).toEqual({
      status: 403, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_MEMBER_REQUIRED' } },
    })
    expect(await state()).toEqual(before)
  })
  it('rejects enablement without default and permits guarded OFF recovery', async () => {
    await live.pool.query('UPDATE attendance_rules SET is_default=false WHERE org_id=$1 AND is_default=true', [live.orgId])
    try {
      const before = await state()
      const old = await current()
      const refused = await send(policyRoute, { enabled: true, expectedVersion: old.version }, 'PUT')
      expect({ status: refused.status, body: refused.body }).toEqual({
        status: 422, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' } },
      })
      expect(await state()).toEqual(before)
      const disabled = await send(policyRoute, { enabled: false, expectedVersion: old.version }, 'PUT')
      expect({ status: disabled.status, body: disabled.body }).toEqual({
        status: 200, body: { ok: true, data: { enabled: false, version: old.version + 1 } },
      })
      expect((await state()).overrides).toEqual(before.overrides)
      expect(await live.counts(subject.userId)).toEqual(zero)
    } finally {
      await live.pool.query('UPDATE attendance_rules SET is_default=true WHERE org_id=$1', [live.orgId])
    }
  })
  it('preserves started published no-punch context, rolls back conflict audit, and allows the same edit after shift end', async () => {
    // The default is a rest day: its ordinary shift cannot mask this published-source guard.
    await live.pool.query("UPDATE attendance_rules SET working_days='[]'::jsonb WHERE org_id=$1 AND is_default=true", [live.orgId])
    const shiftId = randomUUID()
    await live.pool.query('INSERT INTO attendance_shifts(id,org_id,name,timezone,work_start_time,work_end_time,is_overnight,working_days) '
      + "VALUES($1,$2,'config synthetic','UTC','09:00','18:00',false,'[0,1,2,3,4,5,6]'::jsonb)", [shiftId, live.orgId])
    await live.pool.query('INSERT INTO attendance_shift_assignments(id,org_id,user_id,shift_id,start_date,end_date,is_active,publish_status) '
      + "VALUES($1,$2,$3,$4,'2026-01-07','2026-01-07',true,'published')", [randomUUID(), live.orgId, subject.userId, shiftId])
    punchClock.setOnlinePunchInstantForTests('2026-01-07T10:00:00.000Z')
    const before = await state()
    const old = await current()
    expect(await live.counts(subject.userId)).toEqual(zero)
    const response = await send(policyRoute, { enabled: !old.enabled, expectedVersion: old.version }, 'PUT')
    expect({ status: response.status, body: response.body }).toEqual({
      status: 409, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT' } },
    })
    expect(await state()).toEqual(before)
    punchClock.setOnlinePunchInstantForTests('2026-01-07T20:00:00.000Z')
    const later = await send(policyRoute, { enabled: !old.enabled, expectedVersion: old.version }, 'PUT')
    expect({ status: later.status, body: later.body }).toEqual({
      status: 200, body: { ok: true, data: { enabled: !old.enabled, version: old.version + 1 } },
    })
  })

  describe('additional display timezones of a company', () => {
    const route = '/api/attendance/display-timezones'
    const outcome = ({ status, body }: { status: number, body: unknown }) => ({ status, body })
    const read = async (token: string, query = '') => outcome(await live.request(route + query, token, undefined, 'GET'))
    const save = async (token: string, timezones: string[], expectedVersion: number, query = '') =>
      outcome(await live.request(route + query, token, { timezones, expectedVersion }, 'PUT'))
    const listed = (timezones: string[], version: number) => ({ status: 200, body: { ok: true, data: { timezones, version } } })
    const refused = (status: number, code: string) => ({ status, body: { ok: false, error: { code } } })
    const stored = async (orgId: string) => (await live.pool.query(
      'SELECT timezones,version,updated_by FROM attendance_display_timezones WHERE org_id=$1', [orgId])).rows

    // The administrator holds the attendance grant only and is not a platform administrator.
    async function company(timezone?: string) {
      const orgId = randomUUID()
      const admin = await live.user(true, orgId)
      await live.pool.query('UPDATE users SET is_admin=false WHERE id=$1', [admin.userId])
      if (timezone) {
        const rule = await live.request('/api/attendance/rules/default', admin.token,
          { orgId, timezone, workStartTime: '09:00', workEndTime: '18:00', workingDays: [1, 2, 3, 4, 5] }, 'PUT')
        expect(rule.status, rule.body.error?.code).toBe(200)
      }
      return { orgId, ...admin }
    }

    it('keeps the order and counts versions for a New York company, and clears the list without deleting the row', async () => {
      const newYork = await company('America/New_York')
      expect(await read(newYork.token)).toEqual(listed([], 0))
      expect(await save(newYork.token, ['Europe/London', 'Asia/Kolkata'], 0)).toEqual(listed(['Europe/London', 'Asia/Kolkata'], 1))
      expect(await save(newYork.token, ['Asia/Kolkata', 'Australia/Sydney', 'Europe/London'], 1))
        .toEqual(listed(['Asia/Kolkata', 'Australia/Sydney', 'Europe/London'], 2))
      expect(await read(newYork.token)).toEqual(listed(['Asia/Kolkata', 'Australia/Sydney', 'Europe/London'], 2))
      expect(await save(newYork.token, [], 2)).toEqual(listed([], 3))
      expect(await read(newYork.token)).toEqual(listed([], 3))
      expect(await stored(newYork.orgId)).toEqual([{ timezones: [], version: 3, updated_by: newYork.userId }])
    })
    it('compares with the saved timezone of the own company only', async () => {
      const newYork = await company('America/New_York')
      const shanghai = await company('Asia/Shanghai')
      const withoutRule = await company()
      expect(await save(newYork.token, ['Europe/London', 'America/New_York'], 0))
        .toEqual(refused(422, 'ATTENDANCE_DISPLAY_TIMEZONES_COMPANY_ZONE'))
      expect(await save(shanghai.token, ['Asia/Shanghai'], 0)).toEqual(refused(422, 'ATTENDANCE_DISPLAY_TIMEZONES_COMPANY_ZONE'))
      expect([...await stored(newYork.orgId), ...await stored(shanghai.orgId)]).toEqual([])
      expect(await save(newYork.token, ['Asia/Shanghai'], 0)).toEqual(listed(['Asia/Shanghai'], 1))
      expect(await save(shanghai.token, ['America/New_York'], 0)).toEqual(listed(['America/New_York'], 1))
      expect(await save(withoutRule.token, ['America/New_York'], 0)).toEqual(listed(['America/New_York'], 1))
      expect(await read(shanghai.token)).toEqual(listed(['America/New_York'], 1))
    })
    it('refuses a stale save, and one of two first saves also when they meet at the write', async () => {
      const lisbon = await company('Europe/Lisbon')
      const stale = refused(409, 'ATTENDANCE_TIMEZONE_CONFIG_CHANGED')
      expect(await save(lisbon.token, ['Asia/Tokyo'], 5)).toEqual(stale)
      expect(await stored(lisbon.orgId)).toEqual([])
      const both = await Promise.all([['Asia/Tokyo'], ['Asia/Dubai']].map(timezones => save(lisbon.token, timezones, 0)))
      expect(both.map(({ status }) => status).sort()).toEqual([200, 409])
      expect(both.filter(({ status }) => status === 409)).toEqual([stale])
      const kept = await stored(lisbon.orgId)
      expect(kept).toHaveLength(1)
      expect(both).toContainEqual(listed(kept[0].timezones, 1))
      expect(await save(lisbon.token, ['Asia/Tokyo'], 0)).toEqual(stale)
      expect(await stored(lisbon.orgId)).toEqual(kept)

      // Hold the other write open, so this save has already read "no row" / the old version.
      for (const [target, version] of [[await company('America/New_York'), 0], [lisbon, 1]] as const) {
        const other = await live.pool.connect()
        try {
          await other.query('BEGIN')
          await other.query(`INSERT INTO attendance_display_timezones(org_id,timezones,updated_by) VALUES($1,'{Asia/Seoul}','other-admin')
            ON CONFLICT (org_id) DO UPDATE SET timezones=EXCLUDED.timezones,version=attendance_display_timezones.version+1,updated_by=EXCLUDED.updated_by`, [target.orgId])
          const late = save(target.token, ['Europe/London'], version)
          await vi.waitFor(async () => {
            const waiting = await live.pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
              AND wait_event_type='Lock' AND query LIKE 'INSERT INTO attendance_display_timezones (%'`)
            expect(waiting.rowCount).toBe(1)
          }, { timeout: 20_000, interval: 50 })
          await other.query('COMMIT')
          expect(await late).toEqual(stale)
        } finally {
          await other.query('ROLLBACK')
          other.release()
        }
        expect(await stored(target.orgId)).toEqual([{ timezones: ['Asia/Seoul'], version: version + 1, updated_by: 'other-admin' }])
      }
    })
    it('refuses readers, foreign organizations and revoked members, with the permission gate bypassed too', async () => {
      const newYork = await company('America/New_York')
      expect((await save(newYork.token, ['Europe/London'], 0)).status).toBe(200)
      const kept = await stored(newYork.orgId)
      const both = async (token: string, query = '') => [await read(token, query), await save(token, ['Asia/Tokyo'], 1, query)]
      const twice = (value: unknown) => [value, value]
      // The token claims attendance:admin; the database grants only attendance:read.
      const reader = await live.user(false, newYork.orgId)
      const forbidden = (message: string) => twice({ status: 403, body: { ok: false, error: { code: 'FORBIDDEN', message } } })
      expect(await both(reader.token)).toEqual(forbidden('Insufficient permissions'))
      const foreign = await company('Asia/Shanghai')
      expect(await both(foreign.token, '?orgId=' + newYork.orgId)).toEqual(twice(expect.objectContaining({ status: 404 })))
      expect(await read(foreign.token)).toEqual(listed([], 0))
      process.env.RBAC_BYPASS = 'true'
      try {
        expect(await both(reader.token)).toEqual(twice(refused(403, 'ATTENDANCE_TIMEZONE_FORBIDDEN')))
      } finally {
        process.env.RBAC_BYPASS = 'false'
      }
      await live.pool.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1', [newYork.userId])
      expect(await both(newYork.token)).toEqual(forbidden('Authenticated organization not found'))
      expect(await stored(newYork.orgId)).toEqual(kept)
    })
    it('changes no rule, timezone policy, audit row or attendance setting', async () => {
      const newYork = await company('America/New_York')
      // xmin also shows an UPDATE that leaves the values as they were.
      const inputs = async () => (await live.pool.query(`SELECT
        (SELECT jsonb_agg(to_jsonb(r) || jsonb_build_object('xmin', r.xmin::text) ORDER BY r.id) FROM attendance_rules r) AS rules,
        (SELECT jsonb_agg(to_jsonb(p) || jsonb_build_object('xmin', p.xmin::text) ORDER BY p.org_id) FROM attendance_timezone_policies p) AS policies,
        (SELECT count(*)::int FROM attendance_timezone_policy_audit) AS audit,
        (SELECT jsonb_agg(c.value::text || c.xmin::text) FROM system_configs c WHERE c.key = 'attendance.settings') AS settings`)).rows
      const before = await inputs()
      expect(before[0].rules.some((rule: { org_id: string, timezone: string }) =>
        rule.org_id === newYork.orgId && rule.timezone === 'America/New_York')).toBe(true)
      expect((await save(newYork.token, ['Europe/London', 'Asia/Kolkata'], 0)).status).toBe(200)
      expect((await save(newYork.token, [], 1)).status).toBe(200)
      expect(await inputs()).toEqual(before)
    })
    it('says that the feature is not enabled while its table is missing', async () => {
      const newYork = await company('America/New_York')
      await live.pool.query('ALTER TABLE attendance_display_timezones RENAME TO attendance_write_test_unavailable_display')
      try {
        expect(await read(newYork.token)).toEqual(refused(503, 'DB_NOT_READY'))
        expect(await save(newYork.token, ['Europe/London'], 0)).toEqual(refused(503, 'DB_NOT_READY'))
      } finally {
        await live.pool.query('ALTER TABLE attendance_write_test_unavailable_display RENAME TO attendance_display_timezones')
      }
      expect(await read(newYork.token)).toEqual(listed([], 0))
    })
    it('rolls the migration back with a saved list and applies it again', async () => {
      const newYork = await company('America/New_York')
      expect((await save(newYork.token, ['Europe/London'], 0)).status).toBe(200)
      const client = await live.pool.connect()
      const transaction = { query: client.query.bind(client), release: () => {} }
      const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: { connect: async () => transaction, end: async () => {} } as never }) })
      const present = async () => (await client.query("SELECT to_regclass('attendance_display_timezones') IS NOT NULL AS present")).rows[0].present
      try {
        await client.query('BEGIN')
        await down(db)
        expect(await present()).toBe(false)
        await down(db)
        await up(db)
        await up(db)
        expect(await present()).toBe(true)
        expect((await client.query('SELECT 1 FROM attendance_display_timezones')).rowCount).toBe(0)
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
      expect(await read(newYork.token)).toEqual(listed(['Europe/London'], 1))
    })
    it.each([
      ['a blank organization', "(' ', '{}', 1, 'admin')"],
      ['four timezones', "('check-org', '{a,b,c,d}', 1, 'admin')"],
      ['a missing timezone in the list', "('check-org', '{Europe/London,NULL}', 1, 'admin')"],
      ['version zero', "('check-org', '{}', 0, 'admin')"],
      ['a blank administrator', "('check-org', '{}', 1, ' ')"],
    ])('has a table that refuses %s', async (_name, values) => {
      await expect(live.pool.query('INSERT INTO attendance_display_timezones(org_id,timezones,version,updated_by) VALUES' + values))
        .rejects.toMatchObject({ code: '23514' })
    })
  })
})
