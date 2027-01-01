import express, { type RequestHandler } from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'
import { markRequestStrict } from '../../src/org/multi-org-mode'

let strict = false
const isAdmin = vi.hoisted(() => vi.fn(async (_id: string) => false))
vi.mock('../../src/rbac/service', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/rbac/service')>(), isAdmin,
}))
vi.mock('../../src/middleware/auth', () => ({
  authenticate: ((_req, _res, next) => next()) satisfies RequestHandler,
}))
// The administrator gate audits refusals.
vi.mock('../../src/db/pg', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/db/pg')>(), pool: { query: vi.fn().mockResolvedValue({ rows: [] }) },
}))
vi.mock('../../src/db/db', () => ({ db: {} }))
vi.mock('../../src/core/EventBusService', () => ({ eventBus: {} }))
vi.mock('../../src/services/HealthAggregatorService', () => ({
  getHealthAggregator: () => ({ checkHealth: async () => ({ status: 'ok', summary: { overallHealthPercent: 100 } }) }),
}))

import adminRouter from '../../src/routes/admin-routes'
import { adminRealtimeDiagnosticsRouter } from '../../src/routes/admin-realtime-diagnostics'
import { eventsRouter } from '../../src/routes/events'

const pinned = usePinnedServer()

beforeEach(() => {
  vi.stubEnv('ALLOW_UNSAFE_ADMIN', 'true')
  isAdmin.mockReset().mockResolvedValue(false)
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    markRequestStrict(req, strict)
    req.user = { id: 'caller', role: 'admin', roles: ['admin'], permissions: ['*:*'] }
    next()
  })
  app.use(eventsRouter())
  app.use('/api/admin', adminRouter)
  app.use('/api/admin/realtime', adminRealtimeDiagnosticsRouter())
  pinned.setApp(app)
})

afterEach(() => { vi.unstubAllEnvs() })

describe('platform administration in strict mode', () => {
  it.each([
    ['post', '/api/admin/health/check', 200],
    // No loader is attached, so an authorized reload reaches the service-unavailable response.
    ['post', '/api/admin/plugins/reload-all-unsafe', 503],
    ['post', '/api/admin/plugins/example/reload-unsafe', 503],
    ['post', '/api/events/emit', 400],
    ['get', '/api/admin/realtime/diagnostics', 200],
  ] as const)('%s %s requires a current platform role even with legacy claims', async (method, path, allowed) => {
    strict = false
    expect((await request(pinned.url())[method](path)).status).toBe(allowed)
    expect(isAdmin).not.toHaveBeenCalled()

    strict = true
    expect((await request(pinned.url())[method](path)).status).toBe(403)
    expect(isAdmin).toHaveBeenCalledWith('caller')

    isAdmin.mockResolvedValue(true)
    expect((await request(pinned.url())[method](path)).status).toBe(allowed)
  })

  it.each(['delete', 'put'] as const)('a bulk %s reaches the data sources and no other table', async (method) => {
    isAdmin.mockResolvedValue(true)
    const send = (table: string) => request(pinned.url())[method]('/api/admin/data/bulk')
      .send({ table, filters: { id: 'one' }, updates: { name: 'x' } })
    for (const table of ['users', 'cells', 'views', 'snapshots', 'event_subscriptions', 'no_such_table']) {
      strict = false
      expect((await send(table)).status, table).not.toBe(404)
      strict = true
      const refused = await send(table)
      expect([refused.status, refused.body.code], table).toEqual([404, 'SURFACE_DISABLED_IN_MULTI_ORG'])
    }
    expect((await send('data_sources')).status).not.toBe(404)

    isAdmin.mockResolvedValue(false)
    expect((await send('users')).status).toBe(403)
  })
})
