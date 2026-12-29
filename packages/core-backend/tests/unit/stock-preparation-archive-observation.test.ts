import { createRequire } from 'node:module'
import express, { type RequestHandler } from 'express'
import request from 'supertest'
import winston from 'winston'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jwtAuthMiddleware } from '../../src/auth/jwt-middleware'
import { Logger, setLogContext } from '../../src/core/logger'
import { correlationContextEnrichmentMiddleware, correlationIdMiddleware } from '../../src/middleware/correlation'
import { usePinnedServer } from '../utils/pinned-server'

const { verifyToken } = vi.hoisted(() => ({ verifyToken: vi.fn() }))
vi.mock('../../src/auth/AuthService', () => ({ authService: { verifyToken } }))

const route = '/api/integration/table-actions/:actionId/mvp-persist'
const syncRoute = '/api/integration/stock-preparation/mvp/sync/persist'
const autoRoute = '/api/integration/stock-preparation/mvp/source-runs/plm-bom'
const project = 'SYN_PROJECT_ARCHIVE'
const material = 'SYN_MATERIAL_ARCHIVE'
const credential = 'SYN_CREDENTIAL_ARCHIVE'
const user = 'SYN_USER_ARCHIVE'
const tenant = 'SYN_TENANT_ARCHIVE'
const url = route.replace(':actionId', material)
const { registerIntegrationRoutes } = createRequire(import.meta.url)(
  '../../../../plugins/plugin-integration-core/lib/http-routes.cjs',
) as {
  registerIntegrationRoutes(options: {
    context: { api: { http: { addRoute(method: string, path: string, handler: RequestHandler): void } } }
    logger: Logger
    services: Record<string, object>
  }): void
}

const requiredServices = [
  'externalSystemRegistry', 'adapterRegistry', 'pipelineRegistry', 'pipelineRunner',
  'deadLetterStore', 'stagingInstaller', 'templateRegistry', 'readSourceConfigStore',
  'readSourceCompositionConfigStore', 'bridgeAgentChecklistStore',
]
const unusedService = new Proxy({}, {
  get: (_target, method) => () => { throw new Error(`Unexpected service call: ${String(method)}`) },
})

describe('stock-preparation observations over host HTTP', () => {
  const pinned = usePinnedServer()
  let logger: Logger
  let entries: Record<PropertyKey, unknown>[]

  beforeEach(() => {
    verifyToken.mockReset()
    vi.stubEnv('LOG_LEVEL', 'info')
    entries = []
    vi.spyOn(winston.transports.Console.prototype, 'log').mockImplementation((info, callback) => {
      entries.push({ ...info })
      callback()
    })
    logger = new Logger('ArchiveObservationTest')
  })

  afterEach(() => {
    ;(logger as unknown as { winston: winston.Logger }).winston.close()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  function hostApp() {
    const app = express()
    const archiveEntered = vi.fn()
    app.use(correlationIdMiddleware, express.json())
    app.use((req, _res, next) => {
      setLogContext({ requestId: req.get('x-request-id') })
      logger.info('ordinary request log')
      next()
    })
    app.use(jwtAuthMiddleware, correlationContextEnrichmentMiddleware)
    const addRoute = (method: string, path: string, handler: RequestHandler) => {
      if (method !== 'POST' || (path !== route && path !== syncRoute)) return
      app.post(path, (req, res, next) => {
        archiveEntered()
        return handler(req, res, next)
      })
    }
    registerIntegrationRoutes({
      logger,
      context: { api: { http: { addRoute } } },
      services: Object.fromEntries(requiredServices.map(name => [name, unusedService])),
    })
    pinned.setApp(app)
    return archiveEntered
  }

  function outcomeLogs() {
    return entries.filter(entry => String(entry.message).startsWith('[plugin-integration-core] archive completed:'))
  }

  function expectOutcome(level: string, outcome: string, status: number, code: string, path = route) {
    const [entry] = outcomeLogs()
    expect(outcomeLogs()).toHaveLength(1)
    expect(entry).toMatchObject({ message: `[plugin-integration-core] archive completed: POST ${path}`, outcome, status, code })
    expect(entry[Symbol.for('level')]).toBe(level)
    const printed = String(entry[Symbol.for('message')])
    expect(printed).toContain(code)
    for (const value of [project, material, credential, user, tenant]) {
      expect(printed).not.toContain(value)
    }
    expect(entry).not.toHaveProperty('requestId')
    expect(entry).not.toHaveProperty('correlation_id')
  }

  it.each([
    { expired: true, message: 'Invalid token' },
    { expired: false, message: 'Missing Bearer token' },
  ])('records one host refusal (expired=$expired) without entering the archive handler', async ({ expired, message }) => {
    verifyToken.mockResolvedValue(null)
    const archiveEntered = hostApp()
    const post = request(pinned.url()).post(url).set('x-request-id', project).set('x-correlation-id', material)
    if (expired) post.set('authorization', `Bearer ${credential}`)
    const res = await post.send({ parameters: { projectNo: project } })

    expect(res.status).toBe(401)
    expect(res.body).toEqual({ ok: false, error: { code: 'UNAUTHORIZED', message } })
    expect(archiveEntered).not.toHaveBeenCalled()
    expect(entries.find(entry => entry.message === 'ordinary request log')).toMatchObject({ requestId: project })
    expectOutcome('info', 'skip', 401, 'UNAUTHORIZED')
  })

  it.each([[url, route], [syncRoute, syncRoute], [autoRoute, autoRoute]])('records an auth service failure for %s', async (target, template) => {
    vi.stubEnv('MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED', 'true')
    verifyToken.mockRejectedValue(new Error(material))
    const archiveEntered = hostApp()
    await request(pinned.url()).post(target).set('authorization', `Bearer ${credential}`).expect(503)
    expect(archiveEntered).not.toHaveBeenCalled()
    expectOutcome('warn', 'fail', 503, 'AUTH_UNAVAILABLE', template)
  })

  it('leaves neighboring paths and methods out of archive diagnostics', async () => {
    const archiveEntered = hostApp()
    vi.stubEnv('MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED', 'false')
    await request(pinned.url()).post(autoRoute).expect(401)
    await request(pinned.url()).post(`${url}/extra`).expect(401)
    await request(pinned.url()).get(url).expect(401)
    await request(pinned.url()).post(`${syncRoute}/extra`).expect(401)
    await request(pinned.url()).get(syncRoute).expect(401)
    expect(archiveEntered).not.toHaveBeenCalled()
    expect(outcomeLogs()).toEqual([])
  })

  it('records one outcome on the direct snapshot route, including refusal before plugin entry', async () => {
    const archiveEntered = hostApp()
    await request(pinned.url()).post(`${syncRoute}/`).set('x-request-id', project).expect(401)
    expect(archiveEntered).not.toHaveBeenCalled()
    expectOutcome('info', 'skip', 401, 'UNAUTHORIZED', syncRoute)

    entries.length = 0
    verifyToken.mockResolvedValue({ id: user, tenantId: tenant, role: 'admin' })
    const res = await request(pinned.url()).post(syncRoute).set('authorization', `Bearer ${credential}`)
      .set('x-correlation-id', material).send({ [project]: material }).expect(400)
    expect(archiveEntered).toHaveBeenCalledTimes(1)
    expect(res.body.error.code).toBe('STOCK_PREPARATION_MVP_SYNC_PERSIST_REQUEST_INVALID')
    expect(JSON.stringify(res.body)).not.toContain(project)
    expectOutcome('warn', 'fail', 400, res.body.error.code, syncRoute)
  })

  it('reports a password-change refusal with the same code as the HTTP response', async () => {
    verifyToken.mockResolvedValue({ id: user, tenantId: tenant, role: 'admin', must_change_password: true })
    const archiveEntered = hostApp()
    const res = await request(pinned.url()).post(url).set('authorization', `Bearer ${credential}`)
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED')
    expect(archiveEntered).not.toHaveBeenCalled()
    expectOutcome('info', 'skip', 403, 'PASSWORD_CHANGE_REQUIRED')
  })

  it('prints the completed pull counts as numbers without request identity or business values', async () => {
    const { mountProjectSheetRoutes } = createRequire(import.meta.url)(
      '../../../../plugins/plugin-integration-core/__tests__/support/stock-preparation-project-sheet-harness.cjs',
    ) as { mountProjectSheetRoutes(options: { tenantId: string; projectNo: string; logger: Logger }): {
      routes: Map<string, RequestHandler>; seedRegistryRow(projectNo: string): unknown; restore(): void
    } }
    const fixture = mountProjectSheetRoutes({ tenantId: tenant, projectNo: project, logger })
    try {
      fixture.seedRegistryRow(project)
      verifyToken.mockResolvedValue({ id: user, tenantId: tenant, role: 'admin', permissions: ['integration:admin'] })
      const app = express()
      app.use(correlationIdMiddleware, express.json(), jwtAuthMiddleware, correlationContextEnrichmentMiddleware)
      const planRoute = '/api/integration/table-actions/:actionId/dry-run'
      const handler = fixture.routes.get(`POST ${planRoute}`)
      if (!handler) throw new Error('Missing dry-run route')
      app.post(planRoute, handler)
      pinned.setApp(app)
      const response = await request(pinned.url()).post(planRoute.replace(':actionId', 'plm.stock-preparation.pull-bom.v1'))
        .set('authorization', `Bearer ${credential}`).set('x-request-id', project).set('x-correlation-id', material)
        .send({ parameters: { projectNo: project } })
      expect(response.status).toBe(200)
      const logs = entries.filter(entry => entry.message === '[plugin-integration-core] stock-preparation pull counts')
      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatchObject({ operation: 'dry-run', rowsExpanded: 1, existingRows: 0, plannedAdd: 1, plannedSkip: 0 })
      const printed = String(logs[0][Symbol.for('message')])
      for (const value of ['"rowsExpanded":1', '"existingRows":0', '"plannedAdd":1']) expect(printed).toContain(value)
      for (const value of [user, tenant, project, material, credential, response.body.data.dryRunToken]) expect(printed).not.toContain(value)
    } finally {
      fixture.restore()
    }
  })

  it.each([
    { enabled: 'false', level: 'info', outcome: 'skip', status: 403, code: 'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_DISABLED' },
    { enabled: 'true', level: 'warn', outcome: 'fail', status: 400, code: 'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_STEERING_NOT_ALLOWED' },
  ])('keeps request values out of the real Logger on the plugin’s $outcome path', async ({ enabled, level, outcome, status, code }) => {
    vi.stubEnv('MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED', enabled)
    verifyToken.mockResolvedValue({ id: user, tenantId: tenant, role: 'admin' })
    const archiveEntered = hostApp()
    const res = await request(pinned.url()).post(url)
      .set('authorization', `Bearer ${credential}`)
      .set('x-request-id', project)
      .set('x-correlation-id', material)
      .send({ parameters: { projectNo: project }, projectId: project })

    expect(res.status).toBe(status)
    expect(res.body.error.code).toBe(code)
    expect(archiveEntered).toHaveBeenCalledTimes(1)
    expect(entries.find(entry => entry.message === 'ordinary request log')).toMatchObject({ requestId: project, correlation_id: material })
    expectOutcome(level, outcome, status, code)
  })
})
