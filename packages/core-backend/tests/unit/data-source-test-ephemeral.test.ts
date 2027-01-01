import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// auditLog hits the DB; no-op it for these in-memory tests.
vi.mock('../../src/audit/audit', () => ({ auditLog: vi.fn(async () => {}) }))
const mode = vi.hoisted(() => ({ strict: false }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

import { BaseDataAdapter } from '../../src/data-adapters/BaseAdapter'
import type {
  DataSourceConfig,
  QueryResult,
  SchemaInfo,
  TableInfo,
  ColumnInfo,
  Transaction,
  DbValue,
} from '../../src/data-adapters/BaseAdapter'
import { dataSourcesRouter, getDataSourceManager } from '../../src/routes/data-sources'
import { auditLog } from '../../src/audit/audit'
import { usePinnedServer } from '../utils/pinned-server'

const SECRET = 'EphemeralSecretPw!2026'

// Module-level cleanup ledgers so we can prove the ephemeral helper's `finally` ran
// (disconnect + removeAllListeners) even though it never hands us the adapter instance.
const disconnectCalls: string[] = []
const removeAllListenerCalls: string[] = []

// All-no-op concrete base so each fake only overrides the lifecycle bits it cares about.
abstract class FakeBase extends BaseDataAdapter {
  async query<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async select<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async insert<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async update<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async delete<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async getSchema(): Promise<SchemaInfo> { return { tables: [] } }
  async getTableInfo(): Promise<TableInfo> { return { name: '', columns: [] } }
  async getColumns(): Promise<ColumnInfo[]> { return [] }
  async tableExists(): Promise<boolean> { return false }
  async beginTransaction(): Promise<Transaction> { return {} as Transaction }
  async commit(): Promise<void> {}
  async rollback(): Promise<void> {}
  async inTransaction<R = unknown>(_t: Transaction, cb: () => Promise<R>): Promise<R> { return cb() }
  async *stream<T = Record<string, DbValue>>(): AsyncIterableIterator<T> { /* no rows */ }
  removeAllListeners(event?: string | symbol): this {
    removeAllListenerCalls.push(this.config.id)
    return super.removeAllListeners(event)
  }
}

// Connects fine; testConnection passes.
class OkAdapter extends FakeBase {
  async connect(): Promise<void> { this.connected = true; await this.onConnect() }
  async disconnect(): Promise<void> { disconnectCalls.push(this.config.id); this.connected = false; await this.onDisconnect() }
  isConnected(): boolean { return this.connected }
  async testConnection(): Promise<boolean> { return true }
}

// connect() fails with an error embedding the configured host + username + password — proves the
// adapter redacts the secret AND the helper's scrubInput strips the submitted host/username (no echo).
class FailAdapter extends FakeBase {
  async connect(): Promise<void> {
    const c = this.config
    const err = new Error(
      `connect to ${String(c.connection?.host)} failed: password authentication failed for user ` +
        `"${c.credentials?.username}" (password=${c.credentials?.password})`,
    )
    await this.onError(err) // records redactSecrets(err.message) into lastConnectionError, emits 'error'
    throw err
  }
  async disconnect(): Promise<void> { disconnectCalls.push(this.config.id); this.connected = false }
  isConnected(): boolean { return this.connected }
  async testConnection(): Promise<boolean> { return false }
}

// Records the config it was constructed with, so we can assert the helper injected bounded timeouts.
let capturedConfig: DataSourceConfig | null = null
class CapturingAdapter extends FakeBase {
  constructor(c: DataSourceConfig) { super(c); capturedConfig = c }
  async connect(): Promise<void> { this.connected = true; await this.onConnect() }
  async disconnect(): Promise<void> { this.connected = false; await this.onDisconnect() }
  isConnected(): boolean { return this.connected }
  async testConnection(): Promise<boolean> { return true }
}

// HTTP-style failure that echoes the submitted endpoint rather than just a host.
class UrlFailAdapter extends FakeBase {
  async connect(): Promise<void> {
    const endpoint = String(this.config.connection?.baseURL ?? this.config.connection?.url)
    const err = new Error(`request to ${endpoint} failed: getaddrinfo ENOTFOUND ${new URL(endpoint).hostname}`)
    await this.onError(err)
    throw err
  }
  async disconnect(): Promise<void> { disconnectCalls.push(this.config.id); this.connected = false }
  isConnected(): boolean { return this.connected }
  async testConnection(): Promise<boolean> { return false }
}

function appAs(userId: string, authenticatedTenantId?: string) {
  const a = express()
  a.use(express.json())
  a.use((req, _res, next) => { req.user = { id: userId, role: 'admin' } as never; Object.assign(req, { authenticatedTenantId }); next() })
  a.use(dataSourcesRouter())
  return a
}

function cfg(id: string, type: string, extra?: Partial<DataSourceConfig>): DataSourceConfig {
  return {
    id, name: id, type,
    connection: { host: 'unreachable.example' },
    credentials: { username: 'svc_user', password: SECRET },
    options: { autoConnect: false },
    ...extra,
  } as DataSourceConfig
}

const pinned = usePinnedServer()

beforeEach(() => { disconnectCalls.length = 0; removeAllListenerCalls.length = 0 })
afterEach(() => { vi.restoreAllMocks() })

describe('DataSourceManager.testEphemeralConnection (helper)', () => {
  it('returns success + latency, registers nothing, and disposes the transient adapter', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('okeph', OkAdapter as never)
    const id = `eph_ok_${Date.now()}`

    const result = await manager.testEphemeralConnection(cfg(id, 'okeph'))

    expect(result.success).toBe(true)
    expect(typeof result.latency).toBe('number')
    // EPHEMERAL: no in-memory registration (the sole persist path, addDataSource, also registers here).
    expect(manager.getScope(id)).toBeUndefined()
    expect(() => manager.assertAccess(id, 'tester')).toThrow(/not found/)
    expect(manager.listDataSources({ ownerId: 'tester' }).some(s => s.id === id)).toBe(false)
    // CLEANUP: finally ran disconnect + removeAllListeners.
    expect(disconnectCalls).toContain(id)
    expect(removeAllListenerCalls).toContain(id)
  })

  it('returns success:false with a REDACTED cause on connect failure, leaking no secret', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('faileph', FailAdapter as never)
    const id = `eph_fail_${Date.now()}`

    const result = await manager.testEphemeralConnection(cfg(id, 'faileph'))

    expect(result.success).toBe(false)
    expect(result.error).toContain('***')
    // no-echo: neither the password, the submitted host, nor the username survive in the cause
    for (const leak of [SECRET, 'unreachable.example', 'svc_user']) {
      expect(JSON.stringify(result)).not.toContain(leak)
    }
    expect(manager.getScope(id)).toBeUndefined() // still nothing registered on failure
    expect(removeAllListenerCalls).toContain(id) // disposed even on failure
  })

  it('scrubs submitted HTTP endpoint values from failure summaries', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('urlfaileph', UrlFailAdapter as never)
    const submittedUrl = 'https://submitted-endpoint.example/internal/probe'

    const result = await manager.testEphemeralConnection(cfg('eph_url_fail', 'urlfaileph', {
      connection: { baseURL: `${submittedUrl}/` },
    }))

    expect(result.success).toBe(false)
    expect(result.error).toContain('***')
    const wire = JSON.stringify(result)
    for (const leak of [submittedUrl, 'submitted-endpoint.example']) {
      expect(wire).not.toContain(leak)
    }
    expect(removeAllListenerCalls).toContain('eph_url_fail')
  })

  it('throws Unsupported data source type for an unknown adapter type', async () => {
    const manager = getDataSourceManager()
    await expect(manager.testEphemeralConnection(cfg('eph_x', 'no-such-type')))
      .rejects.toThrow(/Unsupported data source type/)
  })
})

describe('POST /api/data-sources/test (route)', () => {
  it('opens no connection for a request without an organization in strict mode, by itself', async () => {
    const tried = vi.spyOn(getDataSourceManager(), 'testEphemeralConnection').mockResolvedValue({ success: true, latency: 1 })
    const ask = async (org?: string) => {
      pinned.setApp(appAs('tester', org))
      return request(pinned.url()).post('/api/data-sources/test')
        .send({ id: 'x', name: 'x', type: 'postgres', connection: { host: 'unreachable.example' } })
    }
    mode.strict = true
    try {
      for (const org of [undefined, '']) {
        const { status, body } = await ask(org)
        expect([status, body.error.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
      }
      expect(tried).not.toHaveBeenCalled()
      expect((await ask('org-a')).status).toBe(200)
      expect(tried).toHaveBeenCalledOnce()
    } finally { mode.strict = false }
    expect((await ask()).status).toBe(200)
  })

  it('400s on an unsupported type (create allowlist)', async () => {
    pinned.setApp(appAs('tester'))
    const res = await request(pinned.url()).post('/api/data-sources/test').send({
      id: 'x', name: 'x', type: 'mongodb', connection: { host: 'h' },
    })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('VALIDATION_ERROR')
  })

  it('400s on a malformed payload (missing required fields)', async () => {
    pinned.setApp(appAs('tester'))
    const res = await request(pinned.url()).post('/api/data-sources/test').send({ type: 'postgres' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('VALIDATION_ERROR')
  })

  it('returns a RESULT-ONLY success body — never echoes config / connection / credentials', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('postgres', OkAdapter as never) // override real PG with a fake for this unit
    pinned.setApp(appAs('tester'))
    const res = await request(pinned.url()).post('/api/data-sources/test').send({
      id: 'eph_echo', name: 'Echo Probe', type: 'postgres',
      connection: { host: 'secret-host.internal' },
      credentials: { username: 'admin_user', password: SECRET },
    })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.data.success).toBe(true)
    expect(res.body.data.latency).toMatch(/ms$/)
    // NO ECHO: none of the submitted config/connection/credentials may appear in the response.
    expect(Object.keys(res.body.data).sort()).toEqual(['latency', 'success'])
    const wire = JSON.stringify(res.body)
    for (const leak of [SECRET, 'secret-host.internal', 'admin_user', 'connection', 'credentials', 'Echo Probe']) {
      expect(wire).not.toContain(leak)
    }
  })

  it('failure body is result-only and echoes back NO submitted host / username / password', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('postgres', FailAdapter as never)
    pinned.setApp(appAs('tester'))
    const res = await request(pinned.url()).post('/api/data-sources/test').send({
      id: 'eph_echo_fail', name: 'x', type: 'postgres',
      connection: { host: 'secret-host.internal' },
      credentials: { username: 'admin_user', password: SECRET },
    })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.data.success).toBe(false)
    expect(res.body.data.error.message).toBeTruthy()      // category survives (e.g. "authentication failed")
    expect(res.body.data.error.message).toContain('***')  // submitted identifiers scrubbed
    const wire = JSON.stringify(res.body)
    for (const leak of [SECRET, 'secret-host.internal', 'admin_user', 'connection', 'credentials']) {
      expect(wire).not.toContain(leak)
    }
  })

  it('failure body echoes back NO submitted HTTP endpoint URL', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('http', UrlFailAdapter as never)
    const submittedUrl = 'https://submitted-endpoint.example/internal/probe'
    pinned.setApp(appAs('tester'))
    const res = await request(pinned.url()).post('/api/data-sources/test').send({
      id: 'eph_http_fail',
      name: 'x',
      type: 'http',
      connection: { baseURL: `${submittedUrl}/` },
      credentials: { apiKey: SECRET },
    })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.data.success).toBe(false)
    expect(res.body.data.error.message).toBeTruthy()
    expect(res.body.data.error.message).toContain('***')
    const wire = JSON.stringify(res.body)
    for (const leak of [SECRET, submittedUrl, 'submitted-endpoint.example', 'connection', 'credentials']) {
      expect(wire).not.toContain(leak)
    }
  })

  it('persists nothing: a /test call adds no source to the list and the id stays 404', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('postgres', OkAdapter as never)
    // control source so the list is non-empty — proves the absence below is real, not vacuous.
    await manager.addDataSource(cfg('ctrl_keep', 'postgres'), { ownerId: 'tester', persist: false })

    pinned.setApp(appAs('tester'))
    await request(pinned.url()).post('/api/data-sources/test').send({
      id: 'eph_nopersist', name: 'x', type: 'postgres', connection: { host: 'h' },
    }).expect(200)

    const ids = manager.listDataSources({ ownerId: 'tester' }).map(s => s.id)
    expect(ids).toContain('ctrl_keep')
    expect(ids).not.toContain('eph_nopersist')
    pinned.setApp(appAs('tester'))
    const got = await request(pinned.url()).get('/api/data-sources/eph_nopersist')
    expect(got.status).toBe(404)
  })

  it('injects a bounded connect-timeout per driver knob (defaults only when caller omits)', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('postgres', CapturingAdapter as never)
    capturedConfig = null
    pinned.setApp(appAs('tester'))
    await request(pinned.url()).post('/api/data-sources/test').send({
      id: 'eph_timeout', name: 'x', type: 'postgres', connection: { host: 'h' },
    }).expect(200)
    // pg reads poolConfig.acquireTimeout; mysql2 options.connectTimeout; mssql connection.connectionTimeoutMs.
    expect(capturedConfig?.poolConfig?.acquireTimeout).toBe(10000)
    expect((capturedConfig?.options as Record<string, unknown>)?.connectTimeout).toBe(10000)
    expect((capturedConfig?.connection as Record<string, unknown>)?.connectionTimeoutMs).toBe(10000)
  })

  it('does not override caller-supplied connect-timeouts (all three driver knobs)', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('postgres', CapturingAdapter as never)
    capturedConfig = null
    // Call the helper directly: the route's create-schema would strip options.connectTimeout, so a
    // route request can't exercise that knob's caller-supplied case — the helper preserves all three.
    await manager.testEphemeralConnection({
      id: 'eph_t3', name: 'x', type: 'postgres',
      connection: { host: 'h', connectionTimeoutMs: 1111 },
      options: { connectTimeout: 2222 },
      poolConfig: { acquireTimeout: 3333 },
    } as never)
    expect(capturedConfig?.poolConfig?.acquireTimeout).toBe(3333)
    expect((capturedConfig?.options as Record<string, unknown>)?.connectTimeout).toBe(2222)
    expect((capturedConfig?.connection as Record<string, unknown>)?.connectionTimeoutMs).toBe(1111)
  })

  it('audits the test attempt (action=test) without leaking connection / credentials', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('postgres', OkAdapter as never)
    ;(auditLog as unknown as { mockClear?: () => void }).mockClear?.()
    pinned.setApp(appAs('tester'))
    await request(pinned.url()).post('/api/data-sources/test').send({
      id: 'eph_audit', name: 'Audit Probe', type: 'postgres',
      connection: { host: 'secret-host.internal' }, credentials: { username: 'admin_user', password: SECRET },
    }).expect(200)
    expect(auditLog).toHaveBeenCalled()
    const arg = (auditLog as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[0]
    expect(arg).toMatchObject({ action: 'test', resourceType: 'data_source', resourceId: 'eph_audit' })
    // meta is constrained to exactly name/success/type — a future connection-derived field can't slip in.
    expect(Object.keys((arg as { meta: Record<string, unknown> }).meta).sort()).toEqual(['name', 'success', 'type'])
    const wire = JSON.stringify(arg)
    for (const leak of [SECRET, 'secret-host.internal', 'admin_user']) {
      expect(wire).not.toContain(leak)
    }
  })

  it('audits a FAILED probe too (meta.success === false), still leaking nothing', async () => {
    const manager = getDataSourceManager()
    manager.registerAdapterType('postgres', FailAdapter as never)
    ;(auditLog as unknown as { mockClear?: () => void }).mockClear?.()
    pinned.setApp(appAs('tester'))
    await request(pinned.url()).post('/api/data-sources/test').send({
      id: 'eph_audit_fail', name: 'x', type: 'postgres',
      connection: { host: 'secret-host.internal' }, credentials: { username: 'admin_user', password: SECRET },
    }).expect(200)
    expect(auditLog).toHaveBeenCalled()
    const arg = (auditLog as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[0]
    expect(arg).toMatchObject({ action: 'test', resourceId: 'eph_audit_fail', meta: { success: false } })
    expect(JSON.stringify(arg)).not.toContain(SECRET)
  })
})
