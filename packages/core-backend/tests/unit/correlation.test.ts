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
