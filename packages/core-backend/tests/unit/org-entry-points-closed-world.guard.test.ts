/**
 * MO-S2a closed world (ADR v5 C.1): the entry manifest names every entry of the server, and nothing else.
 *
 * The server is built the way production builds it (every mounting switch on, every bundled plugin loaded), its router
 * stack and plugin registries are walked, and the files it can load are scanned. Both directions are asserted, as in
 * admin-mounts-write-gate-guard.test.ts: an entry that is not in the manifest reds, and a row with no entry reds.
 * The `auth` column is not taken on trust: every HTTP row is asked without credentials.
 *
 * No database: nothing here needs one, so this runs in the unit lanes. Behaviour per organization is
 * tests/integration/org-entry-points-matrix.db.test.ts.
 */
import http from 'node:http'
import { beforeAll, describe, expect, it } from 'vitest'
import { collectRuntimeInventory, type RuntimeInventory } from '../org-isolation/entry-points/collect-runtime'
import { concretePath, gateClass } from '../org-isolation/entry-points/gate'
import { OPEN_WRITE_PROBES } from '../org-isolation/entry-points/probes'
import { entryRows, httpRows, MERGED_SLICES, type EntryRow } from '../org-isolation/entry-points/rows'
import { nonHttpEntryIds, runtimeSourceFiles, scanSource, type SourceSite, type StaticScan } from '../org-isolation/entry-points/scan-static'
import { FAMILIES, MIDDLEWARE_LAYERS } from '../org-isolation/manifests/entry-points'
import { OPEN_WRITE_CASES, READ_CASES, SEALED_WRITE_CASES } from '../org-isolation/manifests/matrix-expectations'

/**
 * Registration sites the walk cannot reach, each with why. A site that becomes reachable (or disappears) reds, so
 * nothing stays exempt by habit. Keyed without line numbers.
 */
const UNREACHED_ROUTE_SITES: Readonly<Record<string, string>> = {
  'packages/core-backend/src/gateway/APIGateway.ts APIGateway.registerEndpoint this.router[method](endpoint.path)':
    'dynamic gateway endpoints; nothing calls registerEndpoint on the running gateway',
  'packages/core-backend/src/index.ts MetaSheetServer.createCoreAPI.addRoute this.app[methodLower](path)':
    'the core API addRoute; a plugin context replaces it with registerPluginRoute, and nothing else calls it',
  'packages/core-backend/src/routes/admin-user-batch.ts registerAdminUserBatchRoutes router.post(/api/admin/users/batch/create)':
    'not called: admin-users.ts registers the batch routes itself and imports only the handlers',
  'packages/core-backend/src/routes/admin-user-batch.ts registerAdminUserBatchRoutes router.post(/api/admin/users/batch/update)':
    'not called: see above',
  'packages/core-backend/src/routes/admin-user-batch.ts registerAdminUserBatchRoutes router.post(/api/admin/users/batch/disable)':
    'not called: see above',
  'packages/core-backend/src/routes/admin-user-batch.ts registerAdminUserBatchRoutes router.post(/api/admin/users/batch/delete)':
    'not called: see above',
  'plugins/sample-basic/index.cjs install ctx.api.http.addRoute(get)':
    'the plugin loader calls activate, never install',
}

/** `app.use`/`router.use` sites the walk cannot reach: the other branch of a switch, or a fallback. */
const UNREACHED_USE_SITES: Readonly<Record<string, string>> = {
  'packages/core-backend/src/gateway/APIGateway.ts APIGateway.setupMiddleware this.router.use(this.corsMiddleware())':
    'gateway middleware behind its own config, off as index.ts builds it',
  'packages/core-backend/src/gateway/APIGateway.ts APIGateway.setupMiddleware this.router.use(this.loggingMiddleware())':
    'gateway middleware behind its own config, off as index.ts builds it',
  'packages/core-backend/src/gateway/APIGateway.ts APIGateway.setupMiddleware this.router.use(this.metricsMiddleware())':
    'gateway middleware behind its own config, off as index.ts builds it',
  'packages/core-backend/src/index.ts MetaSheetServer.setupMiddleware this.app.use(/api/plm-workbench)':
    'the PLM-off branch: answers a fixed "disabled" for the same prefixes',
  'packages/core-backend/src/index.ts MetaSheetServer.setupMiddleware this.app.use(/api/plm-embed)':
    'the PLM-off branch',
  'packages/core-backend/src/index.ts MetaSheetServer.setupMiddleware this.app.use(/api/federation/plm)':
    'the PLM-off branch',
  'packages/core-backend/src/index.ts MetaSheetServer.setupMiddleware this.app.use(/api/federation/import/plm)':
    'the PLM-off branch',
  'packages/core-backend/src/routes/comments.ts commentsRouter router.use(/api/comments)':
    'the fallback when the container has no comment service',
}

/** MX-36: files with routes that nothing mounts. Mounting one puts its sites in the walk; this says it has not been. */
const UNMOUNTED_ROUTE_FILES = [
  'packages/core-backend/src/routes/admin-directory-feishu.ts',
  'packages/core-backend/src/routes/admin-grant-proofs.ts',
  'packages/core-backend/src/routes/metrics-demo.ts',
]

/** One request per registration; a second registration of the same method and path cannot be reached. */
const askedRows = (): EntryRow[] => httpRows()
  .filter(row => row.kind === 'route' && !/ #\d+$/.test(row.key) && !NOT_ASKED.includes(row.key))

/**
 * Data rows that have no object-level case yet, per family (attendance rows are the AOI ADR's to prove and are not
 * counted here). Every session row already has its gate case; these still owe the object assertions.
 */
const PENDING_OBJECT_CASES: Readonly<Record<string, number>> = {
  'MX-01': 21, 'MX-02': 1, 'MX-03': 28, 'MX-04': 13, 'MX-05': 7, 'MX-06': 7, 'MX-08': 1, 'MX-10': 6,
  'MX-11': 3, 'MX-12': 18, 'MX-13': 45, 'MX-14': 7, 'MX-15': 2, 'MX-16': 32, 'MX-17': 7, 'MX-18': 201,
  'MX-19': 6, 'MX-20': 18, 'MX-21': 96, 'MX-22': 15, 'MX-23': 19, 'MX-24': 7, 'MX-25': 10, 'MX-26': 30,
  'MX-27': 2, 'MX-28': 97, 'MX-29': 9, 'MX-30': 9, 'MX-31': 17, 'MX-32': 35, 'MX-33': 68, 'MX-34': 7,
  'MX-37': 8, 'MX-38': 2, 'MX-39': 9, 'MX-40': 214, 'MX-42': 70, 'MX-43': 8, 'MX-44': 9, 'MX-50': 6,
  'MX-51': 9, 'MX-52': 18, 'MX-53': 12, 'MX-54': 1, 'MX-55': 7, 'MX-56': 2, 'MX-60': 2, 'MX-61': 11,
  'MX-62': 10, 'MX-63': 1, 'MX-65': 5, 'MX-66': 4, 'MX-68': 3,
}

const siteKey = (site: SourceSite): string => `${site.file} ${site.within} ${site.callee}(${site.arg})`

let runtime: RuntimeInventory
let scan: StaticScan
let loadedFiles: string[]
const unauthenticated = new Map<string, number>()

/**
 * Not asked without credentials: the development token route writes a session before it answers, and without a database
 * that write rejects outside the handler. It is not mounted in production.
 */
const NOT_ASKED: readonly string[] = ['GET /api/auth/dev-token']

function ask(port: number, method: string, path: string): Promise<number> {
  return new Promise((resolve) => {
    // A JSON body on writes: one surface refuses any other content type before it looks at the credentials.
    const body = method === 'GET' || method === 'HEAD' ? undefined : '{}'
    const headers = body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}
    const request = http.request({ host: '127.0.0.1', port, method, path, headers, timeout: 8_000 }, (response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    })
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve(0))
    request.end(body)
  })
}

/** The keys the running server implies: its registrations, plus the other ways into them. */
function runtimeHttpKeys(inventory: RuntimeInventory): string[] {
  const override = inventory.layers.find(layer => layer.name === 'methodOverrideMiddleware')
  if (!override) throw new Error('the DELETE method override is not mounted')
  const seen = new Map<string, number>()
  return inventory.routes.flatMap((route) => {
    const pair = `${route.method} ${route.path}`
    const count = (seen.get(pair) ?? 0) + 1
    seen.set(pair, count)
    const key = count === 1 ? pair : `${pair} #${count}`
    const gate = gateClass(route.method, route.path)
    const keys = [key]
    // Rewritten only once a session has set req.user, and only for what the override middleware sits above.
    if (route.method === 'DELETE' && (gate === 'session' || gate === 'oapi') && route.order > override.order) keys.push(`OVERRIDE ${key}`)
    if (gate === 'oapi') keys.push(`TOKEN ${key}`)
    if (gate === 'form') keys.push(`FORM ${key}`)
    return keys
  })
}

function difference(left: readonly string[], right: readonly string[]): string[] {
  const other = new Set(right)
  return [...new Set(left)].filter(item => !other.has(item)).sort()
}

beforeAll(async () => {
  runtime = await collectRuntimeInventory({
    whileRunning: async (port) => {
      const rows = askedRows()
      for (let index = 0; index < rows.length; index += 25) {
        await Promise.all(rows.slice(index, index + 25).map(async (row) => {
          unauthenticated.set(row.key, await ask(port, row.method === '_ALL' ? 'GET' : row.method!, concretePath(row.path!)))
        }))
      }
    },
  })
  scan = scanSource()
  loadedFiles = runtimeSourceFiles()
}, 240_000)

describe('HTTP: the running server and the manifest name the same entries', () => {
  it('every registration, override twin, API-token way and public-form way has a row', () => {
    const missing = difference(runtimeHttpKeys(runtime), httpRows().map(row => row.key))
    expect(missing, 'entries without a row: add them to tests/org-isolation/manifests/entry-points.ts under their family').toEqual([])
  })

  it('no row outlives its entry', () => {
    const dead = difference(httpRows().map(row => row.key), runtimeHttpKeys(runtime))
    expect(dead, 'rows whose entry the server no longer has: delete or rename them').toEqual([])
  })

  it('every non-route layer of the router stack is named, with its count', () => {
    const actual: Record<string, number> = {}
    for (const layer of runtime.layers) {
      const key = `${layer.mount} ${layer.name} ${layer.site.replace('packages/core-backend/', '')}`
      actual[key] = (actual[key] ?? 0) + 1
    }
    expect(actual, 'a handler added with `use` answers requests without a route: name it in MIDDLEWARE_LAYERS').toEqual({ ...MIDDLEWARE_LAYERS })
  })

  it('the walk saw a whole server: every bundled plugin loaded and each source of routes is there', () => {
    const inactive = Object.entries(runtime.plugins).filter(([, status]) => status !== 'active').map(([name]) => name)
    // Telemetry has no routes and stays inactive without its collector.
    expect(inactive).toEqual(['plugin-telemetry-otel'])
    expect(runtime.routes.length).toBeGreaterThan(1500)
  })
})

describe('the source and the walk agree (no route hides behind a switch or an unmounted router)', () => {
  /** A compiled plugin's frames point back into its src/ through the source map, so its dist sites are counted. */
  function reachedSites(sites: SourceSite[], frames: Set<string>): (site: SourceSite) => boolean {
    return (site) => {
      if (frames.has(`${site.file}:${site.line}`)) return true
      const compiled = site.file.match(/^(plugins\/[^/]+)\/dist\//)
      if (!compiled) return false
      const mapped = [...frames].filter(frame => frame.startsWith(`${compiled[1]}/src/`))
      return mapped.length >= sites.filter(other => other.file.startsWith(`${compiled[1]}/dist/`)).length
    }
  }

  it('every route registration site is reached, or named as unreachable', () => {
    const frames = new Set(runtime.routes.flatMap(route => route.frames))
    const reached = reachedSites(scan.routeSites, frames)
    const unreached = scan.routeSites.filter(site => !reached(site)).map(siteKey).sort()
    expect(unreached).toEqual(Object.keys(UNREACHED_ROUTE_SITES).sort())
  })

  it('every app.use / router.use site is reached, or named as unreachable', () => {
    const frames = new Set([...runtime.layers.flatMap(layer => layer.frames), ...runtime.mountFrames])
    const reached = reachedSites(scan.useSites, frames)
    const unreached = scan.useSites.filter(site => !reached(site)).map(siteKey).sort()
    expect(unreached).toEqual(Object.keys(UNREACHED_USE_SITES).sort())
  })

  it('MX-36: the unmounted route files are still not loaded', () => {
    expect(loadedFiles.filter(file => UNMOUNTED_ROUTE_FILES.includes(file))).toEqual([])
    expect(loadedFiles.length).toBeGreaterThan(500)
  })
})

describe('everything that is not HTTP: timers, socket events, subscriptions, starts, ports, pushes, plugin surfaces', () => {
  const declared = (): string[] => entryRows().filter(row => row.kind === 'non-http').map(row => row.key)

  it('every one has a row', () => {
    const missing = difference(nonHttpEntryIds(scan, runtime), declared())
    expect(missing, 'name the new background entry in the manifest, under the family that owns its boundary').toEqual([])
  })

  it('no row outlives its entry', () => {
    expect(difference(declared(), nonHttpEntryIds(scan, runtime))).toEqual([])
  })
})

describe('the rows are consistent', () => {
  const rows = entryRows()
  const byKey = new Map(rows.map(row => [row.key, row]))

  it('one row per key, every family declared and used', () => {
    expect(rows.length).toBe(byKey.size)
    const used = new Set(rows.map(row => row.family))
    expect(Object.keys(FAMILIES).filter(family => !used.has(family))).toEqual([])
  })

  it('a row whose owning slice has merged is sealed; a gap names a slice that has not', () => {
    const born = (row: EntryRow): boolean => row.owner === '—' || MERGED_SLICES.includes(row.owner)
    expect(rows.filter(row => row.status === 'sealed' && !born(row)).map(row => row.caseId)).toEqual([])
    expect(rows.filter(row => row.status === 'gap' && born(row)).map(row => row.caseId)).toEqual([])
  })

  it('platform and empty rows say so in both columns', () => {
    // A platform surface that lets a non-platform caller through is a gap; its target is still `platform`.
    expect(rows.filter(row => row.status === 'platform' && row.target !== 'platform').map(row => row.caseId)).toEqual([])
    expect(rows.filter(row => row.target === 'platform' && row.status !== 'platform' && row.status !== 'gap').map(row => row.caseId)).toEqual([])
    expect(rows.filter(row => (row.status === 'empty') !== (row.target === 'empty')).map(row => row.caseId)).toEqual([])
  })

  it('an alias and a DELETE twin carry their original\'s status and owner', () => {
    const wrong = rows.filter(row => row.aliasOf).filter((row) => {
      const original = byKey.get(row.aliasOf!)
      return !original || original.status !== row.status || original.owner !== row.owner || original.auth !== row.auth || original.family !== row.family
    })
    expect(wrong.map(row => row.caseId)).toEqual([])
  })
})

describe('the auth column is what the server does without credentials', () => {
  const answered = (row: EntryRow): number => unauthenticated.get(row.key) ?? -1
  const routes = askedRows

  it('asked every HTTP registration', () => {
    expect(routes().filter(row => answered(row) <= 0).map(row => row.key)).toEqual([])
  })

  it('a session row refuses an anonymous caller', () => {
    expect(routes().filter(row => row.auth === 'session' && answered(row) !== 401).map(row => `${row.key} -> ${answered(row)}`)).toEqual([])
  })

  it('a row that claims no authentication really answers an anonymous caller', () => {
    expect(routes().filter(row => row.auth === 'none' && answered(row) === 401).map(row => row.key)).toEqual([])
  })
})

describe('object-level cases: what is proven, and what is still owed', () => {
  const byKey = new Map(entryRows().map(row => [row.key, row]))
  const cases = { ...READ_CASES, ...OPEN_WRITE_CASES, ...SEALED_WRITE_CASES }

  it('every case names a row, and agrees with its status', () => {
    expect(Object.keys(cases).filter(key => !byKey.has(key))).toEqual([])
    const wrong = Object.entries(cases).filter(([key, [asked, through]]) => {
      const row = byKey.get(key)!
      return asked === '' || (row.status === 'sealed' ? through !== '' : row.status !== 'gap' || through === '')
    })
    expect(wrong.map(([key]) => key), 'a sealed row lets nobody through; a gap row with a case shows somebody getting through').toEqual([])
  })

  it('reads are GETs, writes are not, and every open write has a probe', () => {
    expect(Object.keys(READ_CASES).filter(key => byKey.get(key)?.method !== 'GET')).toEqual([])
    expect([...Object.keys(OPEN_WRITE_CASES), ...Object.keys(SEALED_WRITE_CASES)].filter(key => byKey.get(key)?.method === 'GET')).toEqual([])
    expect(Object.keys(OPEN_WRITE_CASES).filter(key => !OPEN_WRITE_PROBES.some(probe => probe.row === key))).toEqual([])
  })

  /**
   * A new data row reds here until it gets a case in matrix-expectations.ts or is counted; the slice that seals a family
   * writes its cases and lowers its number. MO-S3 needs every number gone together with every gap.
   */
  it('pending object cases, family by family', () => {
    const pending: Record<string, number> = {}
    for (const row of entryRows()) {
      // Attendance rows are only registered here: their cases come with the AOI slices.
      if ((row.status !== 'gap' && row.status !== 'sealed') || row.owner === 'AOI' || row.key in cases) continue
      pending[row.family] = (pending[row.family] ?? 0) + 1
    }
    expect(pending).toEqual(PENDING_OBJECT_CASES)
  })
})
