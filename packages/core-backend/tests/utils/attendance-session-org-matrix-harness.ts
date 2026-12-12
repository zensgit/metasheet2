import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import express from 'express'
import type { Request, Response } from 'express'
import { expect, vi } from 'vitest'

const require = createRequire(import.meta.url)
export const SESSION = 'org-session'
export const MIXED_CASE_SESSION = 'aBcDeF12-1234-4AbC-bCdE-12345aBcDeF6'
export const PROFILE = 'org-profile'
const SELECTOR = 'org-selected'
export const ID = '11111111-1111-4111-8111-111111111111'
export const DAY = '2026-12-02'
export const selectorVariants = [
  'unnamed', 'selector', 'claimless', 'headerPrincipal', 'headerSelector', 'bodySelector',
  'numericSelector', 'blankSelector', 'defaultClaim', 'arraySelector', 'matching', 'blankBody', 'matchingBody', 'noPrincipal',
  'bodyNumber', 'bodyArray', 'bodyObject', 'bodyNull',
] as const

export type Call = [string, ...unknown[]]
export type Run = { status: number; bytes: string; headers: Record<string, string>; calls: Call[] }
export type Delta = { routeFamily: string; outcome: string; count: number; categories: Record<string, string> }
type Recorder = {
  flush(): Promise<{ ok: boolean }>
  whenIdleForTesting(): Promise<void>
  snapshotForTesting(): { calibrated: boolean; deltas: Delta[] }
}
type Cell = { run: Run; deltas: Delta[]; sharesPutHandler: boolean; foreignRowsUnchanged: boolean }
export type MatrixOutputs<V extends string> = Record<string, Partial<Record<V, Cell>>>
type Handler = (req: unknown, res: unknown, next: () => void) => Promise<unknown>
type RouteMatch = { path: string; handler: Handler }
type ProbeResponse = Response<unknown, { matched: (route: RouteMatch) => void }>

export function selectorRequest(key: string, body: MatrixData, query: MatrixData, id = ID) {
  const headers: MatrixData = {}
  if (key === 'headerPrincipal') headers['x-user-id'] = 'actor'
  if (key === 'headerSelector') headers['x-org-id'] = SELECTOR
  if (key === 'selector' || key === 'invalidForeign' || key === 'invalidAfterForeign') query.orgId = SELECTOR
  if (['matching', 'invalidMatching', 'missingRow', 'invalidAfterMatching'].includes(key)) query.orgId = SESSION
  if (key === 'mixedCaseClaim') query.orgId = MIXED_CASE_SESSION
  if (key === 'numericSelector') query.orgId = 17
  if (key === 'arraySelector') query.orgId = [SESSION, SELECTOR]
  if (key === 'blankSelector') query.orgId = '   '
  if (key === 'bodySelector') body.orgId = SELECTOR
  if (key === 'blankBody') body.orgId = '  '
  if (key === 'matchingBody') body.orgId = SESSION
  if (key === 'bodyNumber') body.orgId = 17
  if (key === 'bodyArray') body.orgId = [SESSION]
  if (key === 'bodyObject') body.orgId = { org: SESSION }
  if (key === 'bodyNull') body.orgId = null
  const profile = ['unnamed', 'selector', 'bodySelector', 'numericSelector', 'blankSelector', 'foreignRow', 'bodyNull'].includes(key)
  const claim = key === 'defaultClaim' ? 'default' : key === 'mixedCaseClaim' ? MIXED_CASE_SESSION : SESSION
  return {
    user: key === 'headerPrincipal' || key === 'noPrincipal' ? undefined : { id: 'actor', ...(profile ? { orgId: PROFILE } : {}) },
    authenticatedTenantId: key === 'claimless' ? undefined : claim,
    params: { id },
    query, body, headers, get: () => undefined, ip: null, correlationId: 'matrix-request',
  }
}

export type MatrixMode = 'off' | 'shadow' | 'enforce' | 'upper'
export type MatrixData = Record<string, unknown>
export type MatrixRoute = { id: string; method: string; path: string; body?: MatrixData; invalid?: MatrixData }

export async function captureOrgMatrix<R extends MatrixRoute, V extends string>(mode: MatrixMode, pluginDir: string, options: {
  routes: R[]
  cases(route: R): V[]
  request(route: R, key: V): unknown
  seed(route: R, key: V): void
  query(sql: string, params: unknown[]): Promise<MatrixData[]>
  services?(record: (name: string, ...args: unknown[]) => void): MatrixData
  foreignSnapshot(): string
}): Promise<MatrixOutputs<V>> {
  const { routes, cases, request } = options
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode === 'enforce' ? 'true' : mode === 'upper' ? 'TRUE' : '')
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', mode === 'shadow' ? 'shadow' : '')
  vi.stubEnv('ATTENDANCE_JOB_ORG_FANOUT_V1', '')
  vi.stubEnv('RBAC_BYPASS', 'true')
  let nextId = 0
  const uuid = vi.spyOn(require('node:crypto'), 'randomUUID').mockImplementation(() => {
    nextId += 1
    return '22222222-2222-4222-8222-' + String(nextId).padStart(12, '0')
  })
  function clearModules() {
    for (const key of Object.keys(require.cache)) if (key.startsWith(pluginDir + '/')) delete require.cache[key]
  }
  clearModules()
  if (mode === 'enforce' || mode === 'upper') {
    require(resolve(pluginDir, 'lib/attendance-session-org.cjs')).ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  }

  const scope = new AsyncLocalStorage<Call[]>()
  function mark(name: string, ...args: unknown[]) {
    // Preserve an explicitly undefined property or bind through the JSON oracle.
    // The synthetic inputs contain only JSON values, Dates and undefined.
    const calls = scope.getStore()
    if (!calls) return
    const captured = JSON.stringify(args, function (key, value) {
      if (value === undefined) return { $undefined: true }
      if (this[key] instanceof Date) return { $date: this[key].toISOString() }
      return value
    })
    calls.push([name, ...JSON.parse(captured)])
  }

  async function query(sql: string, params: unknown[] = []) {
    mark(sql, params)
    return options.query(sql, params)
  }
  const db = {
    query,
    transaction: async (fn: (trx: { query: typeof query }) => Promise<unknown>) => {
      mark('BEGIN')
      try {
        const result = await fn({ query })
        mark('COMMIT')
        return result
      } catch (error) {
        mark('ROLLBACK')
        throw error
      }
    },
  }
  let recorder: Recorder | undefined
  if (mode === 'shadow') {
    const shadow = require(resolve(pluginDir, 'lib/attendance-session-org-shadow.cjs'))
    const create = shadow.createAttendanceSessionOrgShadowRecorderV1
    shadow.createAttendanceSessionOrgShadowRecorderV1 = (options: object) => {
      recorder = create({ ...options, db: {
        poolHeadroom: () => ({ total: 2, idle: 2, waiting: 0, max: 20 }),
        transaction: async (fn: (trx: unknown) => Promise<unknown>) => fn({ query: async (sql: string) => {
          if (sql === shadow.HEARTBEAT_SQL) return [{ db_now_ms: Date.now() }]
          if (sql === shadow.INSERT_SAMPLE_SQL) return [{ inserted: true }]
          return []
        } }),
      } })
      return recorder
    }
  }
  const handlers = new Map<string, Handler>()
  const registrationCounts = new Map<string, number>()
  function normalizedKey(key: string) {
    return key.toLowerCase().replace(/:\w+/g, ':param').replace(/\/+$/, '')
  }
  // Core mounts in registration order with Express's default case and slash matching.
  const router = express.Router()
  const plugin = require(resolve(pluginDir, 'index.cjs'))
  const outputs: MatrixOutputs<V> = {}

  try {
    await plugin.activate({
      api: {
        database: db,
        events: { emit: (name: string, data: unknown) => mark(name, data) },
        http: {
          addRoute: (method: string, path: string, handler: Handler) => {
            const key = method.toUpperCase() + ' ' + path
            const normalized = normalizedKey(key)
            registrationCounts.set(normalized, (registrationCounts.get(normalized) ?? 0) + 1)
            if (!handlers.has(key)) handlers.set(key, handler)
            const verb = method.toLowerCase() as 'get' | 'post' | 'put' | 'delete' | 'patch'
            router[verb](path, (_req, res: ProbeResponse) => {
              res.locals.matched({ path, handler })
            })
          },
        },
      },
      services: options.services?.(mark) ?? {},
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    })
    for (const route of routes) {
      const path = '/api/attendance' + route.path
      const key = route.method + ' ' + path
      expect(registrationCounts.get(normalizedKey(key)), mode + ' registration count for ' + key).toBe(1)
      const census = handlers.get(key)
      if (!census) throw new Error('Unregistered ' + route.id)
      const url = path.replace(/:\w+/g, ID)
      const first = await new Promise<RouteMatch | undefined>((matched, reject) => {
        const req = { method: route.method, url } as Request
        const res = { locals: { matched } } as ProbeResponse
        router(req, res, error => {
          if (error) reject(error)
          else matched(undefined)
        })
      })
      expect(first?.handler, `${mode} ${key} should reach its census handler first (matched ${first?.path ?? 'no route'})`).toBe(census)
    }
    if (recorder) {
      expect(await recorder.flush()).toMatchObject({ ok: true })
      expect(recorder.snapshotForTesting().calibrated).toBe(true)
    }
    for (const route of routes) {
      const handler = handlers.get(route.method + ' /api/attendance' + route.path)!
      const sharesPutHandler = route.path.endsWith('/update')
        && handler === handlers.get('PUT /api/attendance' + route.path.slice(0, -7))
      outputs[route.id] = {}
      for (const key of cases(route)) {
        plugin.resetAttendanceSettingsCacheForTests()
        nextId = 0
        options.seed(route, key)
        const foreignRowsBefore = options.foreignSnapshot()
        const calls: Call[] = []
        const headers: Record<string, string> = {}
        const response = {
          statusCode: 200, bytes: '', headersSent: false,
          status(code: number) { this.statusCode = code; return this },
          json(data: unknown) { return this.send(JSON.stringify(data)) },
          setHeader(name: string, value: string) { headers[name] = value },
          send(bytes: string) { this.bytes = bytes; this.headersSent = true; return this },
        }
        await scope.run(calls, () => handler(request(route, key), response, () => undefined))
        expect(response.headersSent, route.id + ' ' + key).toBe(true)
        const foreignRowsUnchanged = options.foreignSnapshot() === foreignRowsBefore
        let deltas: Delta[] = []
        if (recorder) {
          await recorder.whenIdleForTesting()
          deltas = recorder.snapshotForTesting().deltas
          expect(await recorder.flush()).toMatchObject({ ok: true })
        }
        outputs[route.id][key] = {
          run: { status: response.statusCode, bytes: response.bytes, headers, calls },
          deltas, sharesPutHandler, foreignRowsUnchanged,
        }
      }
    }
    return outputs
  } finally {
    await plugin.deactivate()
    clearModules()
    uuid.mockRestore()
    vi.unstubAllEnvs()
  }
}
