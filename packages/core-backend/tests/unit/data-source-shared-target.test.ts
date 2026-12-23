import express from 'express'
import request from 'supertest'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/audit/audit', () => ({ auditLog: vi.fn(async () => {}) }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: vi.fn(async () => false),
  userHasPermission: vi.fn(async () => false),
  listUserPermissions: vi.fn(async () => []),
  invalidateUserPerms: vi.fn(),
  getPermCacheStatus: vi.fn(),
}))
vi.mock('../../src/rbac/namespace-admission', () => ({
  isPermissionAllowedByNamespaceAdmission: vi.fn(async () => true),
}))

import type { DataSourceConfig } from '../../src/data-adapters/BaseAdapter'
import { PostgresAdapter } from '../../src/data-adapters/PostgresAdapter'
import {
  DATA_SOURCE_SHARED_CODE,
  DataSourceManager,
} from '../../src/data-adapters/DataSourceManager'
import { dataSourcesRouter, initializeDataSourceManager } from '../../src/routes/data-sources'
import { usePinnedServer } from '../utils/pinned-server'

interface ShareRow {
  id: string
  connection_id: string
  revoked_at: Date | null
  tenant_id: string
}

function makeHarness() {
  const rows = new Map<string, Record<string, unknown>>()
  const externalSystems: Array<{ id: string; connection_id: string }> = []
  const shares: ShareRow[] = []
  const ops: string[] = []
  const writes: string[] = []
  const isolation: string[] = []
  const transactions: Array<{ committed: boolean }> = []
  const control: { shareQueryError: 'missing' | 'other' | null } = { shareQueryError: null }

  function executor(tag: 'db' | 'trx', view: Map<string, Record<string, unknown>>) {
    return {
      selectFrom(table: string) {
        let id: string | undefined
        let revokedNull = false
        let lock = 'select'
        const b = {
          selectAll: () => b,
          select: () => b,
          where: (column: unknown, operator: unknown, value: unknown) => {
            if (column === 'id' || column === 'connection_id') id = value as string
            if (column === 'revoked_at' && operator === 'is' && value === null) revokedNull = true
            return b
          },
          forUpdate: () => {
            lock = 'lock'
            return b
          },
          forKeyShare: () => {
            lock = 'key-share'
            return b
          },
          limit: () => b,
          execute: async () => {
            if (table === 'data_sources') {
              if (id !== undefined) {
                ops.push(`${lock}:data_sources:${id}@${tag}`)
                const row = view.get(id)
                return row ? [row] : []
              }
              return [...view.values()].filter((row) => row.is_active === true && row.deleted_at == null)
            }
            if (table === 'integration_external_systems') {
              ops.push(`${lock}:external:${String(id)}@${tag}`)
              return externalSystems.filter((row) => row.connection_id === id)
            }
            if (table === 'integration_connection_shares') {
              ops.push(`shares:${String(id)}@${tag}`)
              if (control.shareQueryError === 'missing') {
                throw Object.assign(new Error('synthetic missing table'), { code: '42P01' })
              }
              if (control.shareQueryError === 'other') {
                throw Object.assign(new Error('synthetic query failure'), { code: '08006' })
              }
              return shares.filter((row) => row.connection_id === id && (!revokedNull || row.revoked_at === null))
            }
            throw new Error(`unexpected table: ${table}`)
          },
        }
        return b
      },
      insertInto(table: string) {
        if (table !== 'data_sources') throw new Error(`unexpected insert: ${table}`)
        let pending: Record<string, unknown> = {}
        let updateSet: Record<string, unknown> | undefined
        const b = {
          values: (value: Record<string, unknown>) => {
            pending = value
            return b
          },
          onConflict: (cb: (oc: unknown) => unknown) => {
            const oc = {
              column: () => ({
                doUpdateSet: (value: Record<string, unknown>) => {
                  updateSet = value
                  return oc
                },
              }),
            }
            cb(oc)
            return b
          },
          execute: async () => {
            const id = pending.id as string
            writes.push(`${id}@${tag}`)
            if (view.has(id) && updateSet) view.set(id, { ...view.get(id), ...updateSet })
            else view.set(id, { ...pending })
            return []
          },
        }
        return b
      },
      updateTable: () => {
        const b = { set: () => b, where: () => b, execute: async () => [] }
        return b
      },
      getExecutor: () => ({
        transformQuery: (query: unknown) => query,
        compileQuery: (query: unknown) => ({ query, sql: '', parameters: [] }),
        executeQuery: async () => ({ rows: [] }),
      }),
    }
  }

  const db = {
    ...executor('db', rows),
    transaction: () => ({
      setIsolationLevel(level: string) { isolation.push(level); return this },
      execute: async <T>(cb: (trx: unknown) => Promise<T>): Promise<T> => {
        const transaction = { committed: false }
        transactions.push(transaction)
        const staged = new Map(rows)
        const result = await cb(executor('trx', staged))
        rows.clear()
        for (const [key, value] of staged) rows.set(key, value)
        transaction.committed = true
        return result
      },
    }),
  }

  return { db, rows, externalSystems, shares, ops, writes, isolation, transactions, control }
}

function configFor(type: string, id = 'ds-shared'): DataSourceConfig {
  const base = {
    id,
    name: 'synthetic source',
    options: { autoConnect: false },
    credentials: { username: 'old-user', password: 'old-password' },
  }
  if (type === 'http' || type === 'plm') {
    return {
      ...base,
      type,
      connection: { baseURL: 'https://old.example.invalid', headers: { 'x-tenant-id': 'old-tenant' } },
    }
  }
  if (type === 'sqlserver') {
    return { ...base, type, connection: { server: 'old-db.example.invalid', port: 1433, database: 'old_db' } }
  }
  if (type === 'mongodb') {
    return { ...base, type, connection: { uri: 'mongodb://old-db.example.invalid/old_db' } }
  }
  if (type === 'custom') {
    return {
      ...base,
      type,
      connection: { connectionString: 'old-connection', schema: 'old_schema', instanceName: 'old_instance' },
    }
  }
  return {
    ...base,
    type,
    connection: { host: 'old-db.example.invalid', port: type === 'mysql' ? 3306 : 5432, database: 'old_db' },
  }
}

async function managerFor(type = 'postgres') {
  const harness = makeHarness()
  const manager = new DataSourceManager({ db: harness.db as never })
  if (type === 'custom' || type === 'mongodb') manager.registerAdapterType(type, PostgresAdapter)
  const config = configFor(type)
  await manager.addDataSource(config, { ownerId: 'owner-a', tenantId: 'tenant-a' })
  for (const log of [harness.writes, harness.ops, harness.transactions]) log.length = 0
  const adapter = manager.getDataSource(config.id)
  return { harness, manager, config, adapter }
}

function share(harness: ReturnType<typeof makeHarness>, connectionId = 'ds-shared', revokedAt: Date | null = null) {
  harness.externalSystems.push({ id: `system-for-${connectionId}`, connection_id: connectionId })
  harness.shares.push({ id: `grant-for-${connectionId}`, connection_id: connectionId, revoked_at: revokedAt, tenant_id: 'tenant-a' })
}

async function expectSharedRefusal(
  manager: DataSourceManager,
  adapter: unknown,
  harness: ReturnType<typeof makeHarness>,
  next: DataSourceConfig,
) {
  const before = JSON.stringify(harness.rows.get(next.id))
  const error = await manager.updateDataSource(next.id, next, { ownerId: 'owner-a' }).then(
    () => null,
    (cause: unknown) => cause as { status?: number; code?: string; message?: string },
  )
  expect(error).toMatchObject({ status: 409, code: DATA_SOURCE_SHARED_CODE })
  expect(error?.message).toContain('取消共享')
  expect(JSON.stringify(error)).not.toContain('grant-for-')
  expect(JSON.stringify(error)).not.toContain('tenant-a')
  expect(JSON.stringify(error)).not.toContain('system-for-')
  expect(JSON.stringify(harness.rows.get(next.id))).toBe(before)
  expect(harness.writes).toEqual([])
  expect(harness.transactions).toEqual([{ committed: false }])
  expect(new Set(harness.isolation)).toEqual(new Set(['read committed']))
  expect(manager.getDataSource(next.id)).toBe(adapter)
  expect(harness.ops).toEqual([
    `lock:data_sources:${next.id}@trx`,
    `key-share:external:${next.id}@trx`,
    `shares:${next.id}@trx`,
  ])
}

describe('shared data-source target protection', () => {
  it.each(['host', 'port', 'database'] as const)('refuses a PostgreSQL %s change without writing or swapping the adapter', async (key) => {
    const { harness, manager, config, adapter } = await managerFor()
    share(harness)
    const value = key === 'port' ? 6543 : key === 'host' ? 'new-db.example.invalid' : 'new_db'
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      connection: { ...config.connection, [key]: value },
    })
  })

  it('refuses an adapter type change', async () => {
    const { harness, manager, config, adapter } = await managerFor()
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, { ...config, type: 'postgresql' })
  })

  it('refuses a SQL Server server change', async () => {
    const { harness, manager, config, adapter } = await managerFor('sqlserver')
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      connection: { ...config.connection, server: 'new-db.example.invalid' },
    })
  })

  it.each(['baseURL', 'url'] as const)('refuses an HTTP %s change', async (key) => {
    const { harness, manager, config, adapter } = await managerFor('http')
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      connection: { ...config.connection, [key]: 'https://new.example.invalid' },
    })
  })

  it('refuses an HTTP Host header change', async () => {
    const { harness, manager, config, adapter } = await managerFor('http')
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      connection: { ...config.connection, headers: { Host: 'new.example.invalid' } },
    })
  })

  it('refuses an HTTP registered endpoint change', async () => {
    const { harness, manager, config, adapter } = await managerFor('http')
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      options: { ...config.options, endpoints: { read: { url: 'https://new.example.invalid/read', method: 'GET' } } },
    })
  })

  it.each(['host', 'socketPath', 'user'] as const)('refuses a MySQL driver option %s change', async (key) => {
    const { harness, manager, config, adapter } = await managerFor('mysql')
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      options: { ...config.options, [key]: key === 'user' ? 'new-user' : 'new-target' },
    })
  })

  it('refuses a PLM tenant change', async () => {
    const { harness, manager, config, adapter } = await managerFor('plm')
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      options: { ...config.options, tenantId: 'new-tenant' },
    })
  })

  it('refuses a MongoDB connection-string change', async () => {
    const { harness, manager, config, adapter } = await managerFor('mongodb')
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      connection: { uri: 'mongodb://new-db.example.invalid/new_db' },
    })
  })

  it.each(['connectionString', 'schema', 'instanceName'] as const)('treats an uncertain custom-adapter %s as a target', async (key) => {
    const { harness, manager, config, adapter } = await managerFor('custom')
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      connection: { ...config.connection, [key]: 'new-target' },
    })
  })

  it('treats an unknown option of a custom adapter as a target', async () => {
    const { harness, manager, config, adapter } = await managerFor('custom')
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      options: { ...config.options, endpointHost: 'new-target' },
    })
  })

  it('refuses a username change because the visible data can differ by login', async () => {
    const { harness, manager, config, adapter } = await managerFor()
    share(harness)
    await expectSharedRefusal(manager, adapter, harness, {
      ...config,
      credentials: { ...config.credentials, username: 'new-user' },
    })
  })

  it('allows a target change after the grant is revoked', async () => {
    const { harness, manager, config } = await managerFor()
    share(harness, config.id, new Date('2026-01-01T00:00:00Z'))
    const next = { ...config, connection: { ...config.connection, host: 'new-db.example.invalid' } }
    await manager.updateDataSource(config.id, next, { ownerId: 'owner-a' })
    expect(manager.getDataSource(config.id).getConfig().connection.host).toBe('new-db.example.invalid')
    expect(harness.transactions).toEqual([{ committed: true }])
  })

  it('allows the same target change with no grant and persists exactly the new target', async () => {
    const { harness, manager, config } = await managerFor()
    const next = { ...config, connection: { ...config.connection, database: 'new_db' } }
    await manager.updateDataSource(config.id, next, { ownerId: 'owner-a' })
    const stored = harness.rows.get(config.id) as { config: { connection: Record<string, unknown> } }
    expect(stored.config.connection).toEqual(next.connection)
    expect(manager.getDataSource(config.id).getConfig().connection).toEqual(next.connection)
    expect(harness.transactions).toEqual([{ committed: true }])
  })

  it.each(['password', 'apiKey', 'token', 'bearerToken'] as const)('allows a shared source to rotate only %s', async (key) => {
    const { harness, manager, config } = await managerFor()
    share(harness)
    await manager.updateDataSource(config.id, {
      ...config,
      credentials: { ...config.credentials, [key]: 'new-secret' },
    }, { ownerId: 'owner-a' })
    expect(manager.getDataSource(config.id).getConfig().credentials?.[key]).toBe('new-secret')
    expect(harness.ops.filter((op) => op.startsWith('shares:'))).toEqual([])
  })

  it('allows a shared source to change only its name', async () => {
    const { harness, manager, config } = await managerFor()
    share(harness)
    await manager.updateDataSource(config.id, { ...config, name: 'renamed source' }, { ownerId: 'owner-a' })
    expect(manager.getDataSource(config.id).getConfig().name).toBe('renamed source')
    expect(harness.ops.filter((op) => op.startsWith('shares:'))).toEqual([])
  })

  it('allows resending an identical target while shared', async () => {
    const { harness, manager, config } = await managerFor()
    share(harness)
    await manager.updateDataSource(config.id, {
      ...config,
      connection: { ...config.connection },
    }, { ownerId: 'owner-a' })
    expect(harness.ops.filter((op) => op.startsWith('shares:'))).toEqual([])
    expect(harness.transactions).toEqual([{ committed: true }])
  })

  it('does not take an undefined option for a change', async () => {
    const { harness, manager, config } = await managerFor('mysql')
    const row = harness.rows.get(config.id) as { config: unknown }
    row.config = JSON.parse(JSON.stringify(row.config))
    share(harness)
    await manager.updateDataSource(config.id, { ...config, options: { ...config.options, socketPath: undefined } }, { ownerId: 'owner-a' })
    expect(harness.transactions).toEqual([{ committed: true }])
  })

  it('ignores a grant belonging to another data source', async () => {
    const { harness, manager, config } = await managerFor()
    share(harness, 'another-source')
    await manager.updateDataSource(config.id, {
      ...config,
      connection: { ...config.connection, host: 'new-db.example.invalid' },
    }, { ownerId: 'owner-a' })
    expect(manager.getDataSource(config.id).getConfig().connection.host).toBe('new-db.example.invalid')
  })

  it('fails closed on a share-query error without writing or swapping', async () => {
    const { harness, manager, config, adapter } = await managerFor()
    harness.control.shareQueryError = 'other'
    const before = JSON.stringify(harness.rows.get(config.id))
    await expect(manager.updateDataSource(config.id, {
      ...config,
      connection: { ...config.connection, host: 'new-db.example.invalid' },
    }, { ownerId: 'owner-a' })).rejects.toMatchObject({ code: '08006' })
    expect(JSON.stringify(harness.rows.get(config.id))).toBe(before)
    expect(harness.writes).toEqual([])
    expect(manager.getDataSource(config.id)).toBe(adapter)
    expect(harness.transactions).toEqual([{ committed: false }])
  })

  it('refuses a create at the id of a shared source this process never loaded', async () => {
    const { harness, config } = await managerFor()
    share(harness)
    const before = JSON.stringify(harness.rows.get(config.id))
    const restarted = new DataSourceManager({ db: harness.db as never })
    const create = (next: DataSourceConfig) => restarted.addDataSource(next, { ownerId: 'owner-a', tenantId: 'tenant-a' })
    await expect(create({ ...config, connection: { ...config.connection, host: 'new-db.example.invalid' } }))
      .rejects.toMatchObject({ status: 409, code: 'DATA_SOURCE_SHARED' })
    expect(JSON.stringify(harness.rows.get(config.id))).toBe(before)
    expect(restarted.getScope(config.id)).toBeFalsy()
  })

  it('compares without decrypting: a stored secret sealed under other material blocks neither answer', async () => {
    const { harness, manager, config, adapter } = await managerFor()
    const row = harness.rows.get(config.id) as { config: { credentials: Record<string, string> } }
    row.config.credentials.password = 'enc:unreadable'
    await manager.updateDataSource(config.id, { ...config, credentials: { username: 'old-user', password: 'new' } }, { ownerId: 'owner-a' })
    share(harness)
    for (const log of [harness.writes, harness.ops, harness.transactions]) log.length = 0
    void adapter
    await expectSharedRefusal(manager, manager.getDataSource(config.id), harness, {
      ...config,
      connection: { ...config.connection, host: 'new-db.example.invalid' },
    })
  })

  it('re-entering the credentials of a source that failed to load cannot change its login while shared', async () => {
    const { harness, config } = await managerFor()
    const row = harness.rows.get(config.id) as { config: { credentials: Record<string, string> } }
    row.config.credentials.password = 'enc:unreadable'
    share(harness)
    const restarted = new DataSourceManager({ db: harness.db as never })
    await restarted.loadFromDatabase()
    const reseal = (credentials: Record<string, string>) => restarted.resealLoadFailedDataSource(config.id, credentials, 'owner-a')
    await expect(reseal({ username: 'new-user', password: 'new' })).rejects.toMatchObject({ status: 409, code: 'DATA_SOURCE_SHARED' })
    await expect(reseal({ username: 'old-user', password: 'new' })).resolves.toBeTruthy()
  })

  it('keeps updating when the share table does not exist', async () => {
    const { harness, manager, config } = await managerFor()
    harness.control.shareQueryError = 'missing'
    await manager.updateDataSource(config.id, {
      ...config,
      connection: { ...config.connection, host: 'new-db.example.invalid' },
    }, { ownerId: 'owner-a' })
    expect(manager.getDataSource(config.id).getConfig().connection.host).toBe('new-db.example.invalid')
    expect(harness.transactions).toEqual([{ committed: true }])
  })
})

const routeHarness = makeHarness()
const OWNER = {
  id: 'owner-a',
  tenantId: 'tenant-a',
  roles: ['member'],
  permissions: ['data_sources:read', 'data_sources:write'],
}
const OTHER = { ...OWNER, id: 'other-user' }
let currentUser: Record<string, unknown> = OWNER
const app = express()
app.use(express.json())
app.use((req, _res, next) => {
  req.user = currentUser as never
  req.authenticatedTenantId = 'tenant-a'
  next()
})
app.use(dataSourcesRouter())
const pinned = usePinnedServer()

function as(user: Record<string, unknown>) {
  currentUser = user
  pinned.setApp(app)
  return request(pinned.url())
}

beforeAll(async () => {
  await initializeDataSourceManager(routeHarness.db as never)
})

describe('PUT /api/data-sources/:id shared-target responses', () => {
  it('returns the fixed 409 and leaves the stored row and adapter unchanged', async () => {
    const config = configFor('postgres', 'route-shared')
    expect((await as(OWNER).post('/api/data-sources').send(config)).status).toBe(201)
    share(routeHarness, config.id)
    const before = JSON.stringify(routeHarness.rows.get(config.id))

    const response = await as(OWNER).put(`/api/data-sources/${config.id}`).send({
      connection: { host: 'new-db.example.invalid' },
    })

    expect(response.status).toBe(409)
    expect(response.body).toEqual({
      ok: false,
      error: {
        code: 'DATA_SOURCE_SHARED',
        message: '该数据源已共享，请先取消共享再修改连接目标 / This data source is shared; revoke sharing before changing its connection target',
      },
    })
    expect(JSON.stringify(response.body)).not.toContain('tenant-a')
    expect(JSON.stringify(routeHarness.rows.get(config.id))).toBe(before)
  })

  it('merges before comparing, so resending the same address succeeds', async () => {
    const config = configFor('postgres', 'route-same')
    expect((await as(OWNER).post('/api/data-sources').send(config)).status).toBe(201)
    share(routeHarness, config.id)

    const response = await as(OWNER).put(`/api/data-sources/${config.id}`).send({
      connection: { host: config.connection.host, port: config.connection.port },
    })
    expect(response.status).toBe(200)
    expect(response.body.data.connection.host).toBe(config.connection.host)
  })

  it('keeps the non-owner not-found response ahead of any share lookup', async () => {
    const config = configFor('postgres', 'route-hidden')
    expect((await as(OWNER).post('/api/data-sources').send(config)).status).toBe(201)
    share(routeHarness, config.id)
    const before = JSON.stringify(routeHarness.rows.get(config.id))
    const opsBefore = routeHarness.ops.length

    const response = await as(OTHER).put(`/api/data-sources/${config.id}`).send({
      connection: { host: 'new-db.example.invalid' },
    })

    expect(response.status).toBe(404)
    expect(response.body.error.code).toBe('NOT_FOUND')
    expect(JSON.stringify(response.body)).not.toContain(DATA_SOURCE_SHARED_CODE)
    expect(routeHarness.ops.slice(opsBefore)).toEqual([])
    expect(JSON.stringify(routeHarness.rows.get(config.id))).toBe(before)
  })
})
