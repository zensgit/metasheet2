import express from 'express'
import cors from 'cors'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'

import {
  enrichRequestContext,
  getCorrelationId,
  getRequestContext,
  runWithRequestContext,
} from '../../src/context/request-context'
import {
  correlationContextEnrichmentMiddleware,
  correlationErrorHandler,
  correlationIdMiddleware,
  isValidCorrelationId,
  resolveCorrelationId,
} from '../../src/middleware/correlation'
import { usePinnedServer } from '../utils/pinned-server'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function buildApp() {
  const app = express()
  app.use(correlationIdMiddleware)
  app.get('/probe', (req, res) => {
    res.json({
      reqCorrelationId: req.correlationId,
      alsCorrelationId: getCorrelationId(),
      context: getRequestContext()
    })
  })
  return app
}

const pinned = usePinnedServer()

describe('resolveCorrelationId', () => {
  it('accepts a well-formed header value', () => {
    expect(isValidCorrelationId('abc-123_XYZ')).toBe(true)
    expect(resolveCorrelationId('abc-123_XYZ')).toBe('abc-123_XYZ')
  })

  it('rejects empty strings, too-long values, and disallowed characters', () => {
    expect(isValidCorrelationId('')).toBe(false)
    expect(isValidCorrelationId('x'.repeat(129))).toBe(false)
    expect(isValidCorrelationId('has space')).toBe(false)
    expect(isValidCorrelationId('semi;colon')).toBe(false)
  })

  it('falls back to a UUID when header is missing or invalid', () => {
    expect(resolveCorrelationId(undefined)).toMatch(UUID_PATTERN)
    expect(resolveCorrelationId('bad value!')).toMatch(UUID_PATTERN)
    expect(resolveCorrelationId(['', 'second'])).toMatch(UUID_PATTERN)
  })
})

describe('request-context AsyncLocalStorage', () => {
  it('returns undefined outside a context', () => {
    expect(getCorrelationId()).toBeUndefined()
    expect(getRequestContext()).toBeUndefined()
  })

  it('exposes the correlation id inside a run() scope', () => {
    const id = runWithRequestContext({ correlationId: 'scope-id' }, () => getCorrelationId())
    expect(id).toBe('scope-id')
  })

  it('enriches the active context with authenticated user and tenant ids', () => {
    const ctx = runWithRequestContext({ correlationId: 'scope-id' }, () => {
      enrichRequestContext({ userId: ' user-1 ', tenantId: ' tenant-a ' })
      return getRequestContext()
    })
    expect(ctx).toEqual({
      correlationId: 'scope-id',
      userId: 'user-1',
      tenantId: 'tenant-a',
    })
  })

  it('returns undefined when enrichment runs outside a context', () => {
    expect(enrichRequestContext({ userId: 'user-1' })).toBeUndefined()
  })
})

describe('correlationIdMiddleware (express integration)', () => {
  it('generates a uuid when the header is missing and echoes it on the response', async () => {
    const app = buildApp()
    pinned.setApp(app)
    const res = await request(pinned.url()).get('/probe')
    expect(res.status).toBe(200)
    expect(res.headers['x-correlation-id']).toMatch(UUID_PATTERN)
    expect(res.body.reqCorrelationId).toBe(res.headers['x-correlation-id'])
    expect(res.body.alsCorrelationId).toBe(res.headers['x-correlation-id'])
  })

  it('preserves a valid inbound X-Correlation-ID header', async () => {
    const app = buildApp()
    pinned.setApp(app)
    const res = await request(pinned.url()).get('/probe').set('X-Correlation-ID', 'trace_abc-123')
    expect(res.headers['x-correlation-id']).toBe('trace_abc-123')
    expect(res.body.reqCorrelationId).toBe('trace_abc-123')
    expect(res.body.context.correlationId).toBe('trace_abc-123')
  })

  it('replaces an invalid inbound header with a generated uuid', async () => {
    const app = buildApp()
    pinned.setApp(app)
    const res = await request(pinned.url()).get('/probe').set('X-Correlation-ID', 'not valid!')
    expect(res.headers['x-correlation-id']).toMatch(UUID_PATTERN)
    expect(res.body.reqCorrelationId).not.toBe('not valid!')
  })

  it('keeps each request isolated across concurrent invocations', async () => {
    const app = buildApp()
    pinned.setApp(app)
    const [a, b] = await Promise.all([
      request(pinned.url()).get('/probe').set('X-Correlation-ID', 'aaa-111'),
      request(pinned.url()).get('/probe').set('X-Correlation-ID', 'bbb-222')
    ])
    expect(a.headers['x-correlation-id']).toBe('aaa-111')
    expect(b.headers['x-correlation-id']).toBe('bbb-222')
    expect(a.body.alsCorrelationId).toBe('aaa-111')
    expect(b.body.alsCorrelationId).toBe('bbb-222')
  })

  it('can wrap CORS preflight responses when installed before cors()', async () => {
    const app = express()
    app.use(correlationIdMiddleware)
    app.use(cors({ exposedHeaders: ['X-Correlation-ID'] }))

    pinned.setApp(app)
    const res = await request(pinned.url())
      .options('/probe')
      .set('Origin', 'https://example.test')
      .set('Access-Control-Request-Method', 'GET')

    expect(res.headers['x-correlation-id']).toMatch(UUID_PATTERN)
  })

  it('exposes X-Correlation-ID to browser clients through CORS', async () => {
    const app = express()
    app.use(correlationIdMiddleware)
    app.use(cors({ exposedHeaders: ['X-Correlation-ID'] }))
    app.get('/probe', (_req, res) => res.json({ ok: true }))

    pinned.setApp(app)
    const res = await request(pinned.url())
      .get('/probe')
      .set('Origin', 'https://example.test')

    expect(res.headers['access-control-expose-headers']).toContain('X-Correlation-ID')
  })

  it('enriches context after auth has populated req.user', async () => {
    const app = express()
    app.use(correlationIdMiddleware)
    app.use((req, _res, next) => {
      req.user = {
        id: 'user-1',
        tenantId: 'tenant-a',
      } as Express.Request['user']
      next()
    })
    app.use(correlationContextEnrichmentMiddleware)
    app.get('/probe', (_req, res) => res.json({ context: getRequestContext() }))

    pinned.setApp(app)
    const res = await request(pinned.url()).get('/probe').set('X-Correlation-ID', 'trace-1')

    expect(res.body.context).toEqual({
      correlationId: 'trace-1',
      userId: 'user-1',
      tenantId: 'tenant-a',
      // The arrival of the request, stamped by the first middleware.
      receivedAt: expect.any(Number),
    })
    expect(Math.abs(Date.now() - res.body.context.receivedAt)).toBeLessThan(60_000)
  })

  it('carries the verified organization of the session apart from the tenant a header can fill in', async () => {
    const app = express()
    app.use(correlationIdMiddleware)
    app.use((req, _res, next) => {
      req.user = { id: 'user-1', tenantId: 'from-a-header' } as Express.Request['user']
      if (req.path === '/session') req.authenticatedTenantId = 'org-a'
      next()
    })
    app.use(correlationContextEnrichmentMiddleware)
    app.use((_req, res) => { res.json({ context: getRequestContext() }) })

    pinned.setApp(app)
    const tenants = async (path: string) => {
      const { context } = (await request(pinned.url()).get(path)).body
      return [context.tenantId, context.authenticatedTenantId]
    }
    expect(await tenants('/session')).toEqual(['from-a-header', 'org-a'])
    expect(await tenants('/other')).toEqual(['from-a-header', undefined])
  })
})

describe('correlationErrorHandler', () => {
  it('returns a JSON error body with the request correlation id', async () => {
    const logger = { error: vi.fn() }
    const app = express()
    app.use(correlationIdMiddleware)
    app.get('/boom', () => {
      const error = new Error('teapot')
      ;(error as Error & { status: number }).status = 418
      throw error
    })
    app.use(correlationErrorHandler(logger, 'test'))

    pinned.setApp(app)
    const res = await request(pinned.url())
      .get('/boom')
      .set('X-Correlation-ID', 'err-trace-1')

    expect(res.status).toBe(418)
    expect(res.body).toMatchObject({
      success: false,
      error: 'teapot',
      message: 'teapot',
      correlationId: 'err-trace-1',
    })
    expect(logger.error).toHaveBeenCalled()
  })

  const SENTINEL = 'D3ECHO6B0E'

  /** A body parser, then a hook that records the error the parser raised and passes it on unchanged, then the handler. */
  function parserApp(parser: express.RequestHandler, nodeEnv: string) {
    const logger = { error: vi.fn() }
    const raised: Array<Error & { type?: unknown }> = []
    const app = express()
    app.use(correlationIdMiddleware)
    app.use(parser)
    app.post('/boom', (_req, res) => { res.status(204).end() })
    app.use((err: Error & { type?: unknown }, _req: express.Request, _res: express.Response, next: express.NextFunction) => {
      raised.push(err)
      next(err)
    })
    app.use(correlationErrorHandler(logger, nodeEnv))
    return { app, logger, raised }
  }

  it('does not echo malformed JSON in the error response', async () => {
    // A bad value inside an object, and a body that does not start with an object or array (strict mode):
    // the parser's message quotes the body text in both cases.
    for (const body of [`{ "v": x${SENTINEL} }`, `x${SENTINEL}`]) {
      for (const nodeEnv of ['production', 'development']) {
        const label = `${nodeEnv}: ${body}`
        const { app, logger, raised } = parserApp(express.json(), nodeEnv)
        pinned.setApp(app)
        const res = await request(pinned.url())
          .post('/boom')
          .set('X-Correlation-ID', 'json-parse-trace')
          .set('Content-Type', 'application/json')
          .send(body)

        // Not vacuous: the parser did raise entity.parse.failed. From Node 20 on, V8's JSON.parse message
        // quotes the body, so there the parser's own message must contain the sentinel. Older runtimes may
        // report only the token and position; the table case below supplies a quoting message on every runtime.
        expect(raised, label).toHaveLength(1)
        expect(raised[0].type, label).toBe('entity.parse.failed')
        if (Number(process.versions.node.split('.')[0]) >= 20) {
          expect(raised[0].message, label).toContain(SENTINEL)
        }

        expect(res.status, label).toBe(400)
        expect(res.text, label).not.toContain(SENTINEL)
        expect(res.body, label).toEqual({
          success: false,
          error: 'Request body is not valid JSON',
          message: 'Request body is not valid JSON',
          code: 'INVALID_JSON_BODY',
          correlationId: 'json-parse-trace',
        })
        expect(logger.error, label).toHaveBeenCalledTimes(1)
      }
    }
  })

  it('answers an oversized body with 413 and a fixed message', async () => {
    const { app, raised } = parserApp(express.json({ limit: '64b' }), 'production')
    pinned.setApp(app)
    const res = await request(pinned.url())
      .post('/boom')
      .set('X-Correlation-ID', 'too-large-trace')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ v: SENTINEL.repeat(16) }))

    expect(raised).toHaveLength(1)
    expect(raised[0].type).toBe('entity.too.large')
    expect(res.status).toBe(413)
    expect(res.text).not.toContain(SENTINEL)
    expect(res.body).toEqual({
      success: false,
      error: 'Request body is too large',
      message: 'Request body is too large',
      code: 'REQUEST_BODY_TOO_LARGE',
      correlationId: 'too-large-trace',
    })
  })

  it('does not echo the request charset when the parser refuses it', async () => {
    const { app, raised } = parserApp(express.json(), 'production')
    pinned.setApp(app)
    const res = await request(pinned.url())
      .post('/boom')
      .set('X-Correlation-ID', 'charset-trace')
      .set('Content-Type', `application/json; charset=x-${SENTINEL.toLowerCase()}`)
      .send('{}')

    // Not vacuous: the parser's own message quotes the charset from the request header.
    expect(raised).toHaveLength(1)
    expect(raised[0].type).toBe('charset.unsupported')
    expect(raised[0].message.toUpperCase()).toContain(SENTINEL)

    expect(res.status).toBe(415)
    expect(res.text.toUpperCase()).not.toContain(SENTINEL)
    expect(res.body).toEqual({
      success: false,
      error: 'Unsupported request charset',
      message: 'Unsupported request charset',
      code: 'UNSUPPORTED_CHARSET',
      correlationId: 'charset-trace',
    })
  })

  // Written out here rather than imported, so dropping any entry from the handler's list turns its row red.
  it.each([
    ['entity.parse.failed', 400, 'Request body is not valid JSON', 'INVALID_JSON_BODY'],
    ['entity.too.large', 413, 'Request body is too large', 'REQUEST_BODY_TOO_LARGE'],
    ['entity.verify.failed', 403, 'Request body failed verification', 'REQUEST_BODY_VERIFY_FAILED'],
    ['request.aborted', 400, 'Request was aborted', 'REQUEST_ABORTED'],
    ['request.size.invalid', 400, 'Request body size does not match Content-Length', 'REQUEST_SIZE_INVALID'],
    ['encoding.unsupported', 415, 'Unsupported request content encoding', 'UNSUPPORTED_CONTENT_ENCODING'],
    ['charset.unsupported', 415, 'Unsupported request charset', 'UNSUPPORTED_CHARSET'],
    ['parameters.too.many', 413, 'Too many parameters in request body', 'TOO_MANY_PARAMETERS'],
    ['stream.encoding.set', 500, 'Request body could not be read', 'REQUEST_BODY_UNREADABLE'],
    ['stream.not.readable', 500, 'Request body could not be read', 'REQUEST_BODY_UNREADABLE'],
    ['querystring.parse.rangeError', 400, 'Request body is nested too deeply', 'REQUEST_BODY_TOO_DEEP'],
  ] as const)('answers body-parser failure %s with status %i and a fixed message', (type, status, text, code) => {
    for (const nodeEnv of ['production', 'development']) {
      const error = Object.assign(new Error(`parser quoted ${SENTINEL}`), { type, status, statusCode: status, expose: status < 500 })
      const sent: { status?: number; body?: unknown } = {}
      const res = {
        headersSent: false,
        status(value: number) { sent.status = value; return this },
        json(body: unknown) { sent.body = body; return this },
      }
      const next = vi.fn()

      correlationErrorHandler({ error: vi.fn() }, nodeEnv)(
        error,
        { method: 'POST', path: '/boom', correlationId: 'table-trace' } as any,
        res as any,
        next,
      )

      expect(next, nodeEnv).not.toHaveBeenCalled()
      expect(sent.status, nodeEnv).toBe(status)
      expect(JSON.stringify(sent.body), nodeEnv).not.toContain(SENTINEL)
      // 5xx keeps the existing shaping: a generic `error`, and no `message` in production.
      expect(sent.body, nodeEnv).toEqual(status >= 500
        ? { success: false, error: 'Internal Server Error', message: nodeEnv === 'production' ? undefined : text, code, correlationId: 'table-trace' }
        : { success: false, error: text, message: text, code, correlationId: 'table-trace' })
    }
  })

  it('still answers other 4xx errors with their own message and no code', async () => {
    const app = express()
    app.use(correlationIdMiddleware)
    app.get('/missing', () => {
      throw Object.assign(new Error('Widget 42 not found'), { status: 404 })
    })
    app.get('/typed/:type', (req) => {
      throw Object.assign(new Error(`Field ${req.params.type} is invalid`), { status: 400, type: req.params.type })
    })
    app.use(correlationErrorHandler({ error: vi.fn() }, 'production'))
    pinned.setApp(app)

    const missing = await request(pinned.url()).get('/missing').set('X-Correlation-ID', 'not-found-trace')
    expect(missing.status).toBe(404)
    expect(missing.body).toEqual({
      success: false,
      error: 'Widget 42 not found',
      message: 'Widget 42 not found',
      correlationId: 'not-found-trace',
    })

    // A type outside the closed list, including near misses and names every object inherits, is not a parser failure.
    for (const type of ['entity.parse', 'Entity.Parse.Failed', 'toString', '__proto__']) {
      const res = await request(pinned.url()).get(`/typed/${type}`).set('X-Correlation-ID', 'typed-trace')
      expect(res.status, type).toBe(400)
      expect(res.body, type).toEqual({
        success: false,
        error: `Field ${type} is invalid`,
        message: `Field ${type} is invalid`,
        correlationId: 'typed-trace',
      })
    }
  })

  it('keeps the 500 answer: no error text in production, the message outside production', async () => {
    for (const nodeEnv of ['production', 'development']) {
      const app = express()
      app.use(correlationIdMiddleware)
      app.get('/boom', () => {
        throw new Error('db exploded at row 7')
      })
      app.use(correlationErrorHandler({ error: vi.fn() }, nodeEnv))
      pinned.setApp(app)

      const res = await request(pinned.url()).get('/boom').set('X-Correlation-ID', 'server-trace')
      expect(res.status, nodeEnv).toBe(500)
      if (nodeEnv === 'production') {
        expect(res.text, nodeEnv).not.toContain('db exploded')
        expect(res.body, nodeEnv).toEqual({ success: false, error: 'Internal Server Error', correlationId: 'server-trace' })
      } else {
        expect(res.body, nodeEnv).toEqual({
          success: false,
          error: 'Internal Server Error',
          message: 'db exploded at row 7',
          correlationId: 'server-trace',
        })
      }
    }
  })

  it('delegates to next when headers were already sent', () => {
    const logger = { error: vi.fn() }
    const handler = correlationErrorHandler(logger)
    const error = new Error('late failure')
    const next = vi.fn()

    handler(
      error,
      { method: 'GET', path: '/stream', correlationId: 'sent-trace' } as any,
      { headersSent: true } as any,
      next,
    )

    expect(next).toHaveBeenCalledWith(error)
  })
})
