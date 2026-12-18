/**
 * middleware/request-id.ts — validated `X-Request-ID` echo and the `/api` JSON 404 fallback
 * (#6867 / #6868), plus the index.ts wiring that puts them in the real pipeline.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'
import {
  REQUEST_ID_HEADER,
  applyRequestId,
  isSafeRequestId,
  resolveRequestId,
  withApiJsonNotFound,
} from '../../src/middleware/request-id'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function buildApp() {
  const app = express()
  const seen: Array<string | undefined> = []
  app.use((req: Request, res: Response, next: NextFunction) => {
    applyRequestId(req, res, resolveRequestId(req.headers['x-request-id']))
    next()
  })
  app.use(express.json())
  app.get('/api/known', (req, res) => {
    seen.push(req.headers['x-request-id'] as string | undefined)
    res.json({ ok: true })
  })
  app.get('/api/boom', (_req, _res, next) => next(Object.assign(new Error('secret detail'), { status: 418 })))
  app.get('/api/stream-fail', (_req, res, next) => {
    res.setHeader('Content-Type', 'application/octet-stream')
    res.write('partial-')
    next(new Error('stream broke'))
  })
  app.get('/plain', (_req, res) => res.send('plain'))
  return { app, seen }
}

describe('resolveRequestId', () => {
  it('keeps a well-formed client id', () => {
    expect(resolveRequestId('web-1a2b3c4d')).toBe('web-1a2b3c4d')
    expect(resolveRequestId(['abc.DEF:1_2-3', 'second'])).toBe('abc.DEF:1_2-3')
  })

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['too long', 'a'.repeat(129)],
    ['log injection', 'abc\nlevel=error'],
    ['markup', '<script>'],
    ['spaces', 'a b'],
    ['non-string', 42],
  ])('replaces a %s id with a fresh UUID', (_label, value) => {
    const id = resolveRequestId(value)
    expect(id).toMatch(UUID)
    expect(isSafeRequestId(id)).toBe(true)
  })
})

describe('X-Request-ID echo', () => {
  // #4154: one pinned listener per suite file, the same as the block below.
  const pinned = usePinnedServer()
  let seen: Array<string | undefined> = []
  beforeEach(() => {
    const built = buildApp()
    seen = built.seen
    pinned.setApp(built.app)
  })

  it('echoes a valid client id and hands the same id to downstream readers', async () => {
    const res = await request(pinned.url()).get('/api/known').set('x-request-id', 'web-abcdef12')
    expect(res.status).toBe(200)
    expect(res.headers['x-request-id']).toBe('web-abcdef12')
    expect(seen).toEqual(['web-abcdef12'])
  })

  it('never echoes or forwards an unsafe client id', async () => {
    const res = await request(pinned.url()).get('/api/known').set('x-request-id', '<img src=x>')
    expect(res.headers['x-request-id']).toMatch(UUID)
    expect(seen[0]).toBe(res.headers['x-request-id'])
  })

  it('stamps a generated id when the client sent none', async () => {
    const res = await request(pinned.url()).get('/api/known')
    expect(res.headers[REQUEST_ID_HEADER.toLowerCase()]).toMatch(UUID)
  })
})

describe('withApiJsonNotFound', () => {
  // #4154: one pinned listener per suite; the app under it is swapped per test.
  const pinned = usePinnedServer()
  beforeEach(() => {
    pinned.setApp(withApiJsonNotFound(buildApp().app))
  })
  afterEach(() => pinned.setApp(withApiJsonNotFound(buildApp().app)))

  it.each(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as const)('answers an unmatched %s /api route with JSON 404 and the request id', async (method) => {
    const res = await request(pinned.url())[method.toLowerCase() as 'get']('/api/__no_such_route__/x?q=1')
      .set('x-request-id', 'web-0011223344')
    expect(res.status).toBe(404)
    expect(res.headers['content-type']).toMatch(/^application\/json/)
    expect(res.headers['x-request-id']).toBe('web-0011223344')
    expect(res.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'API route not found' } })
  })

  it('does not shadow a route registered after the server was created (runtime plugin routes)', async () => {
    const { app } = buildApp()
    pinned.setApp(withApiJsonNotFound(app))
    app.get('/api/late-plugin-route', (_req, res) => res.json({ ok: true, late: true }))
    const res = await request(pinned.url()).get('/api/late-plugin-route')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, late: true })
  })

  it('keeps matched routes and non-API 404s unchanged', async () => {
    expect((await request(pinned.url()).get('/api/known')).body).toEqual({ ok: true })
    expect((await request(pinned.url()).get('/plain')).text).toBe('plain')
    const html404 = await request(pinned.url()).get('/not-api')
    expect(html404.status).toBe(404)
    expect(html404.headers['content-type']).toMatch(/^text\/html/)
  })

  it('does not treat a lookalike prefix as API', async () => {
    const res = await request(pinned.url()).get('/apifoo')
    expect(res.status).toBe(404)
    expect(res.headers['content-type']).toMatch(/^text\/html/)
  })

  it('drops the connection when an /api response already started and then failed (no clean truncated body)', async () => {
    const outcome = await request(pinned.url()).get('/api/stream-fail').then(
      (res) => ({ ok: true as const, status: res.status }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    expect(outcome.ok).toBe(false)
  })

  it('answers an unhandled /api error as JSON without leaking its message', async () => {
    const res = await request(pinned.url()).get('/api/boom')
    expect(res.status).toBe(418)
    expect(res.headers['content-type']).toMatch(/^application\/json/)
    expect(res.body).toEqual({ ok: false, error: { code: 'REQUEST_ERROR', message: 'Request error' } })
    expect(res.text).not.toContain('secret detail')
  })
})

describe('index.ts wiring', () => {
  const source = readFileSync(join(__dirname, '../../src/index.ts'), 'utf8')

  it('creates the HTTP server through the JSON 404 listener', () => {
    expect(source).toContain('this.httpServer = createServer(withApiJsonNotFound(this.app))')
    expect(source).not.toContain('createServer(this.app)')
  })

  it('validates the client id before it reaches the log context', () => {
    expect(source).toContain("const requestId = applyRequestId(req, res, resolveRequestId(req.headers['x-request-id']))")
    expect(source).not.toMatch(/\(req\.headers\['x-request-id'\] as string\) \|\| crypto\.randomUUID\(\)/)
  })
})
