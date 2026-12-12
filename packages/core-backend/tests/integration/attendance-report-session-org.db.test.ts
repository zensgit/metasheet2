import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as cleaningAuthority from '../../src/attendance/attendance-multitable-cleaning-authority'
import { getObjectFieldId, getObjectSheetId } from '../../src/multitable/provisioning'
import { attachOwnedPoolTerminationHandler } from '../helpers/scratch-database'
import {
  createP11ScratchDatabase, dropP11ScratchDatabase, migrateP11ScratchDatabase, p11MainPool,
} from '../helpers/settlement-coordination-inertness-harness'
import { createOnlinePunchDbFixture } from '../utils/attendance-online-punch-db'
import { seedAuthoritativePrior } from '../utils/attendance-record-calculation-prior'

// The W4 ledgers are append-only. Use the existing migrated-scratch lifecycle so the
// record writes and their outbox entries leave no state in the shared CI DB.
const scratch = vi.hoisted(() => {
  const shared = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
  if (!shared) throw new Error('ATTENDANCE_TEST_DATABASE_REQUIRED')
  const name = 'ms2_aoi2_' + process.pid.toString(36) + Math.random().toString(36).slice(2)
  const url = new URL(shared)
  url.pathname = '/' + name
  vi.stubEnv('DATABASE_URL', url.toString())
  vi.stubEnv('ATTENDANCE_TEST_DATABASE_URL', url.toString())
  return { shared, name, url: url.toString() }
})
const fixture = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const { pool } = fixture
const requireCjs = createRequire(import.meta.url)
const sessionOrg = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs') as {
  ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE: boolean
}
type Actor = { orgId: string; userId: string; token: string }
type Target = Actor & { recordId: string; calculationId: string; projectionId?: string; projectionVersion?: number }
const routes = [
  ['P32383', 'cleaning'], ['P32391', 'manual_edit'], ['P32524', 'recompute'], ['P32587', 'ops_retirement'],
] as const
type Kind = typeof routes[number][1]
let operator: Actor
let memberA: Actor
let memberB: Actor
let created = false
let workDayOffset = 0

async function member(orgId: string, authoritative = true): Promise<Actor> {
  const { userId } = await fixture.user(false)
  if (orgId !== fixture.orgId) {
    await pool.query('UPDATE user_orgs SET org_id = $2 WHERE user_id = $1 AND org_id = $3', [userId, orgId, fixture.orgId])
  }
  await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'attendance_admin')", [userId])
  await pool.query("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:admin'), ($1, 'multitable:write')", [userId])
  const minted = await fixture.request(`/api/auth/dev-token?userId=${userId}&tenantId=${orgId}&roles=viewer&perms=attendance:admin`, undefined, undefined, 'GET')
  expect(minted.status).toBe(200)
  expect(minted.body.payload.tenantId).toBe(orgId)
  if (orgId !== fixture.orgId) {
    await pool.query(`INSERT INTO attendance_rules
      (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
      VALUES ($1, $2, 'fixture', 'UTC', 1, '09:00', '18:00', '[0,1,2,3,4,5,6]'::jsonb, true)`, [randomUUID(), orgId])
  }
  const actor = { userId, orgId, token: minted.body.token }
  if (!authoritative) return actor
  await pool.query(`INSERT INTO attendance_calculation_rollout_state
    (org_id, state, engine_version, reason_code, actor_id, version, prior_state, scope)
    VALUES ($1, 'legacy', 'aoi2-test', 'TEST_FIXTURE', $2, 1, NULL, 'synthetic_staging')`, [orgId, userId])
  for (const state of ['shadow', 'eligible', 'authoritative']) {
    await pool.query(`UPDATE attendance_calculation_rollout_state SET state = $2, prior_state = state, version = version + 1
      WHERE org_id = $1`, [orgId, state])
  }
  return actor
}

async function seedRecord(actor: Actor, day: string) {
  const recordId = randomUUID()
  await pool.query(`INSERT INTO attendance_records
    (id, user_id, org_id, work_date, timezone, first_in_at, last_out_at,
     work_minutes, late_minutes, early_leave_minutes, status, is_workday)
    VALUES ($1, $2, $3, $4::date, 'UTC', $5, $6, 400, 15, 0, 'late', true)`,
  [recordId, actor.userId, actor.orgId, day, day + 'T01:10:00Z', day + 'T10:00:00Z'])
  return recordId
}

async function prepareTarget(actor: Actor, day: string, cleaning: boolean): Promise<Target> {
  const recordId = await seedRecord(actor, day)
  const { calculationId } = await seedAuthoritativePrior(pool, actor.orgId, actor.userId, recordId, day)
  if (!cleaning) return { ...actor, recordId, calculationId }

  const catalog = await fixture.request('/api/attendance/report-fields/sync', actor.token, { orgId: actor.orgId })
  expect(catalog.status, catalog.body.error?.code).toBe(200)
  const sync = await fixture.request('/api/attendance/report-records/sync', actor.token, {
    orgId: actor.orgId, userId: actor.userId, from: day, to: day,
  })
  expect(sync.status, sync.body.error?.code).toBe(200)
  expect(sync.body.data.degraded).not.toBe(true)
  const field = (code: string) => getObjectFieldId(actor.orgId + ':attendance', 'attendance_report_records', code)
  const projection = await pool.query<{ id: string; version: number }>(`UPDATE meta_records p
    SET data = p.data || $3::jsonb, version = version + 1
    FROM attendance_report_projection_anchors a
    WHERE p.id = a.projection_record_id AND a.canonical_record_id = $1 AND a.org_id = $2
    RETURNING p.id, p.version`, [recordId, actor.orgId, JSON.stringify({
    [field('cleaning_requested')]: true, [field('cleaning_reason')]: 'synthetic correction',
  })])
  expect(projection.rows).toHaveLength(1)
  return { ...actor, recordId, calculationId, projectionId: projection.rows[0].id, projectionVersion: projection.rows[0].version }
}

async function pair(kind: Kind) {
  const day = new Date(Date.now() - ++workDayOffset * 86_400_000).toISOString().slice(0, 10)
  return [await prepareTarget(memberA, day, kind === 'cleaning'), await prepareTarget(memberB, day, kind === 'cleaning')] as const
}

function apply(kind: Kind, target: Target, selector?: string) {
  const suffix = selector ? '?orgId=' + selector : ''
  const operationId = randomUUID()
  const expected = { expectedCalculationId: target.calculationId, expectedCalculationVersion: 1 }
  switch (kind) {
    case 'cleaning':
      return fixture.request(`/api/attendance/report-records/${target.projectionId}/cleaning-apply` + suffix, memberA.token,
        { expectedVersion: target.projectionVersion })
    case 'manual_edit':
      return fixture.request('/api/attendance/anomaly-result-edits' + suffix, memberA.token, {
        ...expected, recordId: target.recordId, targetStatus: 'normal', reason: 'synthetic correction', idempotencyKey: operationId,
      })
    case 'recompute':
      return fixture.request(`/api/attendance/records/${target.recordId}/recompute` + suffix, memberA.token,
        { ...expected, operationId, policy: 'frozen_prior' })
    case 'ops_retirement':
      return fixture.request(`/api/attendance/records/${target.recordId}/ops-retirement` + suffix, memberA.token,
        { ...expected, operationId, reason: 'synthetic retirement', ticket: 'fixture' })
  }
}

async function snapshot(target: Pick<Target, 'orgId' | 'recordId' | 'projectionId'>) {
  const rows = (sql: string, params: string[]) => pool.query(sql, params).then(result => result.rows)
  const id = [target.recordId]
  const org = [target.orgId]
  return {
    records: await rows('SELECT * FROM attendance_records WHERE org_id = $1 ORDER BY id', org),
    calculations: await rows('SELECT * FROM attendance_record_calculations WHERE attendance_record_id = $1 ORDER BY version', id),
    segments: await rows('SELECT * FROM attendance_record_segments WHERE record_id = $1 ORDER BY calculation_id, segment_index', id),
    edits: await rows('SELECT * FROM attendance_record_result_edits WHERE record_id = $1 ORDER BY id', id),
    operations: await rows('SELECT * FROM attendance_result_operations WHERE org_id = $1 ORDER BY entrypoint, operation_id', org),
    // The dispatcher may mark delivery asynchronously. The business event identity and payload are immutable.
    events: await rows('SELECT id, org_id, entrypoint, operation_id, event_kind, payload FROM attendance_result_event_outbox WHERE org_id = $1 ORDER BY id', org),
    projections: await rows('SELECT * FROM meta_records WHERE id = $1', [target.projectionId ?? 'unused']),
    anchors: await rows('SELECT * FROM attendance_report_projection_anchors WHERE canonical_record_id = $1', id),
  }
}

async function expectApplied(kind: Kind, target: Target) {
  const entrypoint = kind === 'cleaning' ? 'manual_edit' : kind
  const state = await snapshot(target)
  expect(state.calculations).toHaveLength(2)
  const calculation = state.calculations[1]
  expect(calculation).toMatchObject({ org_id: target.orgId, attendance_record_id: target.recordId, version: 2 })
  const operations = state.operations.filter(row => row.resolved_record_id === target.recordId)
  expect(operations).toEqual([expect.objectContaining({ org_id: target.orgId, entrypoint, actor_id: memberA.userId, state: 'completed' })])
  expect(state.events.filter(row => row.operation_id === operations[0].operation_id)).toEqual([
    expect.objectContaining({ org_id: target.orgId, entrypoint }),
  ])
  expect(state.records.find(row => row.id === target.recordId)).toMatchObject({
    org_id: target.orgId, current_calculation_id: calculation.id,
    ...(kind === 'ops_retirement' ? { visibility_reason: 'operator_retirement' } : {}),
    ...(entrypoint === 'manual_edit' ? { status: 'normal' } : {}),
  })
  if (entrypoint === 'manual_edit') expect(state.edits).toEqual([expect.objectContaining({ org_id: target.orgId })])
  if (kind === 'cleaning') {
    expect(state.projections).toEqual([expect.objectContaining({
      version: target.projectionVersion! + 1,
      data: expect.objectContaining({
        [getObjectFieldId(target.orgId + ':attendance', 'attendance_report_records', 'cleaning_requested')]: false,
      }),
    })])
  }
}

async function activate(enforce: boolean) {
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
  const result = await fixture.request('/api/admin/plugins/plugin-attendance/enable', operator.token)
  expect(result.status).toBe(200)
  expect(result.body.runtime.status).toBe('active')
}

describe('AOI-2 record writes through HTTP and PostgreSQL', () => {
  beforeAll(async () => {
    await createP11ScratchDatabase(scratch.shared, scratch.name)
    created = true
    await migrateP11ScratchDatabase(scratch.url)
    expect(sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'off')
    operator = { ...await fixture.start(), orgId: fixture.orgId }
    await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING", [operator.userId])
    memberA = await member(fixture.orgId)
    memberB = await member('ab' + randomUUID().slice(2))
    vi.stubEnv('ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED', [memberA.orgId, memberB.orgId].join(','))
    await fixture.configure(operator.token, {
      attendanceMultitableCleaningPolicy: { enabled: true },
      attendanceResultEditPolicy: { enabled: true, notifyAffectedEmployee: false },
    })
  }, 420_000)

  afterAll(async () => {
    const handler = attachOwnedPoolTerminationHandler(p11MainPool())
    try {
      await fixture.stop()
    } finally {
      try {
        if (created) await dropP11ScratchDatabase(scratch.shared, scratch.name, 'aoi2-report-session-org')
      } finally {
        handler.detach()
        sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
        vi.unstubAllEnvs()
      }
    }
  }, 60_000)

  it.each(routes)('%s %s scopes the write and gives foreign ids the missing-row response', async (_id, kind) => {
    const [own, foreign] = await pair(kind)
    const before = [await snapshot(own), await snapshot(foreign)]
    const mismatch = await apply(kind, foreign, foreign.orgId)
    expect(mismatch.status).toBe(404)
    expect(mismatch.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'Organization not found' } })
    expect([await snapshot(own), await snapshot(foreign)]).toEqual(before)

    const absent = await apply(kind, { ...own, recordId: randomUUID(), projectionId: 'rec_' + randomUUID() })
    expect(absent.status).toBe(kind === 'cleaning' ? 503 : 404)
    expect(absent.body.error.code).toBe(kind === 'cleaning' ? 'ATTENDANCE_CLEANING_UNAVAILABLE' : 'ATTENDANCE_RECORD_NOT_FOUND')
    const crossOrg = await apply(kind, foreign)
    expect({ status: crossOrg.status, body: crossOrg.body }).toEqual({ status: absent.status, body: absent.body })
    expect([await snapshot(own), await snapshot(foreign)]).toEqual(before)

    const readSeed = vi.spyOn(cleaningAuthority, 'readAttendanceCleaningSourceSeed')
    try {
      const success = await apply(kind, own)
      expect(success.status, success.body.error?.code).toBe(200)
      if (kind === 'cleaning') {
        expect(success.body.data.cleaningState).toBe('consumed')
        expect(readSeed.mock.calls.map(([, input]) => input.orgId)).toEqual([own.orgId, own.orgId])
      }
      await expectApplied(kind, own)
      expect(await snapshot(foreign)).toEqual(before[1])
    } finally {
      readSeed.mockRestore()
    }
  }, 60_000)

  it('P32524 refuses a mixed-case UUID session org without changing either spelling', async () => {
    // The lowercase spelling is a separate, W4-authoritative org. Give the actor
    // membership in both so a case-folded lookup would pass the membership check.
    const actor = await member('A' + memberB.orgId.slice(1), false)
    await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [actor.userId, memberB.orgId])
    const day = new Date(Date.now() - ++workDayOffset * 86_400_000).toISOString().slice(0, 10)
    const own = await prepareTarget(actor, day, false)
    const folded = await prepareTarget(memberB, day, false)
    const before = [await snapshot(own), await snapshot(folded)]

    const operationId = randomUUID()
    // Observe SQL on the real driver so a write followed by rollback also fails the test.
    const queries = vi.spyOn(Client.prototype, 'query')
    try {
      const result = await fixture.request(`/api/attendance/records/${own.recordId}/recompute`, actor.token, {
        policy: 'frozen_prior', operationId, expectedCalculationId: own.calculationId, expectedCalculationVersion: 1,
      })
      expect(result.status).toBe(422)
      const code = 'W4C3C_RECORD_ORG_OUTSIDE_W4_DOMAIN'
      expect(result.body).toEqual({ ok: false, error: { code, message: code } })

      const statements = queries.mock.calls.map(([input]: readonly unknown[]) => typeof input === 'string' ? input
        : input && typeof input === 'object' && 'text' in input && typeof input.text === 'string' ? input.text : '')
      expect(statements.some(sql => /\bFROM attendance_records r\b/.test(sql))).toBe(true)
      const resultDml = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+attendance_(?:records|record_calculations|record_segments|record_result_edits|result_operations|result_event_outbox)\b/i
      expect(statements.filter(sql => resultDml.test(sql))).toEqual([])
    } finally {
      queries.mockRestore()
    }
    const operation = await pool.query('SELECT operation_id FROM attendance_result_operations WHERE operation_id = $1', [operationId])
    expect(operation.rows).toEqual([])
    expect([await snapshot(own), await snapshot(folded)]).toEqual(before)
  }, 60_000)

  it('P32391 legacy posture without an operation UUID checks the actor in the resolved org', async () => {
    const actor = await member(randomUUID(), false)
    const other = await member(randomUUID(), false)
    const day = new Date().toISOString().slice(0, 10)
    const own = { ...actor, recordId: await seedRecord(actor, day) }
    const foreign = { ...other, recordId: await seedRecord(other, day) }
    const edit = (id: string, orgId?: string) => fixture.request('/api/attendance/anomaly-result-edits', actor.token, {
      ...(orgId ? { orgId } : {}), recordId: id, targetStatus: 'normal', reason: 'synthetic correction',
      // Exercise the null-operation branch. The UUID-shaped key in the route matrix takes the W4 path.
      idempotencyKey: 'edit-' + randomUUID(),
    })
    const untouched = await snapshot(foreign)
    const applied = await edit(own.recordId)
    expect(applied.status, applied.body.error?.code).toBe(200)
    expect(applied.body.data.edit.orgId).toBe(actor.orgId)
    const after = await snapshot(own)
    expect(after.records).toEqual([expect.objectContaining({ org_id: actor.orgId, status: 'normal' })])
    expect(after.edits).toEqual([expect.objectContaining({ org_id: actor.orgId, record_id: own.recordId })])
    expect([after.calculations, after.operations, after.events]).toEqual([[], [], []])
    expect((await edit(foreign.recordId, other.orgId)).status).toBe(404)
    expect(await snapshot(foreign)).toEqual(untouched)

    try {
      await activate(false)
      const denied = await edit(foreign.recordId, other.orgId)
      expect(denied.status).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
      expect(await snapshot(foreign)).toEqual(untouched)
      await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [actor.userId, other.orgId])
      const selected = await edit(foreign.recordId, other.orgId)
      expect(selected.status, selected.body.error?.code).toBe(200)
      const legacy = await snapshot(foreign)
      expect(legacy.records).toEqual([expect.objectContaining({ org_id: other.orgId, status: 'normal' })])
      expect(legacy.edits).toEqual([expect.objectContaining({ org_id: other.orgId, record_id: foreign.recordId })])
      expect([legacy.calculations, legacy.operations, legacy.events]).toEqual([[], [], []])
      expect(await snapshot(own)).toEqual(after)
    } finally {
      await activate(true)
    }
  }, 60_000)

  it('P52128 syncs a member into A and writes the foreign name only with enforcement off', async () => {
    const own = await fixture.user(false)
    const ownName = 'Org A Member'
    const foreignName = 'Org B Member'
    await pool.query('UPDATE users SET name = $2 WHERE id = $1', [own.userId, ownName])
    await pool.query('UPDATE users SET name = $2 WHERE id = $1', [memberB.userId, foreignName])

    const sync = (userId: string) => fixture.request('/api/attendance/report-period-summaries/sync', memberA.token, {
      orgId: memberA.orgId, userId, from: '2026-01-05', to: '2026-01-05',
    })
    const projectId = memberA.orgId + ':attendance'
    const objectId = 'attendance_report_period_summaries'
    const sheetId = getObjectSheetId(projectId, objectId)
    const userField = getObjectFieldId(projectId, objectId, 'user_id')
    const nameField = getObjectFieldId(projectId, objectId, 'employee_name')
    const readSheet = async () => (await pool.query<{ data: Record<string, unknown>; version: number }>(
      'SELECT data, version FROM meta_records WHERE sheet_id = $1 ORDER BY id', [sheetId],
    )).rows

    const accepted = await sync(own.userId)
    expect(accepted.status, accepted.body.error?.code).toBe(200)
    expect(accepted.body.data).toMatchObject({ synced: 1, created: 1, failed: 0 })
    const before = await readSheet()
    expect(before).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({ [userField]: own.userId, [nameField]: ownName }),
    }))

    const foreign = await sync(memberB.userId)
    const absent = await sync(randomUUID())
    expect(foreign.status).toBe(200)
    expect(foreign.body.data).toMatchObject({ synced: 0, created: 0, failedUsers: [] })
    expect(foreign.raw).not.toContain(foreignName)
    expect({ status: foreign.status, raw: foreign.raw }).toEqual({ status: absent.status, raw: absent.raw })
    const after = await readSheet()
    expect(after).toEqual(before)
    expect(after.some(row => row.data[userField] === memberB.userId)).toBe(false)
    expect(JSON.stringify(after)).not.toContain(foreignName)

    try {
      await activate(false)
      const legacy = await sync(memberB.userId)
      expect(legacy.status, legacy.body.error?.code).toBe(200)
      expect(legacy.body.data).toMatchObject({ synced: 1, created: 1, failed: 0 })
      expect(await readSheet()).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ [userField]: memberB.userId, [nameField]: foreignName }),
      }))
    } finally {
      await activate(true)
    }
  }, 60_000)

  it('P51877/P51936 filter stored period-job targets when the page runs', async () => {
    // A fresh org gives this case its own sheet, including when the direct-sync case ran first.
    const admin = await member(randomUUID(), false)
    const foreignName = 'Org B Queued Member'
    await pool.query('UPDATE users SET name = $2 WHERE id = $1', [memberB.userId, foreignName])
    const route = '/api/attendance/report-sync-jobs'
    const createJob = async (targetId: string) => {
      const userSelection = { userIds: [targetId] }
      const created = await fixture.request(route, admin.token, {
        orgId: admin.orgId, kind: 'period_summaries', mode: 'manual_step', userSelection,
        periodSource: { from: '2026-01-06', to: '2026-01-06' },
      })
      expect(created.status, created.body.error?.code).toBe(201)
      expect(created.body.data).toMatchObject({ orgId: admin.orgId, status: 'queued', userSelection })
      return { id: created.body.data.id as string, userSelection }
    }
    const runPage = async (job: Awaited<ReturnType<typeof createJob>>) => {
      const result = await fixture.request(`${route}/${job.id}/run-next-page`, admin.token, { orgId: admin.orgId })
      expect(result.status, result.body.error?.code).toBe(200)
      expect(result.body.data.job).toMatchObject({ ...job, orgId: admin.orgId, status: 'completed', error: null })
      return result
    }
    const projectId = admin.orgId + ':attendance'
    const objectId = 'attendance_report_period_summaries'
    const sheetId = getObjectSheetId(projectId, objectId)
    const userField = getObjectFieldId(projectId, objectId, 'user_id')
    const nameField = getObjectFieldId(projectId, objectId, 'employee_name')
    const readSheet = async () => (await pool.query<{ data: Record<string, unknown> }>(
      'SELECT data FROM meta_records WHERE sheet_id = $1 ORDER BY id', [sheetId],
    )).rows

    try {
      await activate(false)
      const foreignJob = await createJob(memberB.userId)
      const missingJob = await createJob(randomUUID())
      await activate(true)
      const foreign = await runPage(foreignJob)
      const missing = await runPage(missingJob)
      expect(foreign.body.data.pageResult).toMatchObject({ usersScanned: 0, synced: 0, created: 0, failedUsers: [] })
      expect(foreign.raw).not.toContain(foreignName)
      const emptyPage = JSON.stringify(foreign.body.data.pageResult)
      expect(foreign.raw).toContain('"pageResult":' + emptyPage)
      expect(missing.raw).toContain('"pageResult":' + emptyPage)

      // Compare the entire wire body, substituting only independently generated job identity,
      // the submitted selector and timestamps. Cursor, totals, lastResult and pageResult stay in the comparison.
      const job = foreign.body.data.job
      const other = missing.body.data.job
      const expectedJob = {
        ...job, ...missingJob,
        createdAt: other.createdAt, startedAt: other.startedAt, finishedAt: other.finishedAt, updatedAt: other.updatedAt,
      }
      expect(missing.raw).toBe(foreign.raw.replace(JSON.stringify(job), JSON.stringify(expectedJob)))
      expect(await readSheet()).toEqual([])

      const memberPage = await runPage(await createJob(admin.userId))
      expect(memberPage.body.data.pageResult).toMatchObject({ usersScanned: 1, created: 1, failed: 0 })
      expect(await readSheet()).toEqual([{ data: expect.objectContaining({ [userField]: admin.userId }) }])

      await activate(false)
      const legacy = await runPage(await createJob(memberB.userId))
      expect(legacy.body.data.pageResult).toMatchObject({ usersScanned: 1, created: 1, failed: 0 })
      expect(await readSheet()).toContainEqual({
        data: expect.objectContaining({ [userField]: memberB.userId, [nameField]: foreignName }),
      })
    } finally {
      await activate(true)
    }
  }, 60_000)

  describe('switch off after reactivation', () => {
    beforeAll(async () => {
      await activate(false)
      // W4 still independently requires membership in the legacy request-selected org.
      await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [memberA.userId, memberB.orgId])
    })
    it.each(routes)('%s %s writes to the request-selected org with a different session claim', async (_id, kind) => {
      const [session, selected] = await pair(kind)
      const before = await snapshot(session)
      const success = await apply(kind, selected, selected.orgId)
      expect(success.status, success.body.error?.code).toBe(200)
      await expectApplied(kind, selected)
      expect(await snapshot(session)).toEqual(before)
    }, 60_000)
  })
})
