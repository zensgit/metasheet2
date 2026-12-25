/** A rejected async handler answers 500 and the process lives on (#4640). */
import { spawn } from 'node:child_process'
import path from 'node:path'

import express, { type ErrorRequestHandler, type Express } from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'

import { correlationErrorHandler } from '../../src/middleware/correlation'
import { usePinnedServer } from '../utils/pinned-server'

const ROOT = path.resolve(__dirname, '../..')
const CHILD = path.join(__dirname, '../helpers/express-async-rejection-child.ts')
const pinned = usePinnedServer()
const MARKER = 'marker-that-must-not-leak'

function reject(): Promise<never> {
  return Promise.reject(Object.assign(new Error(MARKER), { status: 400 }))
}

function serve(mount: (app: Express) => void, nodeEnv = 'development'): void {
  const app = express()
  mount(app)
  app.get('/ok', (_req, res) => { res.json({ ok: true }) })
  app.use(correlationErrorHandler({ error: vi.fn() }, nodeEnv))
  pinned.setApp(app)
}

const SHAPES: Record<string, (app: Express) => void> = {
  'an async handler': (app) => { app.get('/boom', async () => { await reject() }) },
  'a handler returning a promise': (app) => { app.get('/boom', () => reject() as never) },
  'an async middleware': (app) => { app.use('/boom', async () => { await reject() }) },
  'a sub-router': (app) => { const router = express.Router(); router.get('/', async () => { await reject() }); app.use('/boom', router) },
  'app.route': (app) => { app.route('/boom').get(async () => { await reject() }) },
  'an async error handler': (app) => {
    app.get('/boom', () => { throw new Error('first') })
    app.use((async (_err, _req, _res, _next) => { await reject() }) as ErrorRequestHandler)
  },
}

describe('async route rejections', () => {
  for (const [name, mount] of Object.entries(SHAPES)) {
    for (const nodeEnv of ['development', 'production']) {
      it(`${name} (${nodeEnv}): 500 with a fixed text, and the server still answers`, async () => {
        serve(mount, nodeEnv)
        const failed = await request(pinned.url()).get('/boom').timeout(3_000)
        expect(failed.status).toBe(500)
        expect(failed.text).not.toContain(MARKER)
        expect((await request(pinned.url()).get('/ok')).status).toBe(200)
      })
    }
  }

  it('keeps a synchronous error and its status as they were', async () => {
    serve((a) => { a.get('/boom', () => { throw Object.assign(new Error('bad input'), { status: 400 }) }) })
    const failed = await request(pinned.url()).get('/boom')
    expect(failed.status).toBe(400)
    expect(failed.body.error).toBe('bad input')
  })

  it('closes the connection when the headers were already sent', async () => {
    serve((a) => { a.get('/boom', async (_req, res) => { res.write('partial'); await reject() }) })
    await expect(request(pinned.url()).get('/boom').timeout(3_000)).rejects.toThrow(/aborted|hang up|ECONNRESET/)
    expect((await request(pinned.url()).get('/ok')).status).toBe(200)
  })

  it('leaves a finished response alone', async () => {
    serve((a) => { a.get('/boom', async (_req, res) => { res.json({ done: true }); await reject() }) })
    expect((await request(pinned.url()).get('/boom')).body).toEqual({ done: true })
  })

  it('does not answer twice when the handler had already passed the request on', async () => {
    serve((a) => {
      a.use('/boom', async (_req, _res, next) => { next(); await reject() })
      a.get('/boom', (_req, res) => { setTimeout(() => res.json({ late: true }), 50) })
    })
    const response = await request(pinned.url()).get('/boom')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ late: true })
  })

  const run = (...args: string[]) => new Promise<{ code: number | null; output: string }>((resolve, fail) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CHILD, ...args], { cwd: ROOT, env: { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'info' } })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.once('error', fail)
    child.once('close', (code) => resolve({ code, output }))
  })

  it('without the module the same request ends the process', async () => {
    const { code, output } = await run('bare')
    expect(code).toBe(1)
    expect(output).not.toContain('BOOM=')
  }, 60_000)

  it('with it the process answers 500 and then 200, and logs the code and place but not the text', async () => {
    const { code, output } = await run('installed')
    expect(output).toContain('BOOM=500 OK=200')
    expect(code).toBe(0)
    expect(output).toContain('Async handler rejected: GET (Error ECONNREFUSED)')
    expect(output).toContain('express-async-rejection-child.ts')
    expect(output).not.toMatch(/secret-host|secret-user/)
  }, 60_000)

  it('answers even when the rejected value cannot be turned into text', async () => {
    const { code, output } = await run('installed', 'odd')
    expect(output).toContain('BOOM=500 OK=200')
    expect(code).toBe(0)
  }, 60_000)
})
