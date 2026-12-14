import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { captureOrgMatrix, ID, PROFILE, SESSION } from '../utils/attendance-session-org-matrix-harness'
import type { MatrixOutputs } from '../utils/attendance-session-org-matrix-harness'
import { mismatch, needsClaim } from '../utils/attendance-session-org-matrix-oracle'

const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
const routes = [
  { id: 'P51461', method: 'POST', path: '/auto-absence/run' },
  { id: 'P51555', method: 'POST', path: '/auto-absence/scheduled-runs/:runId/abandon' },
]
const workDate = '2020-01-02'
const actor = 'absence-admin'
const reasonCode = 'ATTENDANCE_SCHEDULED_RUN_OPERATOR_ABANDONED'
const adminLookup = 'SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = $2 LIMIT 1'
const actorSql = [adminLookup, [actor, 'admin']]
const cases = ['foreign', 'padded', 'whitespace', 'empty', 'unnamed', 'claimless', 'conflict', 'query'] as const
type Case = typeof cases[number]
type Mode = 'off' | 'shadow' | 'enforce'
const results = {} as Record<Mode, MatrixOutputs<Case>>

async function capture(mode: Mode) {
  return captureOrgMatrix(mode, pluginDir, {
    routes, cases: () => [...cases],
    request(route, key) {
      const bodyOrg = {
        foreign: PROFILE, padded: SESSION + ' ', whitespace: '  ', empty: '',
        unnamed: undefined, claimless: PROFILE, conflict: SESSION, query: undefined,
      }[key]
      return {
        user: { id: actor }, authenticatedTenantId: key === 'claimless' ? undefined : SESSION,
        body: { ...(route.id === 'P51461' ? { workDate } : {}), orgId: bodyOrg },
        params: { runId: ID }, query: key === 'query' || key === 'empty' ? { orgId: PROFILE } : {},
        headers: key === 'conflict' ? { 'x-org-id': PROFILE } : {},
      }
    },
    seed() { vi.stubEnv('RBAC_BYPASS', 'false') },
    foreignSnapshot: () => '',
    query: async sql => sql === adminLookup ? [{ allowed: true }] : [],
    services: record => ({
      attendanceW4SegmentCalculation: {
        applyMergePolicyPure: vi.fn(), computeOuterSourceDefinitionFingerprintV1: vi.fn(), issueAttendanceFrozenContextV1: vi.fn(),
        createLiveScheduledBoundary: () => ({
          resolvesScheduledTimezone: true,
          async executeScheduledRun(input: unknown) {
            record('executeScheduledRun', input)
            return { kind: 'w4', rows: [], targetCount: 0 }
          },
        }),
        async abandonScheduledRun(input: unknown) {
          record('abandonScheduledRun', input)
          return { status: 'abandoned' }
        },
      },
    }),
  })
}

beforeAll(async () => {
  for (const mode of ['off', 'shadow', 'enforce'] as const) results[mode] = await capture(mode)
})

// Exact per-request SQL bytes/binds, boundary arguments, statuses and response bodies at b14e409b2.
function success(id: string, orgId: string) {
  const isRun = id === 'P51461'
  const input = isRun
    ? { orgId, workDate, targetUserIds: [], reviewTargets: [], initiator: 'admin_run', legacyDedupHit: false, adminActorId: actor }
    : { orgId, runId: ID, adminActorId: actor, reasonCode }
  const data = isRun
    ? { skipped: false, total: 0, targetUsers: 0, generated: 0, reviewRequired: [] }
    : { status: 'abandoned' }
  return {
    calls: [actorSql, [isRun ? 'executeScheduledRun' : 'abandonScheduledRun', input]],
    status: 200, headers: {}, bytes: JSON.stringify({ ok: true, data }),
  }
}

describe.each(routes)('AOI-4 $id $method $path', route => {
  it('preserves the baseline SQL, binds, boundary arguments and response bytes with enforcement off', () => {
    const orgs: Record<Case, string> = {
      foreign: PROFILE, padded: SESSION + ' ', whitespace: '  ', empty: 'default',
      unnamed: 'default', claimless: PROFILE, conflict: SESSION, query: PROFILE,
    }
    for (const key of cases) {
      const expected = success(route.id, orgs[key])
      expect(results.off[route.id][key]!.run, key).toEqual(expected)
      expect(results.shadow[route.id][key]!.run, key).toEqual(expected)
    }
  })

  it('observes one shadow attempt for this admin route', () => {
    for (const key of cases) {
      const attempts = results.shadow[route.id][key]!.deltas.filter(entry => entry.outcome === 'attempted')
      expect(attempts.map(entry => [entry.routeFamily, entry.count])).toEqual([['POST /api/attendance' + route.path, 1]])
    }
  })

  it('rejects missing claims and foreign selectors before starting or abandoning a run', () => {
    for (const key of ['claimless', 'foreign', 'conflict', 'query', 'empty'] as const) {
      expect(results.enforce[route.id][key]!.run, key).toEqual({
        ...(key === 'claimless' ? needsClaim : mismatch), calls: [actorSql],
      })
    }
  })

  it('accepts a trailing space and passes the session org itself to the boundary', () => {
    for (const key of ['padded', 'whitespace', 'unnamed'] as const) {
      expect(results.enforce[route.id][key]!.run, key).toEqual(success(route.id, SESSION))
    }
  })
})

it('the manual route hands the job only the selected values and activation services', () => {
  // Check the call before runAutoAbsenceForOrgDate destructures its options. An extra request,
  // response or callback could otherwise be discarded before the observed boundary call.
  const source = readFileSync(resolve(pluginDir, 'index.cjs'), 'utf8')
  const routeStart = source.indexOf("'/api/attendance/auto-absence/run',")
  const routeEnd = source.indexOf("'/api/attendance/auto-absence/scheduled-runs/:runId/abandon',")
  const call = source.slice(routeStart, routeEnd).match(/const result = await (runAutoAbsenceForOrgDate\([^]*?\))\s+res\.json/)
  expect(call).toBeTruthy()
  const runJob = vi.fn()
  const db = { query: vi.fn() }
  const logger = { info: vi.fn() }
  const emitEvent = vi.fn()
  const w4LiveScheduledBoundary = { executeScheduledRun: vi.fn() }
  runInNewContext(call![1], {
    runAutoAbsenceForOrgDate: runJob, db, targetOrgId: SESSION, workDate,
    attendanceSessionOrgEnforce: true,
    logger, emitEvent, w4LiveScheduledBoundary, scope: { userId: actor, orgId: SESSION },
    req: { synthetic: 'request' }, res: { synthetic: 'response' }, getUserId: () => actor,
  })
  expect(runJob.mock.calls).toEqual([[db, {
    enforceSessionOrg: true,
    orgId: SESSION, workDate, logger, emit: emitEvent, skipDedup: true, w4Boundary: w4LiveScheduledBoundary,
    initiator: 'admin_run', adminActorId: actor,
  }]])
})
