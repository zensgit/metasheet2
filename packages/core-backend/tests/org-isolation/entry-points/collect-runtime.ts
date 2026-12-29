/**
 * MO-S2a: what a running server really serves (ADR v5 C.1). The server is built the way production builds it, with
 * every switch that adds a route turned on and every bundled plugin loaded, and its router stack is walked. Nothing
 * here is a hand-written list of mounts, so a router mounted tomorrow is in the walk without anyone adding it.
 *
 * No database: the server starts without one (the latch reads `no_database`, so nothing is fenced). This module asks the
 * server nothing itself; a caller may, through `whileRunning` (the guard asks every route without credentials). The pool
 * takes its connection string when first imported, so the environment is cleared before anything under
 * `src` is loaded, and nothing is started if the pool turns out to hold a caller's string already. Run it in a process
 * of its own (a vitest file of its own): it patches express's Router to remember where each registration was written and
 * what prefix it was mounted under.
 */
import { createRequire } from 'node:module'
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { loadGateClass, type GateClass } from './gate'

export const BACKEND_DIR = path.resolve(__dirname, '../../..')
export const REPO_DIR = path.resolve(BACKEND_DIR, '../..')
const PLUGINS_DIR = path.join(REPO_DIR, 'plugins')

/**
 * Every switch that decides whether a route is registered at all. A registration site that stays unreached with these
 * on fails the guard (see the static cross-check), so a new switch cannot hide a route from the inventory.
 */
export const INVENTORY_ENV: Readonly<Record<string, string>> = Object.freeze({
  NODE_ENV: 'test',
  PRODUCT_MODE: 'platform',
  ENABLE_PLM: 'true',
  TASKS_ENABLED: 'true',
  SECURITY_ACTION_PROOF_ENABLED: 'true',
  APPROVAL_ATTACHMENTS_ENABLED: 'true',
  ELEARNING_ENABLED: 'true',
  ELEARNING_CONTENT_ENABLED: 'true',
  ELEARNING_ASSIGNMENT_ENABLED: 'true',
  ELEARNING_ONBOARDING_ENABLED: 'true',
  ELEARNING_ASSESSMENT_ENABLED: 'true',
  ELEARNING_INCENTIVE_ENABLED: 'true',
  ELEARNING_ANALYTICS_ENABLED: 'true',
  ELEARNING_MEDIA_ENABLED: 'true',
  ELEARNING_WATCH_CHALLENGE_ENABLED: 'true',
  ELEARNING_ENROLLMENT_ENABLED: 'true',
  ELEARNING_GRADE_SHARING_ENABLED: 'true',
  ELEARNING_ASSIGNEE_PINYIN_ENABLED: 'true',
  ELEARNING_ASSIGNMENT_RESULTS_EXPORT_ENABLED: 'true',
  ENABLE_FALLBACK_TEST: 'true',
  ALLOW_UNSAFE_ADMIN: 'true',
  ENABLE_CANARY_ROUTING: 'true',
  // Without a signing secret the media playback router is not built at all.
  ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET: 'mo-s2a-inventory-playback-secret-0123456789abcdef',
  // Off, the container sign-in answers 404 before it looks at any code, and nothing could be said about its ticket.
  DINGTALK_CONTAINER_LOGIN_ENABLED: 'true',
  DINGTALK_OPENID_REVIEW_ENABLED: 'true',
  // With DATABASE_URL unset the driver falls back to its own defaults: port 1 refuses at once, so the walk can never
  // read or change a database that happens to be listening on this machine.
  PGHOST: '127.0.0.1',
  PGPORT: '1',
})

/**
 * Switches that only decide which background jobs get built. Apart from INVENTORY_ENV on purpose: the database fixture
 * starts its server from that one and must not run schedulers. Nothing built here ticks (their `start` is stubbed).
 */
const JOB_ENV: Readonly<Record<string, string>> = Object.freeze({
  ATTENDANCE_SCHEDULER_ENABLED: 'true',
  ATTENDANCE_UNSCHEDULED_REMINDER_ENABLED: 'true',
  ATTENDANCE_COMP_TIME_EXPIRY_REMINDER_ENABLED: 'true',
  ATTENDANCE_NOTIFICATION_DELIVERY_WORKER_ENABLED: 'true',
})

const TASK_JOB_ENV: Readonly<Record<string, string>> = Object.freeze({
  TASKS_ENABLED: 'true',
  TASKS_SCHEDULER_ENABLED: 'true',
  TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED: 'true',
})

/** Never inherited from the caller: each would make the walk depend on the machine it runs on. */
const UNSET_ENV = [
  'DATABASE_URL', 'MULTI_ORG_ENABLED', 'REDIS_URL', 'TASKS_SCHEDULER_ENABLED', 'ENABLE_ATTENDANCE_SCHEDULER_LEADER_LOCK',
] as const

export interface RuntimeRoute {
  /** Upper case; `_ALL` for router.all. */
  method: string
  /** Full path as mounted, express syntax. */
  path: string
  /** Repo-relative file that wrote the registration (for a plugin route, the plugin's file). */
  site: string
  siteLine: number
  /** Every `file:line` of this repository on the stack that registered it (helpers included). */
  frames: string[]
  /** Position in the walk; the lower one of two equal method+path registrations answers first. */
  order: number
  /** What the global session gate does with this path. */
  gate: GateClass
}

export interface RuntimeLayer {
  mount: string
  name: string
  site: string
  siteLine: number
  frames: string[]
  /** Position in the walk, on the same scale as RuntimeRoute.order. */
  order: number
}

export interface RuntimeInventory {
  routes: RuntimeRoute[]
  /** Every non-route layer: middleware, and anything that can answer a request without a route. */
  layers: RuntimeLayer[]
  /** Where sub-routers were mounted (no entry of their own; used by the static cross-check). */
  mountFrames: string[]
  /** Plugin-to-plugin namespaces and their method names (server.pluginApis). */
  pluginApis: Record<string, string[]>
  attendanceJobs: string[]
  /** Job names of the two shared schedulers, as their production builders hand them over. */
  scheduledJobs: string[]
  workdayProviders: string[]
  /** Keys of the `services` object handed to a plugin, and of the core API surface. */
  hostServiceKeys: string[]
  coreApiKeys: string[]
  plugins: Record<string, string>
}

interface Frame { file: string; line: number }

function repoFrames(): Frame[] {
  const out: Frame[] = []
  for (const raw of (new Error().stack || '').split('\n').slice(1)) {
    const match = raw.match(/\(?((?:file:\/\/)?\/[^():]+):(\d+):\d+\)?\s*$/)
    if (!match) continue
    const file = match[1].replace(/^file:\/\//, '')
    if (file.includes('node_modules') || !file.startsWith(REPO_DIR + path.sep)) continue
    const relative = path.relative(REPO_DIR, file).split(path.sep).join('/')
    if (relative.startsWith('packages/core-backend/tests/')) continue
    out.push({ file: relative, line: Number(match[2]) })
  }
  return out
}

type Layer = {
  route?: { path: unknown; methods: Record<string, boolean>; __frames?: Frame[] }
  handle: { stack?: Layer[] }
  name: string
  __mount?: unknown
  __frames?: Frame[]
}

type RouterProto = {
  use: (this: { stack: Layer[] }, ...args: unknown[]) => unknown
  route: (this: unknown, routePath: unknown) => Record<string, unknown>
}

function mountStrings(mount: unknown): string[] {
  if (mount === undefined) return ['']
  if (Array.isArray(mount)) return mount.flatMap(mountStrings)
  const text = String(mount)
  return [text === '/' ? '' : text.replace(/\/$/, '')]
}

/** Patches express once per process: where a registration was written, and what a router was mounted under. */
function recordRegistrations(): () => void {
  const requireFromBackend = createRequire(path.join(BACKEND_DIR, 'src/index.ts'))
  const proto = (requireFromBackend('express') as { Router: RouterProto }).Router
  const originalUse = proto.use
  const originalRoute = proto.route
  proto.use = function patchedUse(this: { stack: Layer[] }, ...args: unknown[]) {
    const before = this.stack.length
    const result = originalUse.apply(this, args)
    const mount = typeof args[0] === 'function' ? '/' : args[0]
    const frames = repoFrames()
    for (const layer of this.stack.slice(before)) {
      layer.__mount = mount
      layer.__frames = frames
    }
    return result
  }
  proto.route = function patchedRoute(this: unknown, routePath: unknown) {
    const route = originalRoute.call(this, routePath)
    route.__frames = repoFrames()
    return route
  }
  return () => {
    proto.use = originalUse
    proto.route = originalRoute
  }
}

/** A plugin route is registered by the host on the plugin's behalf: the site that matters is the plugin's. */
function siteOf(frames: Frame[] | undefined): Frame {
  if (!frames || frames.length === 0) return { file: '(unknown)', line: 0 }
  return frames.find(frame => frame.file.startsWith('plugins/')) ?? frames[0]
}

const frameIds = (frames: Frame[] | undefined): string[] => (frames ?? []).map(frame => `${frame.file}:${frame.line}`)

function walk(stack: Layer[], prefixes: string[], inventory: RuntimeInventory, counter: { order: number }): void {
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path]
      const site = siteOf(layer.route.__frames)
      for (const prefix of prefixes) {
        for (const routePath of paths) {
          const text = String(routePath)
          const full = prefix && text === '/' ? prefix : `${prefix}${text}`
          for (const method of Object.keys(layer.route.methods)) {
            inventory.routes.push({
              method: method.toUpperCase(), path: full, site: site.file, siteLine: site.line,
              frames: frameIds(layer.route.__frames), order: counter.order++, gate: 'session',
            })
          }
        }
      }
      continue
    }
    const mounts = mountStrings(layer.__mount)
    if (layer.handle.stack) {
      inventory.mountFrames.push(...frameIds(layer.__frames))
      walk(layer.handle.stack, prefixes.flatMap(prefix => mounts.map(mount => `${prefix}${mount}`)), inventory, counter)
      continue
    }
    const site = siteOf(layer.__frames)
    // One row per layer, however many paths it was mounted on: the paths are its identity.
    const mount = prefixes.flatMap(prefix => mounts.map(m => `${prefix}${m}` || '/')).join(' | ')
    inventory.layers.push({ mount, name: layer.name, site: site.file, siteLine: site.line, frames: frameIds(layer.__frames), order: counter.order++ })
  }
}

function pluginDirectories(): string[] {
  return readdirSync(PLUGINS_DIR)
    .map(name => path.join(PLUGINS_DIR, name))
    .filter(dir => statSync(dir).isDirectory())
    .sort()
}

type ServerClass = new (options: Record<string, unknown>) => {
  start(): Promise<void>
  stop(reason?: string): Promise<void>
  getAddress(): unknown
}

/**
 * The names of the jobs the task scheduler is built with, by the function production calls. It needs a pool to build at
 * all; this one refuses, and `start` is stubbed, so nothing runs.
 */
async function taskJobNames(): Promise<string[]> {
  const scheduler = await import('../../../src/services/task-scheduler')
  const start = scheduler.TaskScheduler.prototype.start
  scheduler.TaskScheduler.prototype.start = () => {}
  try {
    const built = scheduler.startTaskScheduler({
      env: { ...TASK_JOB_ENV },
      pool: { connect: () => Promise.reject(new Error('MO-S2a inventory: no database')) },
    }) as unknown as { scanJobs: Array<{ name: string }>; deliveryJob: { name: string } | null }
    return [...built.scanJobs, ...(built.deliveryJob ? [built.deliveryJob] : [])].map(job => job.name)
  } finally {
    await scheduler.stopTaskScheduler()
    scheduler.TaskScheduler.prototype.start = start
  }
}

/**
 * The pool is built when its module is first loaded, from the connection string present then. Loaded here, after the
 * environment was cleared, it has none. If it has one, something imported a database consumer earlier: stop before a
 * server is built on it, with nothing yet read from or written to that database.
 */
async function refuseCapturedDatabase(): Promise<void> {
  const { poolManager } = await import('../../../src/integration/db/connection-pool')
  const pool = poolManager.get().getInternalPool() as unknown as { options: { connectionString?: string } }
  if (pool.options.connectionString) {
    throw new Error('MO-S2a inventory: the database pool already holds a connection string, so something imported a '
      + 'database consumer before the environment was cleared; refusing to start a server against that database')
  }
}

export interface CollectOptions {
  /** Called while the server is up and listening, with its port; used to ask it things without credentials. */
  whileRunning?: (port: number) => Promise<void>
}

export async function collectRuntimeInventory(options: CollectOptions = {}): Promise<RuntimeInventory> {
  const saved: Record<string, string | undefined> = {}
  for (const key of [...Object.keys(INVENTORY_ENV), ...Object.keys(JOB_ENV), ...UNSET_ENV]) saved[key] = process.env[key]
  for (const key of UNSET_ENV) delete process.env[key]
  Object.assign(process.env, INVENTORY_ENV, JOB_ENV)
  process.env.JWT_SECRET ??= 'mo-s2a-inventory-secret-0123456789abcdef'

  const restore = recordRegistrations()
  const inventory: RuntimeInventory = {
    routes: [], layers: [], mountFrames: [], pluginApis: {}, attendanceJobs: [], scheduledJobs: [], workdayProviders: [],
    hostServiceKeys: [], coreApiKeys: [], plugins: {},
  }
  try {
    await refuseCapturedDatabase()
    const { MetaSheetServer } = await import('../../../src/index')
    const { AttendanceScheduler } = await import('../../../src/services/AttendanceScheduler')
    const startAttendance = AttendanceScheduler.prototype.start
    const attendanceSchedulers: unknown[] = []
    const prototype = (MetaSheetServer as unknown as { prototype: Record<string, (...args: any[]) => unknown> }).prototype
    const jobOriginal = prototype.registerPluginAttendanceSchedulerJob
    const providerOriginal = prototype.registerPluginWorkdayCalendarProvider
    const contextOriginal = prototype.createPluginContext
    const serviceKeys = new Set<string>()
    const apiKeys = new Set<string>()
    prototype.registerPluginAttendanceSchedulerJob = function (this: unknown, pluginName: string, job: { name?: string }) {
      inventory.attendanceJobs.push(`${pluginName}:${job.name ?? '(unnamed)'}`)
      return jobOriginal.call(this, pluginName, job)
    }
    prototype.registerPluginWorkdayCalendarProvider = function (this: unknown, pluginName: string, provider: unknown) {
      inventory.workdayProviders.push(pluginName)
      return providerOriginal.call(this, pluginName, provider)
    }
    prototype.createPluginContext = function (this: unknown, loaded: unknown) {
      const context = contextOriginal.call(this, loaded) as { services?: object; api?: object }
      for (const key of Object.keys(context.services ?? {})) serviceKeys.add(key)
      for (const key of Object.keys(context.api ?? {})) apiKeys.add(key)
      return context
    }
    AttendanceScheduler.prototype.start = function (this: unknown) {
      attendanceSchedulers.push(this)
    }
    try {
      const server = new (MetaSheetServer as unknown as ServerClass)({
        port: 0, host: '127.0.0.1', pluginDirs: pluginDirectories(), manageProcessSignals: false,
      })
      await server.start()
      try {
        const internals = server as unknown as {
          app: { _router: { stack: Layer[] } }
          pluginApis: Map<string, Record<string, unknown>>
          pluginStatus: Map<string, { status: string }>
        }
        walk(internals.app._router.stack, [''], inventory, { order: 0 })
        const gateClass = await loadGateClass()
        for (const route of inventory.routes) route.gate = gateClass(route.method, route.path)
        for (const [namespace, api] of internals.pluginApis) inventory.pluginApis[namespace] = Object.keys(api).sort()
        for (const [name, state] of internals.pluginStatus) inventory.plugins[name] = state.status
        inventory.hostServiceKeys = [...serviceKeys].sort()
        inventory.coreApiKeys = [...apiKeys].sort()
        inventory.scheduledJobs = [
          ...attendanceSchedulers.flatMap(built => (built as { jobs: Array<{ name: string }> }).jobs.map(job => job.name)),
          ...await taskJobNames(),
        ]
        await options.whileRunning?.((server.getAddress() as { port: number }).port)
      } finally {
        await server.stop('MO_S2A_INVENTORY')
      }
    } finally {
      prototype.registerPluginAttendanceSchedulerJob = jobOriginal
      prototype.registerPluginWorkdayCalendarProvider = providerOriginal
      prototype.createPluginContext = contextOriginal
      AttendanceScheduler.prototype.start = startAttendance
    }
  } finally {
    restore()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  return inventory
}
