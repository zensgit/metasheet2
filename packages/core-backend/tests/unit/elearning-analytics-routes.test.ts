import express from 'express'
import request from 'supertest'
import { describe, expect, it } from 'vitest'

import { createElearningAnalyticsRouter } from '../../src/routes/elearning-analytics'
import {
  ElearningDepartmentStatsError,
  type GetElearningDepartmentStatsInput,
} from '../../src/services/elearning-department-stats'
import { buildElearningDepartmentStatsProjection } from '../../src/services/elearning-department-stats-policy'
import {
  ElearningStatsDailyReadError,
  type GetElearningDepartmentStatsDailyInput,
} from '../../src/services/elearning-stats-daily-read'
import {
  ElearningStatsMultitableProjectionError,
  type ProjectElearningStatsMultitableInput,
} from '../../src/services/elearning-stats-multitable-projection'
import { usePinnedServer } from '../utils/pinned-server'

const ORG = 'org-analytics-route'
const ACTOR = 'actor-analytics-route'
const DEPARTMENT = '11111111-1111-4111-8111-111111111111'
const START = '2026-08-01T00:00:00.000Z'
const END = '2026-09-01T00:00:00.000Z'
const FLAG_ON = {
  ELEARNING_ENABLED: 'true',
  ELEARNING_ANALYTICS_ENABLED: 'true',
} as NodeJS.ProcessEnv
const pinned = usePinnedServer()

function projection(memberCount = 5) {
  return buildElearningDepartmentStatsProjection({
    orgId: ORG,
    departmentId: DEPARTMENT,
    periodStart: START,
    periodEnd: END,
    sourceVersion: 'source-route-v1',
    minGroupSize: 5,
    counters: {
      assignedCount: 2,
      completedCount: 1,
      creditTotal: 10,
      examParticipantCount: 1,
      learnerCount: 2,
      learningSeconds: 120,
      memberCount,
      overdueCount: 1,
    },
  })
}

function makeApp(over: {
  env?: NodeJS.ProcessEnv
  viewerId?: string | null
  orgId?: string | null
  allow?: boolean
  global?: boolean
  memberCount?: number
  error?: ElearningDepartmentStatsError
  dailyError?: ElearningStatsDailyReadError
  dailySuppressed?: boolean
  inactive?: boolean
  syncError?: Error
} = {}) {
  const calls: GetElearningDepartmentStatsInput[] = []
  const dailyCalls: GetElearningDepartmentStatsDailyInput[] = []
  const actorChecks: unknown[][] = []
  const syncCalls: ProjectElearningStatsMultitableInput[] = []
  let guardCalls = 0
  const router = createElearningAnalyticsRouter({
    db: {
      query: async () => ({ rows: [], rowCount: 0 }),
      transaction: async (run) => run({
        query: async (_sql, values) => {
          actorChecks.push(values ?? [])
          return over.inactive ? { rows: [], rowCount: 0 } : { rows: [{ ok: 1 }], rowCount: 1 }
        },
      }),
    },
    projectElearningStatsToMultitable: async (_db, input) => {
      syncCalls.push(input)
      if (over.syncError) throw over.syncError
      return {
        outcome: 'noop',
        baseId: 'base_el_stats_' + '1'.repeat(32),
        sheetId: 'sht_el_stats_' + '1'.repeat(32),
        recordId: 'not-for-client',
        suppressed: true,
      }
    },
    env: over.env ?? FLAG_ON,
    viewerId: () => over.viewerId === undefined ? ACTOR : over.viewerId,
    orgId: () => over.orgId === undefined ? ORG : over.orgId,
    isGlobalAdmin: () => over.global ?? false,
    statsGuard: (_req, res, next) => {
      guardCalls += 1
      if (over.allow === false) {
        res.status(403).json({ error: 'Insufficient permissions' })
        return
      }
      next()
    },
    getElearningDepartmentStats: async (_db, input) => {
      calls.push(input)
      if (over.error) throw over.error
      return projection(over.memberCount ?? 5)
    },
    getElearningDepartmentStatsDaily: async (_db, input) => {
      dailyCalls.push(input)
      if (over.dailyError) throw over.dailyError
      const common = {
        departmentId: DEPARTMENT,
        lastErrorCode: null,
        lastProjectedAt: '2026-08-30T03:04:05.678Z',
        minGroupSize: 5,
        periodEnd: '2026-08-31T00:00:00.000Z',
        periodStart: '2026-08-30T00:00:00.000Z',
        projectedVersion: 2,
        sourceVersion: 'source-daily-v2',
        statsDate: '2026-08-30',
      }
      return over.dailySuppressed
        ? { ...common, suppressed: true }
        : {
            ...common,
            suppressed: false,
            metrics: {
              assignedCount: 2,
              completedCount: 1,
              completionRate: 0.5,
              creditAverage: 2,
              creditTotal: 10,
              examParticipantCount: 1,
              learnerCount: 2,
              learningSeconds: 120,
              memberCount: 5,
              overdueCount: 1,
            },
          }
    },
  })
  const app = express()
  if (router) app.use(router)
  pinned.setApp(app)
  return {
    mounted: router !== null,
    api: request(pinned.url()),
    calls,
    dailyCalls,
    actorChecks,
    syncCalls,
    guardCalls: () => guardCalls,
  }
}

function dailyPath(suffix = '') {
  return `/api/elearning/admin/analytics/departments/${DEPARTMENT}`
    + `/daily/2026-08-30${suffix}`
}

function path(query = `periodStart=${encodeURIComponent(START)}&periodEnd=${encodeURIComponent(END)}`) {
  return `/api/elearning/admin/analytics/departments/${DEPARTMENT}?${query}`
}

describe('e-learning analytics route', () => {
  it.each([
    {},
    { ELEARNING_ENABLED: 'true' },
    { ELEARNING_ANALYTICS_ENABLED: 'true' },
    { ELEARNING_ENABLED: 'true', ELEARNING_ANALYTICS_ENABLED: 'TRUE' },
  ])('does not mount unless master and analytics are exact true %#', (env) => {
    expect(makeApp({ env }).mounted).toBe(false)
  })

  it('derives authority server-side and returns a closed visible DTO', async () => {
    const harness = makeApp({ global: false })
    const response = await harness.api.get(path())
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      departmentId: DEPARTMENT,
      periodStart: START,
      periodEnd: END,
      sourceVersion: 'source-route-v1',
      suppressed: false,
      metrics: {
        assignedCount: 2,
        completedCount: 1,
        completionRate: 0.5,
        creditAverage: 2,
        creditTotal: 10,
        examParticipantCount: 1,
        learnerCount: 2,
        learningSeconds: 120,
        memberCount: 5,
        overdueCount: 1,
      },
    })
    expect(harness.calls).toEqual([{
      orgId: ORG,
      actorId: ACTOR,
      isGlobalAdmin: false,
      departmentId: DEPARTMENT,
      periodStart: START,
      periodEnd: END,
    }])
    expect(response.body).not.toHaveProperty('orgId')
    expect(response.body).not.toHaveProperty('projectionKey')
    expect(response.body).not.toHaveProperty('payloadDigest')
  })

  it('returns a suppressed DTO without numeric aggregate fields', async () => {
    const response = await makeApp({ memberCount: 4 }).api.get(path())
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      departmentId: DEPARTMENT,
      periodStart: START,
      periodEnd: END,
      sourceVersion: 'source-route-v1',
      suppressed: true,
    })
    expect(response.body).not.toHaveProperty('metrics')
  })

  it('refuses a disabled analytics surface before checking membership', async () => {
    const env = { ...FLAG_ON }
    const harness = makeApp({ global: true, env })
    env.ELEARNING_ANALYTICS_ENABLED = 'false'
    const response = await harness.api.post(dailyPath('/multitable')).send({})
    expect(response.status).toBe(404)
    expect(response.body).toEqual({ error: 'feature_disabled' })
    expect(harness.actorChecks).toEqual([])
    expect(harness.syncCalls).toEqual([])
  })

  it('syncs only the addressed daily aggregate under this active global admin and returns no record data', async () => {
    const harness = makeApp({ global: true })
    const response = await harness.api.post(dailyPath('/multitable')).send({})
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      outcome: 'noop',
      baseId: 'base_el_stats_' + '1'.repeat(32),
      sheetId: 'sht_el_stats_' + '1'.repeat(32),
      suppressed: true,
    })
    expect(harness.syncCalls).toEqual([{ orgId: ORG, departmentId: DEPARTMENT, statsDate: '2026-08-30' }])
    expect(harness.actorChecks).toEqual([[ORG, ACTOR]])
    expect(harness.guardCalls()).toBe(1)
  })

  it.each([
    [{ viewerId: null }, 401],
    [{ orgId: null }, 403],
    [{ allow: false }, 403],
    [{ global: false }, 403],
    [{ inactive: true }, 403],
  ] as const)('rejects unauthorized sync before projection %#', async (options, status) => {
    const harness = makeApp({ global: true, ...options })
    const response = await harness.api.post(dailyPath('/multitable')).send({})
    expect(response.status).toBe(status)
    expect(harness.syncCalls).toEqual([])
  })

  it('refuses arbitrary destinations, overrides and query parameters', async () => {
    const harness = makeApp({ global: true })
    for (const [suffix, body] of [
      ['', { sheetId: 'untrusted' }],
      ['', { orgId: ORG }],
      ['?isGlobalAdmin=true', {}],
      ['', []],
    ] as const) {
      const response = await harness.api.post(dailyPath('/multitable' + suffix)).send(body)
      expect(response.status).toBe(400)
      expect(response.body).toEqual({ error: 'invalid_input' })
    }
    const empty = await harness.api.post(dailyPath('/multitable')).type('json')
    expect(empty.status).toBe(400)
    expect(harness.actorChecks).toEqual([])
    expect(harness.syncCalls).toEqual([])
  })

  it.each([
    ['invalid_input', 400],
    ['not_found', 404],
    ['unavailable', 503],
  ] as const)('maps projector %s without leaking an object identifier', async (code, status) => {
    const harness = makeApp({ global: true, syncError: new ElearningStatsMultitableProjectionError(code) })
    const response = await harness.api.post(dailyPath('/multitable')).send({})
    expect(response.status).toBe(status)
    expect(response.body).toEqual({ error: code })
  })

  it('returns the closed persisted daily projection with server-derived authority', async () => {
    const harness = makeApp({ global: true })
    const response = await harness.api.get(dailyPath())
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      departmentId: DEPARTMENT,
      lastErrorCode: null,
      lastProjectedAt: '2026-08-30T03:04:05.678Z',
      metrics: {
        assignedCount: 2,
        completedCount: 1,
        completionRate: 0.5,
        creditAverage: 2,
        creditTotal: 10,
        examParticipantCount: 1,
        learnerCount: 2,
        learningSeconds: 120,
        memberCount: 5,
        overdueCount: 1,
      },
      minGroupSize: 5,
      periodEnd: '2026-08-31T00:00:00.000Z',
      periodStart: '2026-08-30T00:00:00.000Z',
      projectedVersion: 2,
      sourceVersion: 'source-daily-v2',
      statsDate: '2026-08-30',
      suppressed: false,
    })
    expect(harness.dailyCalls).toEqual([{
      actorId: ACTOR,
      departmentId: DEPARTMENT,
      isGlobalAdmin: true,
      orgId: ORG,
      statsDate: '2026-08-30',
    }])
    expect(response.body).not.toHaveProperty('orgId')
    expect(response.body).not.toHaveProperty('payloadDigest')
  })

  it('preserves daily suppression and rejects query injection before service', async () => {
    const suppressed = makeApp({ dailySuppressed: true })
    const response = await suppressed.api.get(dailyPath())
    expect(response.status).toBe(200)
    expect(response.body.suppressed).toBe(true)
    expect(response.body).not.toHaveProperty('metrics')

    const injected = makeApp()
    expect((await injected.api.get(dailyPath('?orgId=attacker'))).status).toBe(400)
    expect(injected.dailyCalls).toEqual([])
  })

  it.each([
    ['invalid_input', 400],
    ['forbidden', 403],
    ['not_found', 404],
    ['unavailable', 503],
  ] as const)('maps daily %s to a values-free response', async (code, status) => {
    const response = await makeApp({
      dailyError: new ElearningStatsDailyReadError(code),
    }).api.get(dailyPath())
    expect(response.status).toBe(status)
    expect(response.body).toEqual({ error: code })
  })

  it('fails before service for absent identity, org, permission or closed query', async () => {
    const anonymous = makeApp({ viewerId: null })
    expect((await anonymous.api.get(path())).status).toBe(401)
    expect(anonymous.guardCalls()).toBe(0)
    const noOrg = makeApp({ orgId: null })
    expect((await noOrg.api.get(path())).body).toEqual({ error: 'ORG_CONTEXT_REQUIRED' })
    expect(noOrg.guardCalls()).toBe(0)
    const denied = makeApp({ allow: false })
    expect((await denied.api.get(path())).status).toBe(403)
    expect(denied.calls).toEqual([])
    const injected = makeApp()
    expect((await injected.api.get(path(
      `periodStart=${encodeURIComponent(START)}&periodEnd=${encodeURIComponent(END)}&orgId=attacker`,
    ))).status).toBe(400)
    expect(injected.calls).toEqual([])
  })

  it.each([
    ['invalid_input', 400],
    ['forbidden', 403],
    ['not_found', 404],
    ['unavailable', 503],
  ] as const)('maps %s to a values-free response', async (code, status) => {
    const response = await makeApp({
      error: new ElearningDepartmentStatsError(code),
    }).api.get(path())
    expect(response.status).toBe(status)
    expect(response.body).toEqual({ error: code })
  })
})
