import express, { type Express, type Request, type Response } from 'express'
import request from 'supertest'
import { expect, it, vi } from 'vitest'
import { MetaSheetServer } from '../../src/index'
import { markRequestStrict } from '../../src/org/multi-org-mode'
import type { PluginContext } from '../../src/types/plugin'
import { usePinnedServer } from '../utils/pinned-server'

const pinned = usePinnedServer()

it.each(['plugin-view-gantt', 'plugin-audit-logger'])('closes %s at a plugin-selected alias, including after re-registration', async name => {
  const host = new MetaSheetServer({ port: 0 }) as unknown as {
    app: Express
    createPluginContext(loaded: unknown): PluginContext
  }
  // Exercise only the plugin bridge. The path has no matching core mount.
  let strict = true
  host.app = express()
  host.app.use((req, _res, next) => {
    markRequestStrict(req, strict)
    next()
  })
  pinned.setApp(host.app)
  const { api } = host.createPluginContext({ manifest: { name, version: '0.0.0' }, path: '/' + name })
  const path = '/api/plugin-alias/:id'
  const handler = vi.fn((_req: Request, res: Response) => { res.sendStatus(204) })
  api.http.addRoute('GET', path, handler)
  const get = () => request(pinned.url()).get('/api/plugin-alias/example')
  expect.soft((await get()).body.error?.code).toBe('SURFACE_DISABLED_IN_MULTI_ORG')
  api.http.removeRoute(path)
  api.http.addRoute('GET', path, handler)
  expect.soft((await get()).status).toBe(404)
  expect.soft(handler).not.toHaveBeenCalled()
  strict = false
  expect((await get()).status).toBe(204)
  expect(handler).toHaveBeenCalledTimes(1)
  api.http.removeRoute(path)
  strict = true
  host.app.get(path, (_req, res) => { res.sendStatus(200) })
  expect((await get()).status).toBe(200)
})
