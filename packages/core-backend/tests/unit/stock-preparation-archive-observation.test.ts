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
const archiveLog = `[plugin-integration-core] archive completed: POST ${route}`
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

describe('stock-preparation archive observation over host HTTP', () => {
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
      if (method !== 'POST' || path !== route) return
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
    return entries.filter(entry => entry.message === archiveLog)
  }

  function expectOutcome(level: string, outcome: string, status: number, code: string) {
    const [entry] = outcomeLogs()
    expect(outcomeLogs()).toHaveLength(1)
    expect(entry).toMatchObject({ outcome, status, code })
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
    verifyToken.mockRejectedValue(Object.assign(new Error(credential), { name: 'TokenExpiredError' }))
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

  it('leaves neighboring paths and methods out of archive diagnostics', async () => {
    const archiveEntered = hostApp()
    await request(pinned.url()).post(`${url}/extra`).expect(401)
    await request(pinned.url()).get(url).expect(401)
    expect(archiveEntered).not.toHaveBeenCalled()
    expect(outcomeLogs()).toEqual([])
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
