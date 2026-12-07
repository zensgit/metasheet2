/**
 * AOI-0 F4, the core half of the shadow recorder's pool safety: `database.poolHeadroom()` in the
 * composition root (src/index.ts). The recorder tests feed a fake accessor and the real-DB suites
 * never fill the main pool, so a wrong mapping (waiting or total pinned to 0) passed them all. This
 * file pins the accessor itself without widening core: it takes the one `poolHeadroom` property of the
 * plugin `database` API from src/index.ts, transpiles that arrow function alone and runs it against
 * fake pools with distinct counters and against a real pg Pool whose counters are driven by a client
 * class that never opens a connection.
 */
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'
import ts from 'typescript'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const INDEX = path.resolve(__dirname, '../../src/index.ts')
const requireCjs = createRequire(import.meta.url)
const shadow = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs') as {
  hasAttendanceSessionOrgShadowPoolHeadroomV1: (stats: unknown) => boolean
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  ts.forEachChild(node, (child) => walk(child, visit))
}

function namedProperty(object: ts.ObjectLiteralExpression, name: string): ts.PropertyAssignment[] {
  return object.properties.filter((property): property is ts.PropertyAssignment =>
    ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === name)
}

function loadAccessor() {
  const source = ts.createSourceFile(INDEX, fs.readFileSync(INDEX, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const accessors: ts.PropertyAssignment[] = []
  walk(source, (node) => {
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'poolHeadroom') accessors.push(node)
  })
  const accessor = accessors[0]
  const api = accessor?.parent
  const owner = api?.parent
  // `poolManager.get(...)` calls inside one property, as argument lists.
  const getCalls = (property: ts.PropertyAssignment | undefined) => {
    const calls: string[][] = []
    if (property) {
      walk(property.initializer, (node) => {
        if (ts.isCallExpression(node) && node.expression.getText(source) === 'poolManager.get') calls.push(node.arguments.map((arg) => arg.getText(source)))
      })
    }
    return calls
  }
  const property = (name: string) => (api && ts.isObjectLiteralExpression(api) ? namedProperty(api, name) : [])
  const make = () => {
    const js = ts.transpileModule(`const __accessor = ${accessor!.initializer.getText(source)}\n`, {
      compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    }).outputText
    // Only the accessor's own text from src/index.ts; poolManager is the one free name it uses.
    return new Function('poolManager', `${js}\nreturn __accessor`) as (poolManager: unknown) => () => unknown
  }
  return { accessors, api, owner, source, property, getCalls, make }
}

/** A poolManager whose get() records its arguments and hands out the given pool. */
function fakePoolManager(pool: unknown) {
  const calls: unknown[][] = []
  return { calls, poolManager: { get: (...args: unknown[]) => { calls.push(args); return { getInternalPool: () => pool } } } }
}

/** A pg client that never opens a connection: connects at once, ends at once, refuses SQL. */
class OfflineClient extends EventEmitter {
  _queryable = true
  _ending = false
  connect(callback: (error: Error | null) => void) { setImmediate(() => callback(null)) }
  end(callback?: () => void) {
    this._ending = true
    this._queryable = false
    if (callback) setImmediate(callback)
    return Promise.resolve()
  }
  query() { return Promise.reject(new Error('offline client: no SQL')) }
}

describe('AOI-0 F4: the core poolHeadroom() accessor', () => {
  it('is the one poolHeadroom in src/index.ts, beside query and transaction of the plugin database API, and reads the same default pool', () => {
    const { accessors, api, owner, property, getCalls } = loadAccessor()
    expect(accessors).toHaveLength(1)
    expect(api && ts.isObjectLiteralExpression(api)).toBe(true)
    expect(owner && ts.isPropertyAssignment(owner) && ts.isIdentifier(owner.name) ? owner.name.text : null).toBe('database')
    for (const name of ['query', 'transaction', 'poolHeadroom']) {
      expect(property(name), name).toHaveLength(1)
      // poolManager.get() with no argument: the main pool, the one query and transaction use.
      expect(getCalls(property(name)[0]), name).toEqual([[]])
    }
  })

  it('maps each counter of the pool it reads to its own field', () => {
    const { make } = loadAccessor()
    const pool = { totalCount: 5, idleCount: 2, waitingCount: 3, options: { max: 11 } }
    const { calls, poolManager } = fakePoolManager(pool)
    expect(make()(poolManager)()).toEqual({ total: 5, idle: 2, waiting: 3, max: 11 })
    expect(calls).toEqual([[]])
  })

  it('reads a missing or non-numeric counter as null, never 0, and the recorder then opens nothing (round 2, H7a)', () => {
    const { make } = loadAccessor()
    const read = (pool: unknown) => make()(fakePoolManager(pool).poolManager)()
    expect(read({})).toEqual({ total: null, idle: null, waiting: null, max: null })
    expect(read({ totalCount: 1, idleCount: 1, waitingCount: 0, options: { max: '9' } })).toEqual({ total: 1, idle: 1, waiting: 0, max: null })
    // one counter missing while max is valid: that one is null, the others as read
    const waitingMissing = read({ totalCount: 1, idleCount: 1, options: { max: 20 } }) as Record<string, unknown>
    expect(waitingMissing).toEqual({ total: 1, idle: 1, waiting: null, max: 20 })
    expect(read({ totalCount: Number.NaN, idleCount: 1, waitingCount: 0, options: { max: 20 } })).toEqual({ total: null, idle: 1, waiting: 0, max: 20 })
    expect(read({ totalCount: '1', idleCount: 1, waitingCount: 0, options: { max: 20 } })).toEqual({ total: null, idle: 1, waiting: 0, max: 20 })
    // the same snapshot with the missing counter read as 0 would have been admitted
    expect(shadow.hasAttendanceSessionOrgShadowPoolHeadroomV1({ ...waitingMissing, waiting: 0 })).toBe(true)
    expect(shadow.hasAttendanceSessionOrgShadowPoolHeadroomV1(waitingMissing)).toBe(false)
    expect(shadow.hasAttendanceSessionOrgShadowPoolHeadroomV1(read({}))).toBe(false)
  })

  it('on a real pg Pool sees the checked-out connection, the queued request and the idle one', async () => {
    const { make } = loadAccessor()
    const pool = new pg.Pool({ max: 1, Client: OfflineClient as unknown as typeof pg.Client })
    const read = make()(fakePoolManager(pool).poolManager)
    expect(read()).toEqual({ total: 0, idle: 0, waiting: 0, max: 1 })
    const first = await pool.connect()
    expect(read()).toEqual({ total: 1, idle: 0, waiting: 0, max: 1 })
    const queued = pool.connect()
    expect(read()).toEqual({ total: 1, idle: 0, waiting: 1, max: 1 })
    first.release()
    const second = await queued
    expect(read()).toEqual({ total: 1, idle: 0, waiting: 0, max: 1 })
    second.release()
    expect(read()).toEqual({ total: 1, idle: 1, waiting: 0, max: 1 })
    await pool.end()
    expect(read()).toEqual({ total: 0, idle: 0, waiting: 0, max: 1 })
  })
})
