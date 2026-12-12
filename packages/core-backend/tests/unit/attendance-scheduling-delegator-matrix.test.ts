import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { routes } from '../utils/attendance-scheduling-session-org-matrix'
import {
  actors, captureDeepApplyTraces, captureDelegatorOutcomes, GLOBAL_MARKER, granted, keys, ORG_A, orgCases, outcome,
  startDelegatorHarness, TARGET,
} from '../utils/attendance-scheduling-delegator-matrix'

type Outcome = ReturnType<typeof outcome>
const fixture: { base: string; deepApply: Record<string, string>; rows: Record<string, number>; outcomes: Outcome[] } =
  JSON.parse(readFileSync(resolve(__dirname, '../fixtures/attendance/scheduling-delegator-aoi3a.json'), 'utf8'))
const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
function base(key: string) { return fixture.outcomes[fixture.rows[key]] }

describe('AOI-3b delegated scopes × selectors × claims', () => {
  let off: Record<string, Outcome>
  let on: Record<string, Outcome>
  beforeAll(async () => {
    off = await captureDelegatorOutcomes('off', pluginDir)
    on = await captureDelegatorOutcomes('enforce', pluginDir)
  })

  it('replays all 816 baseline decisions and effects from the AOI-3a commit', () => {
    expect(fixture.base).toBe('2676436b57ef45f8403d0594362aba569325d975')
    expect(Object.keys(off)).toHaveLength(12 * 4 * 4 * 4 + 3 * 4 * 4)
    expect(Object.keys(off).sort()).toEqual(Object.keys(fixture.rows).sort())
    for (const [key, result] of Object.entries(off)) expect(result, key).toEqual(base(key))
  })

  it('P49502 keeps the full base SQL, binds, events and response on eight deep off-mode paths', async () => {
    expect(await captureDeepApplyTraces(pluginDir)).toEqual(fixture.deepApply)
  })

  it.each(routes)('$id retains the admin gate across all four actor, selector and claim states', ({ id }) => {
    for (const actor of actors) for (const claim of keys) for (const selector of keys) {
      const key = [id, actor, claim, selector].join('/')
      const result = on[key]
      if (actor !== 'admin') {
        expect(result, key).toMatchObject({ status: 403, code: 'FORBIDDEN', actorOrgs: [], targetOrgs: [], matchOrgs: [], writes: [], events: [] })
      } else if (!orgCases[claim]?.trim()) {
        expect(result, key).toMatchObject({ status: 403, code: 'SESSION_ORG_REQUIRED', writes: [], events: [] })
      } else if (orgCases[selector]?.trim() && orgCases[selector] !== orgCases[claim]) {
        expect(result, key).toMatchObject({ status: 404, code: 'NOT_FOUND', writes: [], events: [] })
      } else {
        // Same effective org under old routing when the selector names the claim.
        expect(result, key).toEqual(base([id, actor, claim, claim].join('/')))
      }
    }
  })

  it('P49502 rechecks both the dispatch target and actor scope in the claim org if admin authority is revoked mid-request', () => {
    for (const actor of actors.filter(a => a !== 'admin')) for (const claim of keys) for (const selector of keys) {
      const key = ['P49502', actor, claim, selector, 'recheck'].join('/')
      const result = on[key]
      const org = orgCases[claim]?.trim()
      const selected = orgCases[selector]?.trim()
      if (!org || (selected && org !== selected)) {
        expect(result, key).toMatchObject({ status: org ? 404 : 403, code: org ? 'NOT_FOUND' : 'SESSION_ORG_REQUIRED', actorOrgs: [], targetOrgs: [] })
      } else {
        expect(result.actorOrgs, key).toEqual([org])
        expect(result.targetOrgs, key).toEqual([org])
        if (granted(actor, org)) {
          expect(result, key).toMatchObject({ status: 200, code: null, matchOrgs: [org, org], skipped: [{ reason: 'already_scheduled' }] })
        } else {
          expect(result, key).toMatchObject({ status: 403, code: 'SCHEDULER_SCOPE_FORBIDDEN', matchOrgs: [] })
        }
      }
      expect(result.writes, key).toEqual([])
      expect(result.events, key).toEqual([])
    }
  })
})

describe('AOI-3b auto-shift matching and compliance', () => {
  let harness: Awaited<ReturnType<typeof startDelegatorHarness>>
  beforeAll(async () => { harness = await startDelegatorHarness('enforce', pluginDir) })
  afterAll(async () => { await harness.close() })

  it.each([
    { label: 'preview', route: 'P49435', actor: 'admin', revokeAfterGate: false, transactions: [false] },
    { label: 'admin apply', route: 'P49502', actor: 'admin', revokeAfterGate: false, transactions: [true] },
    { label: 'delegated dispatch and apply', route: 'P49502', actor: 'scope-a', revokeAfterGate: true, transactions: [false, true] },
  ] as const)('$label uses the expected active membership SQL', async ({ route, actor, revokeAfterGate, transactions }) => {
    const result = await harness.invoke(route, actor, 'absent', 'matching', { revokeAfterGate })
    const readSql = 'SELECT uo.user_id FROM user_orgs uo JOIN users u ON u.id = uo.user_id'
      + ' WHERE uo.org_id = $1 AND uo.user_id = ANY($2::text[]) AND uo.is_active = true AND u.is_active = true'
    expect(result.status).toBe(200)
    expect(result.calls.filter(call => call.inTransaction !== undefined).map(call => ({
      ...call,
      sql: call.sql.trim().replace(/\s+/g, ' '),
    }))).toEqual(transactions.map(inTransaction => ({
      inTransaction,
      sql: inTransaction ? readSql + ' FOR SHARE OF uo, u' : readSql,
      binds: [ORG_A, [TARGET]],
    })))
  })

  it.each(['P49435', 'P49502'])('%s returns the same bytes for foreign and missing targets and persists neither', async id => {
    const foreign = await harness.invoke(id, 'admin', 'absent', 'matching', { targetOnlyInB: true })
    const missing = await harness.invoke(id, 'admin', 'absent', 'matching', { missingUser: true })
    expect(foreign.status).toBe(200)
    expect(foreign.status).toBe(missing.status)
    expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(missing.body))
    expect(foreign.body.data).toMatchObject({ skipped: [{ userId: TARGET, reason: 'not_scheduled_shift_group' }] })
    for (const result of [foreign, missing]) {
      expect(result.calls.filter(c => /\b(INSERT|UPDATE|DELETE)\b/.test(c.sql))).toEqual([])
      expect(result.events).toEqual([])
      expect(outcome(result).matchOrgs).toEqual([])
      expect(result.calls.some(c => c.sql.includes('FROM users WHERE id = ANY'))).toBe(false)
    }
  })

  it.each(['P49435', 'P49502'])('%s cannot match with punches from another org even when the user has a local group', async id => {
    const result = await harness.invoke(id, 'admin', 'absent', 'matching', { punchesOnlyInB: true })
    expect(result.body.data).toMatchObject({ skipped: [{ userId: TARGET, reason: 'no_punch' }] })
    expect(result.calls.filter(c => c.sql.includes('FROM attendance_events')).map(c => c.binds)).toEqual([[ORG_A, TARGET, '2026-12-02']])
    expect(outcome(result).writes).toEqual([])
    expect(result.events).toEqual([])
  })

  it.each(['P49435', 'P49502'])('%s ignores stale local groups, punches and producer replay for a transferred user', async id => {
    const missing = await harness.invoke(id, 'admin', 'absent', 'matching', { missingUser: true })
    for (const replay of [true, false]) {
      const stale = await harness.invoke(id, 'admin', 'absent', 'matching', { targetOnlyInB: true, staleEvidence: true, replay })
      expect(stale.status).toBe(200)
      expect(JSON.stringify(stale.body)).toBe(JSON.stringify(missing.body))
      expect(stale.calls.some(c => c.sql.includes('producer_key = $4'))).toBe(false)
      expect(outcome(stale).writes).toEqual([])
      expect(stale.events).toEqual([])
    }
  })

  it.each(['P49435', 'P49502'])('%s cannot use another org’s group for an active member of both orgs', async id => {
    const result = await harness.invoke(id, 'admin', 'absent', 'matching', { groupOnlyInB: true })
    expect(result.body.data).toMatchObject({ skipped: [{ userId: TARGET, reason: 'not_scheduled_shift_group' }] })
    expect(outcome(result).writes).toEqual([])
  })

  it('P49435 group expansion omits the id of a transferred member with stale local evidence', async () => {
    const missing = await harness.invoke('P49435', 'admin', 'absent', 'matching', { missingUser: true, groupSelector: true })
    const stale = await harness.invoke('P49435', 'admin', 'absent', 'matching',
      { groupSelector: true, targetOnlyInB: true, staleEvidence: true })
    expect(stale.status).toBe(200)
    expect(stale.body.data).toMatchObject({ items: [], skipped: [] })
    expect(JSON.stringify(stale.body)).toBe(JSON.stringify(missing.body))
    expect(JSON.stringify(stale.body)).not.toContain(TARGET)
  })

  it('P49502 rejects stale local schedule-group membership before a revoked admin can distinguish a transferred target', async () => {
    const missing = await harness.invoke('P49502', 'scope-a', 'absent', 'matching', { revokeAfterGate: true, missingUser: true })
    const stale = await harness.invoke('P49502', 'scope-a', 'absent', 'matching',
      { revokeAfterGate: true, targetOnlyInB: true, staleEvidence: true, replay: true })
    expect(missing.status).toBe(403)
    expect(stale.status).toBe(missing.status)
    expect(stale.body.error?.code).toBe('SCHEDULER_SCOPE_FORBIDDEN')
    expect(JSON.stringify(stale.body)).toBe(JSON.stringify(missing.body))
    expect(stale.events).toEqual([])
    expect(outcome(stale).writes).toEqual([])
  })
})

describe.each(['off', 'enforce'] as const)('AOI-3b apply cap / %s', mode => {
  let harness: Awaited<ReturnType<typeof startDelegatorHarness>>
  beforeAll(async () => { harness = await startDelegatorHarness(mode, pluginDir) })
  afterAll(async () => { await harness.close() })

  it.each(['foreign', 'local'] as const)('a %s rotation rule affects the weekly cap only if visible to that mode', async rotationRule => {
    const result = await harness.invoke('P49502', 'admin', 'matching', 'matching', { rotationRule })
    if (rotationRule === 'foreign' && mode === 'enforce') {
      expect(result.status).toBe(200)
      expect(result.body.data).toMatchObject({ totalApplied: 1 })
    } else {
      expect(result.status).toBe(422)
      expect(result.body.error).toMatchObject({ granularity: 'weekly', projectedMinutes: 960, capMinutes: 600 })
    }
  })

  it.each([1200, 60])('P49502 cap %i reads local schedule data and keeps global profile values out of the response, events and DML', async cap => {
    const result = await harness.invoke('P49502', 'admin', 'matching', 'matching', { cap })
    if (cap === 60) {
      expect(result.status).toBe(422)
      expect(result.body.error).toMatchObject({ code: 'SHIFT_COMPLIANCE_CAP_EXCEEDED', granularity: 'daily', capMinutes: cap, projectedMinutes: 480, userId: TARGET })
      expect(result.events).toEqual([])
    } else {
      expect(result.status).toBe(200)
      expect(result.body.data).toMatchObject({ totalApplied: 1, totalSkipped: 0, applied: [{ assignment: { orgId: ORG_A, userId: TARGET } }] })
      expect(result.events).toEqual([['attendance.assignment.created', { orgId: ORG_A, assignmentId: '44444444-4444-4444-8444-444444444444' }]])
    }
    // Cap checks run after the tentative INSERT and before commit.
    const write = result.calls.findIndex(c => c.sql.includes('INSERT INTO attendance_shift_assignments'))
    expect(write).toBeGreaterThan(0)
    const projection = result.calls.slice(write + 1)
    const prefetch = ['FROM attendance_rules', 'FROM attendance_holidays', 'FROM attendance_group_members m']
    for (const source of ['FROM attendance_shift_assignments a', 'FROM attendance_rotation_assignments a', ...prefetch]) {
      const reads = projection.filter(c => c.sql.includes(source))
      if (mode === 'enforce' && prefetch.includes(source)) expect(reads, source).toEqual([])
      else expect(reads.length, source).toBeGreaterThan(0)
      for (const read of reads) expect(read.binds[0], source).toBe(ORG_A)
    }
    const names = projection.filter(c => c.sql.includes('SELECT id, name, role FROM users'))
    const roles = projection.filter(c => c.sql.includes('SELECT ur.user_id, ur.role_id, r.name'))
    expect(names.map(c => c.binds)).toEqual(mode === 'off' ? [[[TARGET]]] : [])
    expect(roles.map(c => c.binds)).toEqual(mode === 'off' ? [[[TARGET]]] : [])
    const writes = result.calls.filter(c => /^\s*(INSERT|UPDATE|DELETE)\b/.test(c.sql))
    expect(writes).toHaveLength(1)
    expect(JSON.stringify([result.body, result.events, writes])).not.toContain(GLOBAL_MARKER)
  })
})
