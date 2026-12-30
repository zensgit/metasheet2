/** MO-H13: the readiness report reads from the running server whether the surfaces that close in strict mode are closed. */
import express from 'express'
import { describe, expect, it } from 'vitest'
import { CLOSED_SURFACE_MOUNTS, CLOSED_SURFACE_PLUGINS, readClosedSurfaces, strictModeSurfaceGate } from '../../src/org/strict-mode-surface-gate'

const answer: express.RequestHandler = (_req, res) => { res.end() }
const routerWith = (path: string) => { const router = express.Router(); router.get(path, answer); return router }

describe('closed surfaces of a running server', () => {
  it('are closed where the gate comes before every route that serves one', () => {
    const app = express()
    app.use(express.json())
    app.use('/api/elearning', routerWith('/courses'))
    app.get('/health', answer)
    app.use(strictModeSurfaceGate)
    app.use(routerWith('/api/views/:id'))
    app.use('/api/changes', routerWith('/:id/deploy'))
    expect(readClosedSurfaces(app)).toEqual({
      mounts: [...CLOSED_SURFACE_MOUNTS], plugins: [...CLOSED_SURFACE_PLUGINS], gateMounted: true, servedBeforeGate: [], met: true,
    })
  })

  it.each<[string, (app: express.Express) => void, string]>([
    ['a route', app => { app.get('/api/views/:id/config', answer) }, '/api/views/:id/config'],
    ['a route with several paths', app => { app.get(['/other', '/api/gantt/tasks'], answer) }, '/api/gantt/tasks'],
    ['a router that says the whole path', app => { app.use(routerWith('/api/changes/:id/deploy')) }, '/api/changes/:id/deploy'],
    ['a router at the closed path', app => { app.use('/api/snapshots', routerWith('/:id')) }, '/api/snapshots'],
    ['a router within a router', app => { const outer = express.Router(); outer.use(routerWith('/api/plm/items')); app.use(outer) }, '/api/plm/items'],
  ])('are not where %s stands before it', (_name, serve, path) => {
    const app = express()
    serve(app)
    app.use(strictModeSurfaceGate)
    expect(readClosedSurfaces(app)).toMatchObject({ gateMounted: true, servedBeforeGate: [path], met: false })
  })

  it('are not without the gate, and not where there is no server to look at', () => {
    const app = express()
    app.get('/health', answer)
    expect(readClosedSurfaces(app)).toMatchObject({ gateMounted: false, servedBeforeGate: [], met: false })
    expect(readClosedSurfaces(undefined)).toMatchObject({ gateMounted: false, met: false })
  })
})
