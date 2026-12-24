import { describe, expect, it, vi } from 'vitest'
import { MetaSheetServer } from '../../src/index'
import { createIntegrationTenantDirectoryContext } from '../../src/services/integration-tenant-directory-context'
import type { DatabaseAPI, DatabaseQueryResult, DatabaseTransaction, PluginContext } from '../../src/types/plugin'

// The host wiring test constructs the context without starting the server or opening a pool.
vi.mock('../../src/integration/db/connection-pool', () => ({
  poolManager: { get: () => ({ getInternalPool: () => ({}) }) },
}))
vi.mock('../../src/plugin-runtime-config', () => ({ resolvePluginRuntimeConfig: () => ({}) }))
// In a sparse checkout the two host imports of the cache registry resolve
// only by their original specifiers (from src/index and src/routes/internal).
vi.mock('../core/cache/CacheRegistry', () => ({ cacheRegistry: {} }))
vi.mock('../../core/cache/CacheRegistry', () => ({ cacheRegistry: {} }))
vi.mock('../../src/routes/attendance-admin', () => ({ attendanceAdminRouter: vi.fn() }))
vi.mock('../../src/routes/org-profile', () => ({}))
vi.mock('../../src/services/directory-pinyin', () => ({ directoryPinyinKey: vi.fn(), matchesDirectoryPinyin: vi.fn() }))

const identity = { userId: 'synthetic-user', tenantId: 'synthetic-tenant' }
const admitted = { member: true }
const denied = { member: false }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function reader() {
  return vi.fn(async (_sql: string, _params?: unknown[]): Promise<DatabaseQueryResult> => [{}])
}

function fixture() {
  const pool = reader()
  const connections: ReturnType<typeof reader>[] = []
  const host: DatabaseAPI = {
    query: pool,
    model: vi.fn(),
    async transaction<T>(callback: (tx: DatabaseTransaction) => Promise<T>) {
      const query = reader()
      connections.push(query)
      return callback({ query, commit: vi.fn(), rollback: vi.fn() })
    },
  }
  const { database, tenantPrincipalDirectory } = createIntegrationTenantDirectoryContext(host)
  const verify = () => tenantPrincipalDirectory.verifyTenantMembership(identity)
  return { host, database, tenantPrincipalDirectory, verify, pool, connections }
}

describe('integration tenant directory transaction scope', () => {
  it('uses the original query on each checkout, with no second checkout for a locked recheck', async () => {
    const { database, verify, pool, connections, tenantPrincipalDirectory } = fixture()
    expect(Object.keys(tenantPrincipalDirectory)).toEqual(['verifyTenantMembership'])
    expect(await verify()).toEqual(admitted)
    const replacement = reader()
    for (let i = 0; i < 2; i++) {
      const result = await database.transaction(async tx => {
        tx.query = replacement
        if (i === 1) connections[i].mockResolvedValueOnce([])
        expect(await verify()).toEqual(i === 0 ? admitted : denied)
        return i
      })
      expect(result).toBe(i)
      expect(connections[i]).toHaveBeenCalledTimes(1)
      expect(connections[i]).toHaveBeenCalledWith(
        expect.stringContaining('SELECT 1 FROM user_orgs'), [identity.userId, identity.tenantId],
      )
    }
    expect(replacement).not.toHaveBeenCalled()
    expect(pool).toHaveBeenCalledTimes(1)
    expect(await verify()).toEqual(admitted)
    expect(pool).toHaveBeenCalledTimes(2)
  })

  it('keeps simultaneous transactions isolated and ordinary queries on the pool', async () => {
    const { database, verify, pool, connections } = fixture()
    const release = deferred<void>()
    const first = database.transaction(async () => {
      connections[0].mockResolvedValueOnce([])
      await release.promise
      return verify()
    })
    const second = database.transaction(async () => {
      release.resolve()
      expect(await first).toEqual(denied)
      await database.query('SELECT 1')
      return verify()
    })
    expect(await verify()).toEqual(admitted)
    expect(await second).toEqual(admitted)
    expect(connections.map(query => query.mock.calls.length)).toEqual([1, 1])
    expect(pool).toHaveBeenCalledTimes(2)
    expect(pool).toHaveBeenCalledWith('SELECT 1')
  })

  it('restores the parent after nested success and rollback, denying a failed query without retry', async () => {
    const { database, verify, pool, connections } = fixture()
    const failure = new Error('synthetic failure')
    await database.transaction(async () => {
      await database.transaction(async () => {
        connections[1].mockRejectedValueOnce(failure)
        expect(await verify()).toEqual(denied)
      })
      expect(await verify()).toEqual(admitted)
      await expect(database.transaction(async () => {
        expect(await verify()).toEqual(admitted)
        throw failure
      })).rejects.toBe(failure)
      expect(await verify()).toEqual(admitted)
    })
    expect(connections.map(query => query.mock.calls.length)).toEqual([2, 1, 1])
    expect(pool).not.toHaveBeenCalled()
  })

  it('never substitutes a live parent for a completed child or shares a checkout across plugin instances', async () => {
    const { host, database, verify, pool, connections } = fixture()
    const sibling = createIntegrationTenantDirectoryContext(host)
    const start = deferred<void>()
    let detached!: ReturnType<typeof verify>
    await database.transaction(async () => {
      await database.transaction(async () => {
        detached = start.promise.then(verify)
      })
      start.resolve()
      expect(await detached).toEqual(denied)
      expect(await verify()).toEqual(admitted)
      expect(pool).not.toHaveBeenCalled()
      pool.mockResolvedValueOnce([])
      expect(await sibling.tenantPrincipalDirectory.verifyTenantMembership(identity)).toEqual(denied)
    })
    expect(connections.map(query => query.mock.calls.length)).toEqual([1, 0])
    expect(pool).toHaveBeenCalledTimes(1)
  })

  it.each(['commit', 'rollback'])('refuses detached work and late query results after %s', async outcome => {
    const { database, verify, pool, connections } = fixture()
    const start = deferred<void>()
    const answer = deferred<DatabaseQueryResult>()
    let detached!: ReturnType<typeof verify>
    let pending!: ReturnType<typeof verify>
    const operation = database.transaction(async () => {
      connections[0].mockReturnValueOnce(answer.promise)
      pending = verify()
      detached = start.promise.then(verify)
      if (outcome === 'rollback') throw new Error('synthetic rollback')
    })
    if (outcome === 'rollback') await expect(operation).rejects.toThrow('synthetic rollback')
    else await operation
    await database.transaction(async () => {
      start.resolve()
      answer.resolve([{}])
      expect(await pending).toEqual(denied)
      expect(await detached).toEqual(denied)
      expect(await verify()).toEqual(admitted)
    })
    expect(connections.map(query => query.mock.calls.length)).toEqual([1, 1])
    expect(pool).not.toHaveBeenCalled()
  })

  it('wires the directory only to its own plugin context without mutating the shared database', async () => {
    const { host, pool, connections } = fixture()
    const runtime = { createPluginCapability: () => ({}) }
    const server = Object.assign(Object.create(MetaSheetServer.prototype), {
      injector: { get: () => ({ database: host }) },
      yidaOwnerRuntime: runtime,
      yidaInitializationRuntime: runtime,
      yidaConnectionTestRuntime: runtime,
      yidaReconciliationRuntime: runtime,
    }) as { createPluginContext(loaded: unknown): PluginContext }
    const context = (name: string) => server.createPluginContext({
      manifest: { name, version: '0.0.0' }, path: '/synthetic',
    })
    const integration = context('plugin-integration-core')
    const other = context('plugin-integration-core-shadow')
    expect(other.services?.tenantPrincipalDirectory).toBeUndefined()
    expect(other.api.database).toBe(host)
    expect(integration.api.database).not.toBe(host)
    expect(integration.core.database).toBe(integration.api.database)
    expect(Object.keys(integration.api.database).sort()).toEqual(Object.keys(host).sort())
    const directory = integration.services!.tenantPrincipalDirectory!
    await integration.api.database.transaction(async () => {
      expect(await directory.verifyTenantMembership(identity)).toEqual(admitted)
      expect(pool).not.toHaveBeenCalled()
    })
    await other.api.database.transaction(async () => {
      expect(await directory.verifyTenantMembership(identity)).toEqual(admitted)
    })
    expect(connections.map(query => query.mock.calls.length)).toEqual([1, 0])
    expect(pool).toHaveBeenCalledTimes(1)
  })
})
