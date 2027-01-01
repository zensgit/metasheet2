/**
 * MO-S2a closed world (ADR v5 C.1): the entry manifest names every entry of the server, and nothing else.
 *
 * The server is built the way production builds it (every mounting switch on, every bundled plugin loaded), its router
 * stack and plugin registries are walked, and the files it can load are scanned. Both directions are asserted, as in
 * admin-mounts-write-gate-guard.test.ts: an entry that is not in the manifest reds, and a row with no entry reds.
 * The `auth` column is not taken on trust: every HTTP row is asked without credentials, a signed-ticket row has to refuse
 * for want of its ticket, and the rows that claim to need nothing are a list of their own. What a genuine credential
 * gets is asked by the matrix, which has a database.
 *
 * No database: nothing here needs one, so this runs in the unit lanes, and it must not reach one the caller happens to
 * have configured. It therefore always runs as if one were configured (see below). Behaviour per organization is
 * tests/integration/org-entry-points-matrix.db.test.ts.
 */
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { collectRuntimeInventory, type RuntimeInventory } from '../org-isolation/entry-points/collect-runtime'
import { ONBOARDING_HTTP_CASES, ONBOARDING_TIMER } from '../org-isolation/entry-points/onboarding'
import { concretePath } from '../org-isolation/entry-points/gate'
import { CROSSINGS, NAMINGS, OPEN_WRITE_PROBES, nameOrg, namedOnTheWire, realtimeCase, type Outgoing } from '../org-isolation/entry-points/probes'
import { entryRows, httpRows, MERGED_SLICES, type EntryRow } from '../org-isolation/entry-points/rows'
import {
  filesWithRoutes, nonHttpEntryIds, runtimeSourceFiles, scanSource, scanText, type SourceSite, type StaticScan,
} from '../org-isolation/entry-points/scan-static'
import { FAMILIES, MIDDLEWARE_LAYERS } from '../org-isolation/manifests/entry-points'
import {
  CLOSED_SURFACE_CASES, FOCUSED_CASES, OPEN_WRITE_CASES, READ_CASES, REALTIME_CASES, SAMPLE_PLUGIN_CASES, SEALED_WRITE_CASES,
  WEBHOOK_DELIVERY_CASES,
} from '../org-isolation/manifests/matrix-expectations'
import { FAMILY_ORG, ORG_OVERRIDES } from '../org-isolation/manifests/org-overrides'
import { PENDING_OBJECT_CASES } from '../org-isolation/manifests/pending-object-cases'
import { TRANSPORT_CLEANUP } from '../org-isolation/manifests/transport-cleanup'

/**
 * A developer's shell or a lane with a database has `DATABASE_URL` set. Set before the imports below run, so that any
 * of them reaching the database pool captures this string and the collector refuses to start (collect-runtime.ts).
 */
const caller = vi.hoisted(() => {
  const previous = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgresql://caller@caller-database.invalid:5432/must-not-be-reached'
  return { previous }
})

afterAll(() => {
  if (caller.previous === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = caller.previous
})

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
  // The scan reads shapes, not types, and errs towards reporting: what only looks like a registration is named here.
  'packages/core-backend/src/canary/CanaryInterceptor.ts CanaryInterceptor.wrap router.route(topic)':
    'not a registration: the canary router picks a message version',
  'packages/core-backend/src/data-adapters/PLMAdapter.ts PLMAdapter.removeBomSubstitute this.delete(`/api/v1/bom/${bomLineId}/substitutes/${substituteId}`)':
    'not a registration: the adapter calls the PLM server',
  'packages/core-backend/src/routes/univer-meta.ts runRecoveryPostCommitSideEffects r.patch()':
    'not a registration: a field of a record',
  // Dormant: the loader calls activate, and this plugin only has onLoad. Wired up, both would answer without credentials.
  'plugins/plugin-telemetry-otel/dist/index.js get(/metrics)':
    'dormant: onLoad is never called, and the plugin needs FEATURE_OTEL',
  'plugins/plugin-telemetry-otel/dist/index.js get(/metrics/otel)':
    'dormant: see above',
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

/** MX-36: the route files that nothing mounts, all of them. Mounting one, or writing another, reds. */
const UNMOUNTED_ROUTE_FILES = [
  'packages/core-backend/src/routes/admin-directory-feishu.ts',
  'packages/core-backend/src/routes/admin-grant-proofs.ts',
  'packages/core-backend/src/routes/metrics-demo.ts',
]

/** A build names things as it pleases, so a compiled plugin's site is told by its verb and path alone. */
const siteKey = (site: SourceSite): string => /^plugins\/[^/]+\/dist\//.test(site.file)
  ? `${site.file} ${site.callee.split('.').pop()}(${site.arg})`
  : `${site.file} ${site.within} ${site.callee}(${site.arg})`

let runtime: RuntimeInventory
let scan: StaticScan
let loadedFiles: string[]
const unauthenticated = new Map<string, { status: number; text: string }>()

/**
 * Not asked without credentials: the development token route writes a session before it answers, and without a database
 * that write rejects outside the handler. It is not mounted in production.
 */
const NOT_ASKED: readonly string[] = ['GET /api/auth/dev-token']

/** What each signed-ticket entry answers a caller who brings no ticket: its status, and the reason it gives. */
const NO_TICKET: Readonly<Record<string, readonly [status: number, reason: string]>> = {
  'POST /api/auth/dingtalk/callback': [400, 'Missing required parameter: code'],
  'POST /api/auth/login/dingtalk/container': [400, 'Missing required parameter: authCode'],
  'POST /api/auth/invite/accept': [400, 'Invite token and password are required'],
  'GET /api/auth/invite/preview': [400, 'Invite token is required'],
  'POST /api/auth/refresh-token': [400, 'Token is required'],
  'GET /api/elearning/media/playback': [400, 'invalid_input'],
  'GET /api/plm-embed/bom-review/context': [401, 'EMBED_TOKEN_REQUIRED'],
  'GET /api/plm-embed/discussion/threads': [401, 'EMBED_TOKEN_REQUIRED'],
  'POST /api/plm-embed/discussion/threads': [401, 'EMBED_TOKEN_REQUIRED'],
  'GET /api/plm-embed/discussion/threads/:threadId': [401, 'EMBED_TOKEN_REQUIRED'],
  'POST /api/plm-embed/discussion/threads/:threadId/comments': [401, 'EMBED_TOKEN_REQUIRED'],
  'DELETE /api/plm-embed/discussion/threads/:threadId/comments/:commentId': [401, 'EMBED_TOKEN_REQUIRED'],
  'PATCH /api/plm-embed/discussion/threads/:threadId/comments/:commentId': [401, 'EMBED_TOKEN_REQUIRED'],
  'POST /api/plm-embed/discussion/threads/:threadId/reopen': [401, 'EMBED_TOKEN_REQUIRED'],
  'POST /api/plm-embed/discussion/threads/:threadId/resolve': [401, 'EMBED_TOKEN_REQUIRED'],
}

/**
 * The entries that take no credential at all. A route that answers 400 or 404 without one looks, from outside, the same
 * as one that needs none, so the claim is spelled out here and not left to the answer.
 */
const NO_CREDENTIAL: readonly string[] = [
  'GET /api/auth/dev-token', 'GET /api/auth/dingtalk/launch', 'POST /api/auth/login', 'POST /api/auth/register',
  'GET /api/permissions/health', 'GET /api/plm-embed/config', 'GET /api/cache-test/metrics', 'POST /api/cache-test/simulate',
  'POST /api/cache-test/warm', 'GET /api/health', 'GET /api/plugins', 'GET /api/v2/hello', 'GET /api/v2/rpc-test',
  'GET /health', 'GET /internal/cache', 'GET /internal/config', 'GET /internal/metrics', 'POST /internal/test/fallback',
  'POST /internal/test/fallback #2', 'GET /metrics', 'GET /metrics/prom', 'GET /api/v2/hello #2', 'GET /api/v2/rpc-test #2',
]

/** One request per registration; a second registration of the same method and path cannot be reached. */
const askedRows = (): EntryRow[] => httpRows()
  .filter(row => row.kind === 'route' && !/ #\d+$/.test(row.key) && !NOT_ASKED.includes(row.key))

function ask(port: number, method: string, path: string, readReason: boolean): Promise<{ status: number; text: string }> {
  return new Promise((resolve) => {
    // A JSON body on writes: one surface refuses any other content type before it looks at the credentials.
    const body = method === 'GET' || method === 'HEAD' ? undefined : '{}'
    const headers = body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}
    const request = http.request({ host: '127.0.0.1', port, method, path, headers, timeout: 8_000 }, (response) => {
      const status = response.statusCode ?? 0
      // Only a refusal that has to say why is read: some answers are streams that never end.
      if (!readReason) {
        response.resume()
        resolve({ status, text: '' })
        return
      }
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => { text += chunk })
      response.on('close', () => resolve({ status, text }))
    })
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve({ status: 0, text: '' }))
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
    const gate = route.gate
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
          const method = row.method === '_ALL' ? 'GET' : row.method!
          unauthenticated.set(row.key, await ask(port, method, concretePath(row.path!), row.auth === 'signed-ticket'))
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

  it('strict mode closes exactly the declared surfaces on every mount and DELETE twin', async () => {
    const { CLOSED_SURFACE_MOUNTS, CLOSED_SURFACE_PLUGINS, isClosedSurface } = await import('../../src/org/strict-mode-surface-gate')
    const declared = httpRows().filter(row => row.owner === 'MO-H13' && row.target === 'close')
    const covered = httpRows().filter(row => isClosedSurface(row.path!))
    expect(covered.map(row => row.key).sort()).toEqual(declared.map(row => row.key).sort())
    expect(Object.keys(CLOSED_SURFACE_CASES).sort()).toEqual(declared.map(row => row.key).sort())
    expect(declared.every(row => row.status === 'sealed')).toBe(true)
    const mounts = new Set(covered.map(row => CLOSED_SURFACE_MOUNTS.find(mount => row.path === mount || row.path!.startsWith(mount + '/'))))
    expect([...mounts].sort()).toEqual([...CLOSED_SURFACE_MOUNTS].sort())
    // Express takes any case, a trailing slash and a second slash behind a mount, so the gate has to know them all.
    const spellings = declared.flatMap(({ path }) => [path!.toUpperCase() + '/',
      ...[...path!.matchAll(/\//g)].map(({ index }) => path!.slice(0, index) + '/' + path!.slice(index))])
    expect(spellings.filter(path => !isClosedSurface(path))).toEqual([])

    // A router mounted under a fresh prefix must still be classified, even if its rows were added to another family.
    const files = new Set([
      'views', 'kanban', 'spreadsheets', 'spreadsheet-permissions', 'snapshots', 'snapshot-labels',
      'workflow', 'workflow-designer', 'plm-workbench', 'plm-embed', 'plm-embed-discussion',
      'plm-embed-discussion-read', 'federation', 'change-management', 'events',
    ].map(file => 'packages/core-backend/src/routes/' + file + '.ts'))
    expect([...CLOSED_SURFACE_PLUGINS].sort()).toEqual(['plugin-audit-logger', 'plugin-view-gantt'])
    const fromClosedRouter = runtime.routes.filter(route => files.has(route.site)
      || CLOSED_SURFACE_PLUGINS.some(name => route.site.startsWith('plugins/' + name + '/'))
      || (route.site.endsWith('/routes/admin-routes.ts') && route.path.startsWith('/api/admin/snapshots')))
    expect(fromClosedRouter.map(route => route.method + ' ' + route.path).sort())
      .toEqual(declared.filter(row => row.kind === 'route').map(row => row.key).sort())
  })

  it('every sample registration belongs to a plugin checked for readiness', () => {
    const registered = entryRows().filter(row => row.target === 'readiness')
    expect(registered.map(row => row.key).sort()).toEqual(Object.values(SAMPLE_PLUGIN_CASES).flat().sort())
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

  it('MX-36: the route files nothing loads are exactly the listed ones, and nothing reaches them', () => {
    const loaded = new Set(loadedFiles)
    // Read from the directory, so the list cannot shrink, grow or go stale on its own.
    expect(filesWithRoutes('packages/core-backend/src/routes').filter(file => !loaded.has(file))).toEqual(UNMOUNTED_ROUTE_FILES)
    // Nor by a way the import graph does not show: no registration of the running server was written in one.
    const frames = [...runtime.routes, ...runtime.layers].flatMap(entry => entry.frames).concat(runtime.mountFrames)
    expect(frames.filter(frame => UNMOUNTED_ROUTE_FILES.some(file => frame.startsWith(`${file}:`)))).toEqual([])
    expect(loadedFiles.length).toBeGreaterThan(500)
  })
})

describe('everything that is not HTTP: timers, socket events, subscriptions, starts, ports, pushes, plugin surfaces', () => {
  const declared = (): string[] => entryRows().filter(row => row.kind === 'non-http').map(row => row.key)

  /** What is in the source and has no row: exactly the callbacks listed as transport clean-up, one by one. */
  it('every one has a row, but the listed transport clean-up callbacks', () => {
    const unlisted = difference(nonHttpEntryIds(scan, runtime), declared())
    const exempt = Object.keys(TRANSPORT_CLEANUP)
    expect(difference(unlisted, exempt), 'name the new background entry in the manifest, under the family that owns its boundary').toEqual([])
    expect(difference(exempt, unlisted), 'exempt callbacks that are gone, or have a row now: delete the lines').toEqual([])
    // A timer, a subscription or a job is never clean-up.
    expect(exempt.filter(id => !id.startsWith('listener '))).toEqual([])
  })

  it('no row outlives its entry', () => {
    expect(difference(declared(), nonHttpEntryIds(scan, runtime))).toEqual([])
  })

  it('every job the schedulers are built with is among the names read from the source', () => {
    // One from each builder, so that an empty capture cannot pass.
    expect(runtime.scheduledJobs).toEqual(expect.arrayContaining(['task-reminder-scan', 'attendance-notification-delivery']))
    expect(runtime.attendanceJobs.length).toBeGreaterThan(0)
    const listed = new Set(scan.jobs.map(job => job.name))
    const built = [...runtime.scheduledJobs, ...runtime.attendanceJobs.map(job => job.slice(job.indexOf(':') + 1))]
    expect(built.filter(name => !listed.has(name))).toEqual([])
  })

  it('every job spells its name, so it can be listed', () => {
    expect(scan.jobs.filter(job => job.name.startsWith('(dynamic')).map(job => `${job.file}:${job.line} ${job.name}`)).toEqual([])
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

  it('the organization column is the listed default of each family, departed from in exactly the listed rows', () => {
    expect(Object.fromEntries(Object.entries(FAMILIES).map(([family, data]) => [family, data.org]))).toEqual(FAMILY_ORG)
    const departed = rows.filter(row => row.org !== FAMILIES[row.family]!.org).map(row => [row.key, row.org])
    expect(Object.fromEntries(departed), 'list the change in tests/org-isolation/manifests/org-overrides.ts too').toEqual(ORG_OVERRIDES)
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
  const answered = (row: EntryRow): number => unauthenticated.get(row.key)?.status ?? -1
  const routes = askedRows
  const keysWith = (auth: EntryRow['auth']): string[] => httpRows().filter(row => row.auth === auth).map(row => row.key).sort()

  it('asked every HTTP registration', () => {
    expect(routes().filter(row => answered(row) <= 0).map(row => row.key)).toEqual([])
  })

  it('the only registration left unasked is the development token route', () => {
    // Over every registration, not over what was chosen to be asked: a name added to NOT_ASKED shows here.
    const registrations = httpRows().filter(row => row.kind === 'route' && !/ #\d+$/.test(row.key))
    expect(registrations.filter(row => !unauthenticated.has(row.key)).map(row => row.key)).toEqual(['GET /api/auth/dev-token'])
  })

  it('a session row refuses an anonymous caller', () => {
    expect(routes().filter(row => row.auth === 'session' && answered(row) !== 401).map(row => `${row.key} -> ${answered(row)}`)).toEqual([])
  })

  it('a row that claims no authentication really answers an anonymous caller', () => {
    expect(routes().filter(row => row.auth === 'none' && answered(row) === 401).map(row => row.key)).toEqual([])
  })

  it('the rows that claim no authentication are the listed ones', () => {
    expect(keysWith('none')).toEqual([...NO_CREDENTIAL].sort())
  })

  // Not HTTP, so nothing asks it here: the value is pinned so that an outside caller is not filed as no caller.
  it('what an outside platform sends over the application\'s own connection is the card callback', () => {
    expect(entryRows().filter(row => row.auth === 'app-stream').map(row => row.key)).toEqual([
      'listener src/integrations/dingtalk/interactive-card-stream-sdk.ts createDingTalkInteractiveCardStreamSdkClient client.registerCallbackListener(sdk.TOPIC_CARD)',
    ])
  })

  it('a signed-ticket row refuses a caller without a ticket, and says it is the ticket', () => {
    expect(keysWith('signed-ticket')).toEqual(Object.keys(NO_TICKET).sort())
    const wrong = Object.entries(NO_TICKET).flatMap(([key, [status, reason]]) => {
      const got = unauthenticated.get(key)
      return got?.status === status && got.text.includes(reason) ? [] : [`${key} -> ${got?.status} ${got?.text.slice(0, 120)}`]
    })
    expect(wrong).toEqual([])
  })

  it('an API token and a public form are other ways into a session route: the matrix asks them with their credential', () => {
    expect(httpRows().filter(row => (row.auth === 'api-token') !== (row.kind === 'token')).map(row => row.key)).toEqual([])
    expect(httpRows().filter(row => (row.auth === 'public-form') !== (row.kind === 'form')).map(row => row.key)).toEqual([])
  })
})

describe('object-level cases: what is proven, and what is still owed', () => {
  const byKey = new Map(entryRows().map(row => [row.key, row]))
  const cases = { ...READ_CASES, ...OPEN_WRITE_CASES, ...SEALED_WRITE_CASES }
  const onboarding = [...Object.keys(ONBOARDING_HTTP_CASES), ONBOARDING_TIMER]

  it('the onboarding matrix covers all eight session routes and the server timer in MX-28', () => {
    expect(onboarding).toHaveLength(9)
    for (const key of onboarding) {
      const timer = key === ONBOARDING_TIMER
      expect(byKey.get(key), key).toMatchObject({
        family: 'MX-28', status: 'sealed', kind: timer ? 'non-http' : 'route',
        auth: timer ? 'server' : 'session', org: timer ? 'object' : 'session',
      })
      expect(key in cases).toBe(false)
      expect(PENDING_OBJECT_CASES).not.toContain(key)
    }
  })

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

  it('each socket scenario covers exactly its sealed entries', () => {
    expect(realtimeCase('connections')).toBe('MX-50 connections')
    expect(realtimeCase('rooms')).toBe('MX-51 rooms')
    expect(realtimeCase('documents')).toBe('MX-53 documents')
    expect(realtimeCase('broadcast')).toBe('MX-54 broadcast')
  })

  it('every crossing is a gap or sealed row, named once', () => {
    const keys = CROSSINGS.map(crossing => crossing.row)
    expect(keys.filter(key => !['gap', 'sealed'].includes(byKey.get(key)?.status ?? ''))).toEqual([])
    expect(keys).toEqual([...new Set(keys)])
  })

  const focused = FOCUSED_CASES.flatMap(entry => entry.rows)
  it('each dedicated case names a test and covers sealed rows once', () => {
    expect(focused).toEqual([...new Set(focused)])
    for (const { file, test, rows } of FOCUSED_CASES) {
      expect(readFileSync(resolve(__dirname, '..', file), 'utf8'), file).toContain(`'${test}'`)
      for (const key of rows) expect(byKey.get(key)?.status, key).toBe('sealed')
    }
  })

  it('each dedicated case is in a file that runs: with a database in the job that refuses a skipped case', () => {
    const tests = resolve(__dirname, '..')
    const text = (file: string) => readFileSync(resolve(tests, file), 'utf8')
    const workflow = readFileSync(resolve(tests, '../../../.github/workflows/plugin-tests.yml'), 'utf8')
    const step = workflow.split('\n      - ').find(part => part.includes('vitest-zero-skip.mjs artifacts/approval-db/integration.json')) ?? ''
    const listed = [...step.matchAll(/^ +tests\/(integration\/\S+\.test\.ts)/gm)].map(([, file]) => file!)
    expect(listed.length).toBeGreaterThan(100)
    for (const file of new Set(FOCUSED_CASES.map(entry => entry.file))) {
      expect(text(file), file).not.toMatch(/\b(?:it|test|describe)\.(?:skip|only|todo|fails)(?:\(|\.each)/)
      if (file.startsWith('unit/')) continue
      const helper = `/${file.replace(/\.ts$/, '')}'`
      expect(listed.some(ran => ran === file || text(ran).includes(helper)), file).toBe(true)
    }
  })

  /**
   * A new data row reds here until it has a case or a line in pending-object-cases.ts; the slice that seals a row writes
   * its case and deletes the line. MO-S3 needs the list empty together with every gap. Attendance rows are only
   * registered here (their cases come with the AOI slices).
   */
  it('the data rows without an object case are exactly the listed ones', () => {
    const realtime = Object.values(REALTIME_CASES).flatMap(group => [...group.rows])
    for (const key of WEBHOOK_DELIVERY_CASES) {
      expect(byKey.get(key)).toMatchObject({ kind: 'non-http', family: 'MX-68', status: 'sealed' })
    }
    const proven = new Set([
      ...Object.keys(cases), ...focused, ...onboarding, ...WEBHOOK_DELIVERY_CASES, ...CROSSINGS.map(crossing => crossing.row), ...realtime,
      ...Object.keys(CLOSED_SURFACE_CASES),
      // Both lookups use the verified claim (platform-apps-router.test.ts).
      'GET /api/platform/apps', 'GET /api/platform/apps/:appId',
      // Startup and both timer paths require the workflow engine (multi-org-fence-consumers.guard.test.ts).
      'start src/index.ts MetaSheetServer.startOnce startWorkflowEngine()',
      'schedule src/workflow/BPMNWorkflowEngine.ts BPMNWorkflowEngine.scheduleRecurringTimer cron.schedule(cronExpression)',
      'schedule src/workflow/BPMNWorkflowEngine.ts BPMNWorkflowEngine.startTimerProcessor cron.schedule(* * * * *)',
      // No closed PLM route reaches the adapter (strict-mode-closed-surfaces.db.test.ts), nor do approvals
      // (approval-read-org.db.test.ts); data sources and the integration plugin still do, each through rows of its own.
      'port src/data-adapters/PLMAdapter.ts PLMAdapter.connect this.setTokenProvider({ getToken: async () => this.getYuantusToken(), onAuthError: () => this.inval...)',
      // Sample plugin activation blocks readiness, including its non-HTTP registrations (strict-mode-readiness.test.ts).
      ...Object.values(SAMPLE_PLUGIN_CASES).flat(),
    ])
    const owed = entryRows()
      .filter(row => (row.status === 'gap' || row.status === 'sealed') && row.owner !== 'AOI' && !proven.has(row.key))
      .map(row => row.key)
    expect(difference(owed, PENDING_OBJECT_CASES), 'write the case, or list the row in pending-object-cases.ts').toEqual([])
    expect(difference(PENDING_OBJECT_CASES, owed), 'listed rows that have a case now, or are gone: delete the lines').toEqual([])
    expect(PENDING_OBJECT_CASES.length).toBe(new Set(PENDING_OBJECT_CASES).size)
  })
})

/**
 * ④ for a write: a request that lost its field would still be refused. Here: what each naming builds, and that the
 * reading of a sent request finds it. The matrix does that reading on what it hands to `fetch`.
 */
describe('④: an injected write gives the organization once, under one name, in one place', () => {
  const plain = { url: '/api/x/1?keep=1', headers: { 'x-keep': '1' }, body: { name: 'kept' } }
  const sent = [
    ['headers', 'x-tenant-id', { ...plain, headers: { 'x-keep': '1', 'x-tenant-id': 'org a' } }],
    ['headers', 'x-org-id', { ...plain, headers: { 'x-keep': '1', 'x-org-id': 'org a' } }],
    ['query', 'tenantId', { ...plain, url: '/api/x/1?keep=1&tenantId=org%20a' }],
    ['query', 'orgId', { ...plain, url: '/api/x/1?keep=1&orgId=org%20a' }],
    ['body', 'tenantId', { ...plain, body: { name: 'kept', tenantId: 'org a' } }],
    ['body', 'orgId', { ...plain, body: { name: 'kept', orgId: 'org a' } }],
  ] as const

  it('asks all six', () => {
    expect(NAMINGS.map(naming => naming.join(' '))).toEqual(sent.map(([place, field]) => `${place} ${field}`))
  })

  it.each(sent)('%s %s', (place, field, expected) => {
    const naming = NAMINGS.find(([at, name]) => at === place && name === field)!
    expect(nameOrg(plain, 'org a', naming)).toEqual(expected)
  })

  const read = (request: Outgoing): Array<[string, unknown]> =>
    namedOnTheWire(`http://host${request.url}`, { headers: request.headers, body: JSON.stringify(request.body) })

  it.each(sent)('%s %s is read off the request that carries it, and off no other', (place, field, carrying) => {
    expect(read(carrying)).toEqual([[`${place} ${field}`, 'org a']])
    expect(read(plain)).toEqual([])
  })

  it.each(sent)('%s %s does not hide the caller\'s own organization named beside it', (place, field, carrying) => {
    const expected = [`${place} ${field}`, 'org a']
    for (const other of NAMINGS.filter(([at, name]) => at !== place || name !== field)) {
      const both = read(nameOrg(carrying, 'org b', other))
      expect(both, other.join(' ')).toHaveLength(2)
      expect(both, other.join(' ')).toEqual(expect.arrayContaining([expected, [other.join(' '), 'org b']]))
    }
  })

  it('a name with the wrong organization, or given twice, is read as it is', () => {
    for (const naming of NAMINGS) expect(read(nameOrg(plain, 'org b', naming))).toEqual([[naming.join(' '), 'org b']])
    expect(read({ ...plain, url: '/api/x/1?orgId=org%20a&orgId=org%20b' })).toEqual([['query orgId', 'org a'], ['query orgId', 'org b']])
  })

  it('a request with no query and no body gets one', () => {
    const bare = { url: '/api/x/1', headers: {}, body: undefined }
    expect(nameOrg(bare, 'a', ['query', 'orgId']).url).toBe('/api/x/1?orgId=a')
    expect(nameOrg(bare, 'a', ['body', 'orgId']).body).toEqual({ orgId: 'a' })
  })
})

/** The same entry written another way is still seen: each of these once stayed out of sight. */
describe('the static scan sees an entry however it is written', () => {
  const found = scanText('packages/core-backend/src/snippet.ts', `
    export function wire(context, router, importQueue, emitter, socket) {
      context.app.get('/through-the-context', handler)
      const { get } = router
      const bound = router.post.bind(router)
      context.host.put('/on-an-unknown-receiver', handler)
      router.get(ENDPOINTS.users, handler)
      const tick = setInterval
      const { setTimeout: later } = globalThis
      cron.job('* * * * *', sweep)
      new cron.CronJob('* * * * *', sweep)
      const jobs = importQueue
      jobs.process('commit', worker)
      emitter.on('record.created', onRecord)
      emitter.subscribe('record.created', (record) => sweep(record))
      socket.on('join', join)
      const cronLibrary = require('node-cron')
    }
  `)
  const nonHttp = found.nonHttp.map(site => `${site.kind} ${site.callee}`)

  it('routes: through the context, destructured, bound, on an unknown receiver, or with a path kept elsewhere', () => {
    expect(found.routeSites.map(site => site.callee)).toEqual(
      ['context.app.get', 'router destructured', 'router.post', 'context.host.put', 'router.get'])
  })

  it('timers kept under another name, other schedulers, and a scheduling library', () => {
    expect(nonHttp.filter(entry => /^(timer|schedule)/.test(entry))).toEqual([
      'timer-alias setInterval', 'timer-alias setTimeout', 'schedule cron.job', 'schedule new cron.CronJob', 'scheduler-lib require',
    ])
  })

  it('a queue in a variable, an emitter, a subscriber and a socket in a file that names no socket library', () => {
    expect(nonHttp.filter(entry => /^(queue|listener|subscription|socket)/.test(entry))).toEqual(
      ['queue jobs.process', 'listener emitter.on', 'subscription emitter.subscribe', 'listener socket.on'])
  })

  it('a listener is listed whatever it is on and whatever the event: an exemption is per callback', () => {
    const listeners = scanText('packages/core-backend/src/snippet.ts', `
      adapter.on('error', persist)
      res.on('finish', record)
      client.on('end', fail)
      process.on('SIGTERM', stop)
    `)
    expect(listeners.nonHttp.map(site => `${site.kind} ${site.callee}(${site.arg})`)).toEqual(
      ['listener adapter.on(error)', 'listener res.on(finish)', 'listener client.on(end)', 'listener process.on(SIGTERM)'])
  })

  it('a timer handed on under another name: each call that schedules is listed, not only the shared wrapper', () => {
    const scheduler = (body: string): string[] => scanText('packages/core-backend/src/snippet.ts', `
      class Sweeper {
        constructor(deps) { this.setTimer = deps.setTimer ?? ((handler, ms) => setTimeout(handler, ms)) }
        later(handler, ms) { this.setTimer(() => handler(), ms) }
        ${body}
      }
    `).nonHttp.filter(site => site.kind === 'timer-call').map(site => `${site.within} ${site.callee}`)
    const wrapper = 'Sweeper.later this.setTimer'
    expect(scheduler('arm() { this.setTimer(() => this.sweep(), 1000) }')).toEqual([wrapper, 'Sweeper.arm this.setTimer'])
    expect(scheduler('retry() { this.later(() => this.attempt(), 5) }')).toEqual([wrapper, 'Sweeper.retry this.later'])
    expect(scheduler('')).toEqual([wrapper])
  })

  it('a cast or brackets around a callback, a callee or an argument hide nothing', () => {
    const cast = scanText('packages/core-backend/src/snippet.ts', `
      pool.on('connect', onConnect as never)
      pool.on('release', <any>onRelease)
      signal.addEventListener('abort', (onAbort satisfies Handler)!)
      ;(emitter.on as Listen)('record', record)
      emitter.on('made', makeHandler(options))
      bus.subscribe(topic, handler as Handler)
      ;(setInterval as Every)(sweep, 10)
      ;(router.post as Verb)('/cast', handler)
      router.get(ENDPOINTS.users as string, handler)
    `)
    expect(cast.nonHttp.map(site => `${site.kind} ${site.callee}`)).toEqual([
      'listener pool.on', 'listener pool.on', 'listener signal.addEventListener', 'listener emitter.on', 'listener emitter.on',
      'subscription bus.subscribe', 'timer setInterval',
    ])
    expect(cast.routeSites.map(site => site.callee)).toEqual(['router.post', 'router.get'])
  })

  it('a callback registered through an onSomething, or through a listener method taken off its object', () => {
    const found = scanText('packages/core-backend/src/snippet.ts', `
      const add = EventTarget.prototype.addEventListener
      const bound = emitter.on.bind(emitter)
      add.call(signal, 'abort', stop)
      EventTarget.prototype.addEventListener.call(signal, 'abort', stop)
      bound('record', record)
      listener.onStateChange((state) => apply(state))
      collab.onConnection(handler)
      hooks.onSettled(index, action, result)
      insert.onConflict((clause) => clause.column('id'))
      Object.prototype.hasOwnProperty.call(value, 'on')
    `)
    expect(found.nonHttp.map(site => `${site.kind} ${site.callee}(${site.arg})`)).toEqual([
      'listener add.call(abort)', 'listener EventTarget.prototype.addEventListener.call(abort)', 'listener bound(record)',
      'subscription listener.onStateChange((function))', 'subscription collab.onConnection(handler)',
    ])
  })

  it('a timer kept under another name is listed at each call, whatever the name and whatever it is handed', () => {
    const calls = (body: string): string[] => scanText('packages/core-backend/src/snippet.ts', `
      import { setInterval as every } from 'node:timers'
      const tick = setInterval
      const { setTimeout: soon } = globalThis
      const byName = new Map()
      const timers = { set: (callback, ms) => setTimeout(callback, ms) }
      function arm(handed: typeof setTimeout) { ${body} }
    `).nonHttp.filter(site => site.kind === 'timer-call').map(site => `${site.callee}(${site.arg})`)
    expect(calls('')).toEqual([])
    expect(calls('tick(fn, ms)')).toEqual(['tick(fn)'])
    expect(calls('tick(fn, ms); tick(other, ms)')).toEqual(['tick(fn)', 'tick(other)'])
    expect(calls('soon(handlers.sweep, ms); every(makeSweep(), ms)')).toEqual(['soon(handlers.sweep)', 'every(makeSweep())'])
    expect(calls('handed(fn, ms); tick.call(null, fn, ms)')).toEqual(['handed(fn)', 'tick.call(null)'])
    expect(calls('timers.set(sweep, ms); byName.set(name, channel)')).toEqual(['timers.set(sweep)'])
  })

  it('a direct setImmediate is listed at each call; only a promise\'s own yield is not one', () => {
    const calls = (body: string): string[] => scanText('packages/core-backend/src/snippet.ts', `
      class Pump {
        async run() { ${body} }
      }
    `).nonHttp.map(site => `${site.kind} ${site.within} ${site.callee}(${site.arg})`)
    const next = 'delay Pump.run setImmediate((function))'
    expect(calls('')).toEqual([])
    expect(calls('setImmediate(() => this.next())')).toEqual([next])
    expect(calls('setImmediate(() => this.next()); setImmediate(async () => this.audit())')).toEqual([next, next])
    expect(calls('globalThis.setImmediate(flush)')).toEqual(['delay Pump.run globalThis.setImmediate(flush)'])
    expect(calls('await new Promise((done) => setImmediate(done))')).toEqual([])
    expect(calls('await new Promise((done) => setImmediate(() => { this.write(); done() }))')).toEqual([next])
  })

  it('a callback handed to a register…Listener or …Callback method, and an rpc handler', () => {
    const registered = (body: string): string[] => scanText('packages/core-backend/src/snippet.ts', body)
      .nonHttp.map(site => `${site.kind} ${site.callee}(${site.arg})`)
    const card = 'client.registerCallbackListener(sdk.TOPIC_CARD, (frame) => decide(frame))'
    const listed = 'listener client.registerCallbackListener(sdk.TOPIC_CARD)'
    expect(registered('')).toEqual([])
    expect(registered(card)).toEqual([listed])
    expect(registered(`${card}\n client.registerCallbackListener(sdk.TOPIC_OTHER, onOther)`))
      .toEqual([listed, 'listener client.registerCallbackListener(sdk.TOPIC_OTHER)'])
    expect(registered(`core.messaging.rpcHandler('rpc.x', async (data) => data)`)).toEqual(['subscription core.messaging.rpcHandler(rpc.x)'])
    expect(registered('process.addUncaughtExceptionCaptureCallback(capture)\n registerShutdownCallback(close)'))
      .toEqual(['listener process.addUncaughtExceptionCaptureCallback(capture)', 'listener registerShutdownCallback(close)'])
  })

  it('not a query builder\'s on, not a timer type, not a cache read', () => {
    const quiet = scanText('packages/core-backend/src/snippet.ts', `
      join.on('r.user_id', '=', userId)
      let handle: ReturnType<typeof setTimeout>
      interface Timers { setTimeout(callback: () => void, ms: number): unknown }
      cache.get('/a-key')
    `)
    expect([...quiet.nonHttp, ...quiet.routeSites].map(site => site.callee)).toEqual([])
  })
})

/** The scan is only as closed as the call shapes it knows: each shape, in a snippet, is seen. */
describe('the static scan sees each shape it is meant to see', () => {
  const found = scanText('packages/core-backend/src/snippet.ts', `
    const reporting = Router()
    export function mount(api: Router) {
      if (process.env.X === 'true') reporting.get('/behind-a-switch', handler)
      api.post('/typed-parameter', handler)
      reporting.use('/nested', child)
      setInterval(sweep, 1000)
      setTimeout(tick, 1000)
      new Promise(done => setTimeout(done, 5))
      importQueue.process('jobs', 'commit', worker)
      cron.schedule('* * * * *', poll)
      messageBus.subscribePattern('orders.*', onOrder)
      eventBus.subscribe('record.created', onRecord)
    }
    function sweepJob(name: string) { return { name, run: () => sweep() } }
    const built = [sweepJob('from-a-factory'), { name: 'written-out', run: async () => {} }]
    const shown = { name: 'NOT_A_JOB', run: \`A=\${b}\` }
    class Sweeper { name = 'a-class'; run() {} }
  `)

  it('routes on a router whatever it is called', () => {
    expect(found.routeSites.map(site => `${site.callee} ${site.arg}`)).toEqual(['reporting.get /behind-a-switch', 'api.post /typed-parameter'])
    expect(found.useSites.map(site => site.callee)).toEqual(['reporting.use'])
  })

  it('jobs by name: written out, built by a factory, or a class; not a command shown to someone', () => {
    expect(found.jobs.map(job => job.name)).toEqual(['from-a-factory', 'written-out', 'a-class'])
  })

  it('timers, deferred calls, queues, schedules and subscriptions; not a sleep inside a promise', () => {
    expect(found.nonHttp.map(site => `${site.kind} ${site.callee}`)).toEqual([
      'timer setInterval', 'delay setTimeout', 'queue importQueue.process', 'schedule cron.schedule',
      'subscription messageBus.subscribePattern', 'subscription eventBus.subscribe',
    ])
  })

  it('socket handshakes and broadcasts to all connections', () => {
    const channels = scanText('packages/core-backend/src/channels.ts', `
      import { Server } from 'socket.io'
      this.io.use(admit)
      nsp.use(admit)
      collabService.broadcast(event, data)
    `)
    expect(channels.nonHttp.map(site => `${site.kind} ${site.callee}`)).toEqual([
      'socket this.io.use', 'socket nsp.use', 'push collabService.broadcast',
    ])
  })
})
