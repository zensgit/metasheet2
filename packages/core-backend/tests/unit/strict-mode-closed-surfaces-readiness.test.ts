/** MO-H13: the readiness report reads from the running server whether the surfaces that close in strict mode are closed. */
import express from 'express'
import { describe, expect, it } from 'vitest'
import { canMatchFrom } from '../../src/org/path-expression'
import { CLOSED_SURFACE_MOUNTS, CLOSED_SURFACE_PLUGINS, readClosedSurfaces, strictModeSurfaceGate } from '../../src/org/strict-mode-surface-gate'

const answer: express.RequestHandler = (_req, res) => { res.end() }
const routerWith = (...paths: Array<string | RegExp>) => { const router = express.Router(); for (const path of paths) router.get(path, answer); return router }
const routerAt = (path: string, inner: express.Router) => { const router = express.Router(); router.use(path, inner); return router }

describe('closed surfaces of a running server', () => {
  it('are closed where the gate comes before every route that serves one', () => {
    const app = express()
    app.use(express.json())
    app.use('/api/elearning', routerWith('/courses'))
    // Under a path that closed surfaces lie under as well, and beside them: the whole path of a route decides.
    app.use('/api', routerWith('/elearning/courses', '/viewsets', '/changes-of-shift'))
    app.use('/api', routerAt('/v2', routerAt('/reports', routerWith('/logs', '/:id'))))
    app.use('/api/snapshots', express.Router())
    app.use('/assets', routerWith('/*'))
    app.get(/^\/health/, answer)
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
    ['a router at the closed path', app => { app.use('/api/snapshots', routerWith('/:id')) }, '/api/snapshots/:id'],
    ['a router above the closed path', app => { app.use('/api', routerWith('/snapshots/:id')) }, '/api/snapshots/:id'],
    ['a router below the closed path', app => { app.use('/api/snapshots/export', routerWith('/')) }, '/api/snapshots/export'],
    ['a router two levels down', app => { app.use('/api', routerAt('/v2', routerAt('/audit', routerWith('/logs')))) }, '/api/v2/audit/logs'],
    ['a router at several paths', app => { app.use(['/api/other', '/api/gantt'], routerWith('/tasks')) }, '/api/gantt/tasks'],
    ['a router at a path in other letters', app => { app.use('/API/Snapshots', routerWith('/:id')) }, '/API/Snapshots/:id'],
    ['a router at a path with a parameter', app => { app.use('/api/:kind', routerWith('/:id')) }, '/api/:any/:id'],
    ['a route with a parameter in its place', app => { app.use('/api/v2', routerWith('/:kind/logs')) }, '/api/v2/:kind/logs'],
    ['a route for everything', app => { app.get('*', answer) }, '*'],
    ['a route for everything below', app => { app.use('/api', routerWith('/*')) }, '/api/*'],
    ['a route written as an expression', app => { app.get(/^\/api\/snapshots\/\d+$/, answer) }, '/api/snapshots'],
    ['an expression below a path', app => { app.use('/api', routerWith(/^\/snapshots\/\d+/)) }, '/api/snapshots'],
    ['an expression below a path with a parameter', app => { app.use('/api/v2/:kind', routerWith(/^\/logs$/)) }, '/api/v2/audit'],
    ['an expression below a closed path', app => { app.use('/api/views', routerWith(/^\/\d+$/)) }, '/api/views'],
    ['an expression with a group after the path', app => { app.get(/^\/api\/views(?:\/([0-9a-f]{8}))$/, answer) }, '/api/views'],
    ['an expression with a choice in its place', app => { app.get(/^\/api\/(?:views|other)\/\d+$/, answer) }, '/api/views'],
    ['an expression with a letter that may be missing', app => { app.get(/^\/api\/viewsx?\/[0-9a-f]{8}$/, answer) }, '/api/views'],
    ['a router at an expression', app => { app.use(/^\/api\/snapsh/, routerWith('/ots')) }, '/api/snapshots'],
    ['a router within a router', app => { const outer = express.Router(); outer.use(routerWith('/api/plm/items')); app.use(outer) }, '/api/plm/items'],
  ])('are not where %s stands before it', (_name, serve, path) => {
    const app = express()
    serve(app)
    app.use(strictModeSurfaceGate)
    expect(readClosedSurfaces(app)).toMatchObject({ gateMounted: true, servedBeforeGate: [path], met: false })
  })

  // Expressions that take the same paths get the same answer, however they are written: only what they take decides.
  it.each<[string, Array<string | RegExp>]>([
    ['/api/viewsets', ['/api/viewsets', /^\/api\/viewsets/, /^\/api\/view(?:sets)/, /^\/api\/views[e]ts\/?$/]],
    ['/api/viewsets/:id', ['/api/viewsets/:id', /^\/api\/viewsets\/\d+$/, /^\/api\/viewsets(?:\/[0-9]+)$/]],
    ['/api/views and a number', [
      '/api/views2', /^\/api\/views\d+$/, /^\/api\/views[0-9]+$/, /^\/api\/views(\d+)$/, /^\/api\/views(?:\d)+$/, /^\/api\/views\d\d*$/,
      /^\/api\/views\d{1,}$/, /^\/api\/views(?=\d)\d+$/, /^\/api\/views[^\D]+\/x$/, /^\/api\/views[\u0030-\x39]+/,
    ]],
    ['/api/views and a letter', ['/api/viewsx', /^\/api\/views\w$/, /^\/api\/views[a-z]$/i, /^\/api\/views[^\/]$/]],
    ['/api/views.json', ['/api/views.json', /^\/api\/views\.json$/, /^\/api\/views[.]json$/, /^\/api\/views\.(?:json|xml)$/]],
    ['/api/changes-of-shift', ['/api/changes-of-shift', /^\/api\/changes-of-shift(?:\/|$)/, /^\/api\/changes(?:-of)-shift/, /^\/api\/changes[-]of-shift\b/]],
    ['/api/v2/auditors', ['/api/v2/auditors', /^\/api\/v2\/auditors\/?$/, /^\/api\/v\d\/audit(ors)\/?$/]],
    ['/api/view', ['/api/view', /^\/api\/view$/, /^\/api\/view(?:er|ing)?\/\d+$/]],
    ['/shop/api/views', ['/shop/api/views', /^\/shop\/api\/views$/, /^\/(?:shop|store)\/api\/views/]],
  ])('are closed where %s stands before the gate, in every way to write it', (_name, ways) => {
    for (const written of ways) {
      const app = express()
      app.get(written, answer)
      app.use(strictModeSurfaceGate)
      expect.soft(readClosedSurfaces(app), String(written)).toMatchObject({ servedBeforeGate: [], met: true })
    }
  })

  it.each<[string, Array<string | RegExp>]>([
    ['the path itself', [/^\/api\/views$/, /^\/api\/view[s]$/, /^\/api\/view(?:s)$/, /^\/api\/views?$/, /^\/api\/view\x73$/, /^\/API\/VIEWS\/?$/]],
    ['a number below it', [
      /^\/api\/views\/\d+$/, /^\/api\/views\/[0-9]+$/, /^\/api\/views(?:\/\d+)$/, /^\/api\/views[/]\d{1,8}$/, /^\/api\/views\/(?<id>\d+)$/,
      /^\/api\/(?:views|viewsets)\/\d+$/,
    ]],
    ['whatever follows', [/^\/api\/views/, /^\/api\/views\b/, /^\/api\/views(?:\/|$)/, /^\/api\/views(?!ets)/, /^\/api\/views.*$/]],
    ['one segment of any name', [/^\/api\/[^/]+$/, /^\/api\/\w+$/, /^\/api\/[a-z]{5}$/, /^(?:\/[a-z]+){2}$/]],
    ['an expression that begins anywhere', [/views/, /\/config$/, /^.*$/]],
    ['one that cannot be followed', [/^\/api\/(\w)iew\1$/, /^\/api\/\p{L}+$/u]],
    ['a path with a group', ['/api/view(s)?', '/api/view(s|er)', '/api/views+', '/api/v*', '/api/:kind(views|plm)/:id']],
  ])('are not where %s stands before it, in every way to write it', (_name, ways) => {
    for (const written of ways) {
      const app = express()
      app.get(written, answer)
      app.use(strictModeSurfaceGate)
      const { servedBeforeGate, met } = readClosedSurfaces(app)
      expect.soft([met, servedBeforeGate.includes(written instanceof RegExp ? '/api/views' : written)], String(written)).toEqual([false, true])
    }
  })

  it('never miss a path that an expression takes', () => {
    const parts = ['\\/', '\\/api', 'v', 'view', 'views', 's', 's?', '\\d', '[0-9]+', '[^\\/]+', '\\w*', '(?:\\/|$)', '$', '.*', '(views|plm)', '(?:\\/v2)?', 'audit', '|', 'changes', '-of-shift', '(?:\\/x){0,2}', 's{2}']
    let seed = 7
    const next = (below: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed >> 8) % below }
    const paths = CLOSED_SURFACE_MOUNTS.map(mount => [mount, ['', '/', '/1', '/x/x', '/config'].flatMap(below => [mount + below, mount.replace('/', '//') + below])] as const)
    const missed: string[] = []
    let taken = 0
    for (let n = 0; n < 1500; n += 1) {
      const source = `^\\/api\\/${Array.from({ length: 1 + next(5) }, () => parts[next(parts.length)]).join('')}`
      const expression = new RegExp(source)
      for (const [mount, below] of paths) {
        if (!below.some(path => expression.test(path))) continue
        taken += 1
        if (!canMatchFrom(expression, mount)) missed.push(`${source} ${mount}`)
      }
    }
    expect(missed).toEqual([])
    expect(taken).toBeGreaterThan(1000)
  })

  it('are not without the gate, and not where there is no server to look at', () => {
    const app = express()
    app.get('/health', answer)
    expect(readClosedSurfaces(app)).toMatchObject({ gateMounted: false, servedBeforeGate: [], met: false })
    expect(readClosedSurfaces(undefined)).toMatchObject({ gateMounted: false, met: false })
  })
})
