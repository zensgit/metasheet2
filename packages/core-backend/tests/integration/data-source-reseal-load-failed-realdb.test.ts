/**
 * Re-seal of a load-failed data source against REAL PostgreSQL (#6079; #6067 §5 R6).
 *
 * The unit file (tests/unit/data-source-reseal-load-failed.test.ts) pins the contract against a
 * stateful fake. A fake cannot prove the lock and transaction claims, so this file does, against a
 * real server:
 *   - the re-seal runs `SELECT … WHERE id AND is_active AND deleted_at IS NULL FOR UPDATE` and a
 *     guarded `UPDATE … SET config, updated_at WHERE id AND is_active AND deleted_at IS NULL`, inside
 *     ONE transaction, and changes no other column;
 *   - it really WAITS on a row lock held by another session, and a change that session commits
 *     meanwhile (soft delete, owner change, a first re-seal) is what it then sees;
 *   - a second re-seal of the same id: refused in-process while one is running; serialized across
 *     processes by the row lock (the second re-reads the first's committed row);
 *   - every refusal (non-owner, nonexistent, CREDENTIALS_REQUIRED, stale, gone, not re-sealable)
 *     leaves the row byte-identical (same xmin, same row_to_json), and the non-owner / nonexistent
 *     refusals issue NO statement at all;
 *   - (#6164 step 1, last case) the encrypted-store probe's own SELECTs run in a READ ONLY session on
 *     real columns of EVERY catalog store: per field, a value sealed under the current material opens
 *     and one sealed under the previous material is counted undecryptable (the approved-target singleton
 *     uses two independent schemas); a dropped column / table is classified by the precheck; no row changes.
 *
 * Isolation: every table lives in a throwaway schema (search_path), created from the real
 * migrations and dropped afterwards. Real-DB gate: runs only where DATABASE_URL is configured (the
 * plugin-tests.yml real-DB step, which also sets METASHEET_REAL_DB_TEST_STEP=1 so the sentinel
 * below fails instead of skip-greening when DATABASE_URL is missing there).
 *
 * Values-free: every secret below is a synthetic marker; hosts are reserved `.test` names.
 */
import express from 'express'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, test, vi } from 'vitest'

// The route case below is about the DATA-SOURCE decision, not RBAC: the rbac guard passes on the
// request user's own permission list (namespace admission mocked open), and audit is a no-op, so the
// only database this file's route traffic can reach is the Kysely instance whose statements it logs.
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

import { BaseDataAdapter } from '../../src/data-adapters/BaseAdapter'
import type { ColumnInfo, DbValue, QueryResult, SchemaInfo, TableInfo, Transaction } from '../../src/data-adapters/BaseAdapter'
import {
  DATA_SOURCE_CREDENTIALS_REQUIRED_CODE,
  DATA_SOURCE_LOAD_FAILED_NOT_RESEALABLE_CODE,
  DATA_SOURCE_LOAD_FAILED_STALE_CODE,
  DATA_SOURCE_RESEAL_IN_PROGRESS_CODE,
  DataSourceManager,
} from '../../src/data-adapters/DataSourceManager'
import { up as createDataSourcesTable } from '../../src/db/migrations/20251206000001_create_data_sources_table'
import { up as addConnectionBinding } from '../../src/db/migrations/zzzz20260902120000_add_integration_connection_binding'
import { up as addLiveIdBindingLock } from '../../src/db/migrations/zzzz20260920120000_data_source_live_id_binding_lock'
import { up as createDingTalkGroupDestinations } from '../../src/db/migrations/zzzz20260419183000_create_dingtalk_group_destinations'
import { dataSourcesRouter, getDataSourceManager, initializeDataSourceManager } from '../../src/routes/data-sources'
import { decryptStoredSecretValue, encryptStoredSecretValue } from '../../src/security/encrypted-secrets'
import { probeEncryptedStores } from '../../src/security/encrypted-store-probe'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

test('sentinel: data-source re-seal real-DB lane must not skip-green', () => {
  if (process.env.METASHEET_REAL_DB_TEST_STEP === '1' && !process.env.DATABASE_URL) {
    throw new Error('data-source re-seal real-DB step is missing DATABASE_URL')
  }
  expect(true).toBe(true)
})

// ── no-dial adapter ──
abstract class FakeBase extends BaseDataAdapter {
  async query<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async select<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async insert<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async update<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async delete<T = Record<string, DbValue>>(): Promise<QueryResult<T>> { return { data: [] } }
  async getSchema(): Promise<SchemaInfo> { return { tables: [] } }
  async getTableInfo(): Promise<TableInfo> { return { name: 't', columns: [] } }
  async getColumns(): Promise<ColumnInfo[]> { return [] }
  async tableExists(): Promise<boolean> { return false }
  async beginTransaction(): Promise<Transaction> { return {} as Transaction }
  async commit(): Promise<void> {}
  async rollback(): Promise<void> {}
  async inTransaction<R = unknown>(_t: Transaction, cb: () => Promise<R>): Promise<R> { return cb() }
  async *stream<T = Record<string, DbValue>>(): AsyncIterableIterator<T> { /* no rows */ }
}
class OkAdapter extends FakeBase {
  async connect(): Promise<void> { this.connected = true }
  async disconnect(): Promise<void> { this.connected = false }
  isConnected(): boolean { return this.connected }
  async testConnection(): Promise<boolean> { return true }
}

// ── encryption material: rows are sealed under PREVIOUS; the file runs under CURRENT ──
const PREVIOUS = { key: 'reseal-realdb-previous-key-0123456789abcdef', salt: 'reseal-realdb-previous-salt-0123456789' }
const CURRENT = { key: 'reseal-realdb-current-key-fedcba9876543210', salt: 'reseal-realdb-current-salt-9876543210' }
const savedMaterial = { key: process.env.ENCRYPTION_KEY, salt: process.env.ENCRYPTION_SALT }
function useMaterial(m: { key: string; salt: string }): void {
  process.env.ENCRYPTION_KEY = m.key
  process.env.ENCRYPTION_SALT = m.salt
}

const SECRET = {
  oldPassword: 'MARKER-old-password-3c91e7a2',
  oldApiKey: 'MARKER-old-apikey-5d20b8f4',
  newPassword: 'MARKER-new-password-8a4f16c0',
  secondPassword: 'MARKER-second-password-1e7d93b5',
  newApiKey: 'MARKER-new-apikey-6b3c0f92',
  username: 'MARKER-username-0f4e2a71',
}
const OWNER_ID = 'u_reseal_realdb_owner'
const OTHER_ID = 'u_reseal_realdb_other'
const ADMIN_ID = 'u_reseal_realdb_admin'
const OWNER = { userId: OWNER_ID, platformAdmin: false }
const OTHER = { userId: OTHER_ID, platformAdmin: false }
const CONNECTION = { host: 'db.reseal-realdb.test', port: 5432, database: 'plm', encrypt: true }
const SCHEMA = `reseal_realdb_${process.pid}_${Date.now()}`
// Each encrypted-store probe variant has its own schema (#6164 step 1); afterAll drops both too,
// so a timed-out case cannot leave its schema behind.
const PROBE_SCHEMAS = { current: `${SCHEMA}_probe_current`, previous: `${SCHEMA}_probe_previous` }
// application_name of each simulated server process's pool (lets a case see WHICH one waits).
const PROCESS_A = `reseal-realdb-a-${process.pid}`
const PROCESS_B = `reseal-realdb-b-${process.pid}`

const GUARDED_SELECT_FOR_UPDATE =
  /^select \* from "data_sources" where "id" = \$1 and "is_active" = \$2 and "deleted_at" is null for update$/i
const GUARDED_UPDATE =
  /^update "data_sources" set "config" = \$1, "updated_at" = \$2 where "id" = \$3 and "is_active" = \$4 and "deleted_at" is null$/i

describeIfDatabase.sequential('data-source re-seal of a load-failed row — real PostgreSQL', () => {
  let admin: Pool
  let pool: Pool
  let db: Kysely<unknown>
  const sqlLog: string[] = []
  let oldPasswordSealed = ''
  let oldApiKeySealed = ''

  async function insertRow(id: string, over: { config?: unknown; ownerId?: string; type?: string } = {}): Promise<void> {
    const config = over.config ?? {
      connection: CONNECTION,
      credentials: { username: SECRET.username, password: oldPasswordSealed },
      options: { autoConnect: false, readOnly: true },
      poolConfig: { max: 3 },
      legacyExtra: { kept: true },
    }
    await pool.query(
      `INSERT INTO data_sources (id, name, type, config, owner_id, workspace_id, tenant_id, scope_kind, is_active, auto_connect, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, 'ws-realdb', 'tenant-realdb', 'private', true, false, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      [id, `name-${id}`, over.type ?? 'postgres', JSON.stringify(config), over.ownerId ?? OWNER_ID],
    )
  }

  /** xmin + the whole row as JSON: identical means NOT written (not even a no-op UPDATE). */
  async function rowFingerprint(id: string): Promise<string> {
    const r = await pool.query(`SELECT xmin::text AS x, row_to_json(d)::text AS t FROM data_sources d WHERE id = $1`, [id])
    return `${r.rows[0]?.x}|${r.rows[0]?.t}`
  }

  async function freshManager(): Promise<DataSourceManager> {
    const manager = new DataSourceManager()
    manager.registerAdapterType('postgres', OkAdapter as never)
    await manager.initialize(db)
    return manager
  }

  /**
   * Another session takes the row lock and keeps its transaction open. `dispose()` (always call it
   * in `finally`) rolls back whatever is still open and releases the connection, so a failing
   * assertion can never leave an open transaction — or its row lock — in the pool for a later case.
   */
  async function holdRowLock(id: string): Promise<{ client: PoolClient; pid: number; dispose: () => Promise<void> }> {
    const client = await pool.connect()
    await client.query('BEGIN')
    await client.query('SELECT id FROM data_sources WHERE id = $1 FOR UPDATE', [id])
    const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number
    const dispose = async (): Promise<void> => {
      await client.query('ROLLBACK').catch(() => {}) // a no-op warning after COMMIT
      client.release()
    }
    return { client, pid, dispose }
  }

  /** True once a backend with this application_name is waiting on a heavyweight lock (~10 s max). */
  async function lockWaiting(applicationName: string): Promise<boolean> {
    for (let i = 0; i < 100; i += 1) {
      const r = await admin.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = $1 AND wait_event_type = 'Lock'`,
        [applicationName],
      )
      if (r.rows[0].n > 0) return true
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return false
  }

  /** Backends of this database currently blocked by `holderPid` (waits up to ~10 s for `count`). */
  async function blockedBy(holderPid: number, count = 1): Promise<number[]> {
    let pids: number[] = []
    for (let i = 0; i < 100; i += 1) {
      const r = await admin.query(
        `SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))`,
        [holderPid],
      )
      pids = r.rows.map((row) => row.pid as number)
      if (pids.length >= count) return pids
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return pids
  }

  function settle<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: Error & { code?: string; status?: number; details?: unknown } }> {
    return promise.then(
      (value) => ({ ok: true as const, value }),
      (error: Error & { code?: string; status?: number; details?: unknown }) => ({ ok: false as const, error }),
    )
  }

  beforeAll(async () => {
    useMaterial(PREVIOUS)
    oldPasswordSealed = encryptStoredSecretValue(SECRET.oldPassword)
    oldApiKeySealed = encryptStoredSecretValue(SECRET.oldApiKey)
    useMaterial(CURRENT)

    admin = new Pool({ connectionString: process.env.DATABASE_URL })
    await admin.query(`CREATE SCHEMA ${SCHEMA}`)
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      options: `-c search_path=${SCHEMA}`,
      application_name: PROCESS_A,
      max: 8,
    })
    db = new Kysely<unknown>({
      dialect: new PostgresDialect({ pool }),
      log: (event) => {
        if (event.level === 'query') sqlLog.push(event.query.sql)
      },
    })
    await createDataSourcesTable(db)
    await addConnectionBinding(db)
    await addLiveIdBindingLock(db)
  })

  afterAll(async () => {
    await db?.destroy()
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    for (const probeSchema of Object.values(PROBE_SCHEMAS)) {
      await admin?.query(`DROP SCHEMA IF EXISTS ${probeSchema} CASCADE`).catch(() => {}) // best-effort
    }
    await admin?.end()
    if (savedMaterial.key === undefined) delete process.env.ENCRYPTION_KEY
    else process.env.ENCRYPTION_KEY = savedMaterial.key
    if (savedMaterial.salt === undefined) delete process.env.ENCRYPTION_SALT
    else process.env.ENCRYPTION_SALT = savedMaterial.salt
  })

  it('owner re-seal: FOR UPDATE + guarded UPDATE of config/updated_at in ONE transaction; every other column unchanged; the source goes live', async () => {
    await insertRow('rdb-ok')
    const manager = await freshManager()
    expect(manager.listLoadFailedDataSources({ actor: OWNER }).map((f) => [f.id, f.loadState]))
      .toEqual([['rdb-ok', 'credentials_unreadable']])
    const before = (await pool.query(`SELECT * FROM data_sources WHERE id = 'rdb-ok'`)).rows[0]

    sqlLog.length = 0
    const result = await manager.resealLoadFailedDataSource('rdb-ok', { password: SECRET.newPassword }, OWNER)
    expect(result.restartRequired).toBe(false)
    expect(sqlLog.map((s) => s.trim().replace(/\s+/g, ' '))).toEqual([
      expect.stringMatching(/^start transaction isolation level read committed$/i),
      expect.stringMatching(GUARDED_SELECT_FOR_UPDATE),
      expect.stringMatching(GUARDED_UPDATE),
      expect.stringMatching(/^commit$/i),
    ])

    const after = (await pool.query(`SELECT * FROM data_sources WHERE id = 'rdb-ok'`)).rows[0]
    for (const column of Object.keys(before)) {
      if (column === 'config' || column === 'updated_at') continue
      expect(after[column], `column ${column} must be untouched`).toEqual(before[column])
    }
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime())
    const { credentials: _beforeCredentials, ...beforeRest } = before.config
    const { credentials, ...afterRest } = after.config
    expect(afterRest).toEqual(beforeRest)
    expect(credentials.password).toMatch(/^enc:/)
    expect(decryptStoredSecretValue(credentials.password)).toBe(SECRET.newPassword)
    expect(credentials.username).toBe(SECRET.username)

    expect(manager.getDataSource('rdb-ok').getConfig().connection).toEqual(CONNECTION)
    expect(manager.getScope('rdb-ok')).toEqual({
      ownerId: OWNER_ID, workspaceId: 'ws-realdb', tenantId: 'tenant-realdb', scopeKind: 'private',
    })
    expect(manager.listLoadFailedDataSources({ actor: OWNER })).toEqual([])

    // A second re-seal of the same id AFTER success is no re-seal: the id is loaded, so the route
    // takes the ordinary rotation path; the manager's re-seal entry point refuses without SQL.
    expect(manager.resolveCredentialRouteTarget('rdb-ok', OWNER)).toBe('loaded')
    sqlLog.length = 0
    const again = await settle(manager.resealLoadFailedDataSource('rdb-ok', { password: SECRET.secondPassword }, OWNER))
    expect(again.ok).toBe(false)
    expect(!again.ok && again.error.message).toBe("Data source with id 'rdb-ok' not found")
    expect(sqlLog).toEqual([])

    // A restart loads it normally with the re-sealed credential.
    const restarted = await freshManager()
    expect(restarted.getDataSource('rdb-ok').getConfig().credentials?.password).toBe(SECRET.newPassword)
  })

  it('CREDENTIALS_REQUIRED names the missing key only, rolls back, and the row is byte-identical', async () => {
    await insertRow('rdb-req', {
      config: {
        connection: CONNECTION,
        credentials: { username: SECRET.username, password: oldPasswordSealed, apiKey: oldApiKeySealed },
        options: { autoConnect: false },
      },
    })
    const manager = await freshManager()
    const before = await rowFingerprint('rdb-req')
    sqlLog.length = 0
    const refused = await settle(manager.resealLoadFailedDataSource('rdb-req', { password: SECRET.newPassword }, OWNER))
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.error.status).toBe(400)
    expect(refused.error.code).toBe(DATA_SOURCE_CREDENTIALS_REQUIRED_CODE)
    expect(refused.error.details).toEqual({ missingCredentialKeys: ['apiKey'] })
    for (const value of Object.values(SECRET)) expect(JSON.stringify({ m: refused.error.message, d: refused.error.details })).not.toContain(value)
    expect(sqlLog.some((s) => /^update/i.test(s.trim()))).toBe(false)
    expect(sqlLog[sqlLog.length - 1]).toMatch(/^rollback$/i)
    expect(await rowFingerprint('rdb-req')).toBe(before)
    expect(manager.listLoadFailedDataSources({ actor: OWNER }).map((f) => f.id)).toContain('rdb-req')
  })

  it('STALE (owner changed before the re-seal) and NOT RESEALABLE (unsupported type): coded 409, row byte-identical', async () => {
    await insertRow('rdb-stale')
    await insertRow('rdb-type', { type: 'oracle' })
    const manager = await freshManager()
    await pool.query(`UPDATE data_sources SET tenant_id = 'tenant-moved' WHERE id = 'rdb-stale'`)
    const staleBefore = await rowFingerprint('rdb-stale')
    const typeBefore = await rowFingerprint('rdb-type')

    const stale = await settle(manager.resealLoadFailedDataSource('rdb-stale', { password: SECRET.newPassword }, OWNER))
    expect(!stale.ok && stale.error.code).toBe(DATA_SOURCE_LOAD_FAILED_STALE_CODE)
    expect(await rowFingerprint('rdb-stale')).toBe(staleBefore)

    sqlLog.length = 0
    const type = await settle(manager.resealLoadFailedDataSource('rdb-type', { password: SECRET.newPassword }, OWNER))
    expect(!type.ok && type.error.code).toBe(DATA_SOURCE_LOAD_FAILED_NOT_RESEALABLE_CODE)
    expect(!type.ok && type.error.details).toEqual({ loadState: 'unsupported_type' })
    expect(sqlLog).toEqual([]) // decided from memory, before any statement
    expect(await rowFingerprint('rdb-type')).toBe(typeBefore)
  })

  it('a concurrent SOFT DELETE committed while the re-seal waits on the row lock: the re-seal sees it → not-found, nothing written, failure dropped', async () => {
    await insertRow('rdb-gone')
    const manager = await freshManager()
    const holder = await holdRowLock('rdb-gone')
    const pending = settle(manager.resealLoadFailedDataSource('rdb-gone', { password: SECRET.newPassword }, OWNER))
    try {
      expect(await blockedBy(holder.pid)).toHaveLength(1) // really waiting on THIS session's row lock
      await holder.client.query(`UPDATE data_sources SET is_active = false, deleted_at = now() WHERE id = 'rdb-gone'`)
      await holder.client.query('COMMIT')
    } finally {
      await holder.dispose()
    }
    const outcome = await pending
    expect(!outcome.ok && outcome.error.message).toBe("Data source with id 'rdb-gone' not found")
    const row = (await pool.query(`SELECT config, is_active, deleted_at FROM data_sources WHERE id = 'rdb-gone'`)).rows[0]
    expect(row.is_active).toBe(false)
    expect(row.deleted_at).not.toBeNull()
    expect(row.config.credentials.password).toBe(oldPasswordSealed)
    expect(manager.listLoadFailedDataSources({ actor: OWNER }).map((f) => f.id)).not.toContain('rdb-gone')
  })

  it('a concurrent OWNER CHANGE committed while the re-seal waits on the row lock: 409 stale, nothing written', async () => {
    await insertRow('rdb-race')
    const manager = await freshManager()
    const holder = await holdRowLock('rdb-race')
    const pending = settle(manager.resealLoadFailedDataSource('rdb-race', { password: SECRET.newPassword }, OWNER))
    let afterOwnerChange = ''
    try {
      expect(await blockedBy(holder.pid)).toHaveLength(1)
      await holder.client.query(`UPDATE data_sources SET owner_id = $1 WHERE id = 'rdb-race'`, [OTHER_ID])
      await holder.client.query('COMMIT')
    } finally {
      await holder.dispose()
    }
    const outcome = await pending
    expect(!outcome.ok && outcome.error.code).toBe(DATA_SOURCE_LOAD_FAILED_STALE_CODE)
    afterOwnerChange = await rowFingerprint('rdb-race')
    const row = (await pool.query(`SELECT config, owner_id FROM data_sources WHERE id = 'rdb-race'`)).rows[0]
    expect(row.owner_id).toBe(OTHER_ID)
    expect(row.config.credentials.password).toBe(oldPasswordSealed)
    // The refusal wrote nothing after the other session's commit.
    expect(await rowFingerprint('rdb-race')).toBe(afterOwnerChange)
  })

  it('SECOND RE-SEAL, same process: refused 409 while the first waits on the lock (no statement); the first then completes', async () => {
    await insertRow('rdb-busy')
    const manager = await freshManager()
    const holder = await holdRowLock('rdb-busy')
    const first = settle(manager.resealLoadFailedDataSource('rdb-busy', { password: SECRET.newPassword }, OWNER))
    try {
      expect(await blockedBy(holder.pid)).toHaveLength(1)
      sqlLog.length = 0
      const second = await settle(
        manager.resealLoadFailedDataSource('rdb-busy', { password: SECRET.secondPassword }, { userId: ADMIN_ID, platformAdmin: true }),
      )
      expect(!second.ok && second.error.code).toBe(DATA_SOURCE_RESEAL_IN_PROGRESS_CODE)
      expect(sqlLog).toEqual([])
      await holder.client.query('COMMIT')
    } finally {
      await holder.dispose()
    }
    const outcome = await first
    expect(outcome.ok).toBe(true)
    const row = (await pool.query(`SELECT config FROM data_sources WHERE id = 'rdb-busy'`)).rows[0]
    expect(decryptStoredSecretValue(row.config.credentials.password)).toBe(SECRET.newPassword)
  })

  it('SECOND RE-SEAL, two processes: the row lock serializes them and the second re-reads the first\'s committed row', async () => {
    // Both stored secrets are unreadable. The FIRST re-seal supplies both; the SECOND supplies only the
    // password — it can succeed only if it reads the row AFTER the first committed (the apiKey is
    // then readable under the current key). Without the lock it would answer CREDENTIALS_REQUIRED.
    await insertRow('rdb-twoproc', {
      config: {
        connection: CONNECTION,
        credentials: { username: SECRET.username, password: oldPasswordSealed, apiKey: oldApiKeySealed },
        options: { autoConnect: false },
      },
    })
    // Process B is a separate server process: its own pool (so nothing in A's pool can delay it)
    // and its own application_name (so this case can see that IT waits on the row lock).
    const poolB = new Pool({
      connectionString: process.env.DATABASE_URL,
      options: `-c search_path=${SCHEMA}`,
      application_name: PROCESS_B,
      max: 2,
    })
    const dbB = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: poolB }) })
    try {
      const processA = await freshManager()
      const processB = new DataSourceManager()
      processB.registerAdapterType('postgres', OkAdapter as never)
      await processB.initialize(dbB)

      const holder = await holdRowLock('rdb-twoproc')
      let pendingA: Promise<{ ok: boolean }> | null = null
      let pendingB: Promise<{ ok: boolean }> | null = null
      let bWaitedOnLock = false
      try {
        pendingA = settle(processA.resealLoadFailedDataSource('rdb-twoproc', { password: SECRET.newPassword, apiKey: SECRET.newApiKey }, OWNER))
        expect(await blockedBy(holder.pid, 1)).toHaveLength(1)
        pendingB = settle(processB.resealLoadFailedDataSource('rdb-twoproc', { password: SECRET.secondPassword }, OWNER))
        // B's `SELECT … FOR UPDATE` queues behind A (on the tuple lock A holds while it waits).
        bWaitedOnLock = await lockWaiting(PROCESS_B)
        await holder.client.query('COMMIT')
      } finally {
        await holder.dispose()
      }
      const [a, b] = await Promise.all([pendingA!, pendingB!])
      expect(bWaitedOnLock).toBe(true)
      expect(a.ok).toBe(true)
      expect(b.ok).toBe(true)
    } finally {
      await dbB.destroy()
    }
    const row = (await pool.query(`SELECT config, owner_id, tenant_id, scope_kind, workspace_id FROM data_sources WHERE id = 'rdb-twoproc'`)).rows[0]
    expect(decryptStoredSecretValue(row.config.credentials.password)).toBe(SECRET.secondPassword) // B committed last
    expect(decryptStoredSecretValue(row.config.credentials.apiKey)).toBe(SECRET.newApiKey) // A's, re-read by B
    expect(row.config.credentials.username).toBe(SECRET.username)
    expect([row.owner_id, row.tenant_id, row.scope_kind, row.workspace_id]).toEqual([OWNER_ID, 'tenant-realdb', 'private', 'ws-realdb'])
  })

  it('route: a non-owner in ANY tenant shape on a load-failed id ≡ a nonexistent id — same 404 body, ZERO statements, row byte-identical', async () => {
    await insertRow('rdb-deny01')
    getDataSourceManager().registerAdapterType('postgres', OkAdapter as never)
    await initializeDataSourceManager(db)
    const before = await rowFingerprint('rdb-deny01')

    // Tenant shapes as jwt-middleware produces them: a claim sets req.authenticatedTenantId and
    // user.tenantId; a tenantless token sets no authenticatedTenantId, and its user.tenantId may come
    // from the caller-controlled x-tenant-id header. The row lives in 'tenant-realdb'.
    const callers: Array<{ label: string; claim: string | null; header?: string }> = [
      { label: 'same tenant', claim: 'tenant-realdb' },
      { label: 'another tenant', claim: 'tenant-realdb-foreign' },
      { label: 'no tenant claim', claim: null },
      { label: 'no tenant claim, x-tenant-id naming the row tenant', claim: null, header: 'tenant-realdb' },
    ]
    let caller = callers[0]
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      const userTenantId = caller.claim ?? caller.header
      req.user = {
        id: OTHER_ID, roles: ['member'], permissions: ['data_sources:write'],
        ...(userTenantId !== undefined ? { tenantId: userTenantId } : {}),
      } as never
      req.authenticatedTenantId = caller.claim ?? undefined
      next()
    })
    app.use(dataSourcesRouter())

    for (const current of callers) {
      caller = current
      sqlLog.length = 0
      const denied = await request(app).put('/api/data-sources/rdb-deny01/credentials').send({ credentials: { password: SECRET.newPassword } })
      const missing = await request(app).put('/api/data-sources/rdb-miss01/credentials').send({ credentials: { password: SECRET.newPassword } })
      expect(sqlLog, current.label).toEqual([])
      expect(denied.status, current.label).toBe(404)
      expect(missing.status, current.label).toBe(404)
      expect(denied.body, current.label).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: "Data source 'rdb-deny01' not found" } })
      expect(missing.body, current.label).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: "Data source 'rdb-miss01' not found" } })
      expect(denied.headers['content-type'], current.label).toBe(missing.headers['content-type'])
      expect(denied.headers['content-length'], current.label).toBe(missing.headers['content-length'])
    }
    expect(await rowFingerprint('rdb-deny01')).toBe(before)
  })

  // #6164 step 1: the encrypted-store probe's own SQL against REAL columns of every catalog store. Own
  // schema (so the rows of the cases above do not count), a session forced READ ONLY for the probe (any
  // write would fail with 25006 and show up as read_failed), one value sealed under the CURRENT material
  // and one under the PREVIOUS material per field (the approved-target singleton uses two independent
  // schemas, one material variant each); then a dropped column / table must be reported by the
  // existence precheck WITHOUT any statement being rejected (no server-side ERROR, no 42703 / 42P01).
  it.each(['current', 'previous'] as const)('encrypted-store probe: every catalog field read from real columns — current/previous pairs, with the approved-target singleton %s-sealed in its own schema; a dropped column / table reported by the precheck with no rejected statement; nothing written', async (approvedTargetMaterial) => {
    const probeSchema = PROBE_SCHEMAS[approvedTargetMaterial]
    const approvedTargetUndecryptable = approvedTargetMaterial === 'previous' ? 1 : 0
    await admin.query(`CREATE SCHEMA ${probeSchema}`)
    const setupPool = new Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${probeSchema}`, max: 2 })
    const readOnlyPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      options: `-c search_path=${probeSchema} -c default_transaction_read_only=on`,
      max: 2,
    })
    const setupDb = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: setupPool }) })
    const env = { NODE_ENV: 'test', ENCRYPTION_KEY: CURRENT.key, ENCRYPTION_SALT: CURRENT.salt }
    const sealCurrent = (plaintext: string) => encryptStoredSecretValue(plaintext) // the file runs under CURRENT
    const sealPrevious = (plaintext: string) => {
      useMaterial(PREVIOUS)
      try {
        return encryptStoredSecretValue(plaintext)
      } finally {
        useMaterial(CURRENT)
      }
    }
    const sealed: string[] = []
    const cur = (name: string) => { const v = sealCurrent(`MARKER-probe-${name}-current`); sealed.push(v); return v }
    const prev = (name: string) => { const v = sealPrevious(`MARKER-probe-${name}-previous`); sealed.push(v); return v }
    const TABLES = [
      'data_sources', 'directory_integrations', 'dingtalk_group_destinations', 'integration_external_systems',
      'attendance_integrations', 'system_configs', 'integration_yida_credential_materials',
      'integration_yida_saved_connections', 'integration_yida_setup_drafts', 'integration_yida_target_edit_drafts',
      'integration_yida_draft_targets', 'integration_yida_draft_operations', 'integration_yida_approved_target',
      'integration_yida_target_reanchors', 'integration_yida_send_approvals', 'dingtalk_login_repairs',
    ]
    try {
      // data_sources: the same real migrations beforeAll runs (tenant_id / scope_kind come from the
      // second). They run BEFORE integration_external_systems exists, as in the cases above.
      await createDataSourcesTable(setupDb)
      await addConnectionBinding(setupDb)
      await addLiveIdBindingLock(setupDb)
      // dingtalk_group_destinations: its real migration (zzzz20260419183000), unqualified names only.
      await createDingTalkGroupDestinations(setupDb)
      // The other four are minimal column subsets, every listed column with the exact name / type of its
      // real migration (the probe reads only `config` / `credentials_encrypted` / `value` + `is_encrypted`):
      //   directory_integrations       src/db/migrations/zzzz20260324150000_create_directory_sync_tables.ts
      await setupPool.query(`CREATE TABLE IF NOT EXISTS directory_integrations (
        id uuid PRIMARY KEY, provider text NOT NULL DEFAULT 'dingtalk', name text NOT NULL, corp_id text NOT NULL,
        config jsonb NOT NULL DEFAULT '{}'::jsonb)`)
      //   integration_external_systems packages/core-backend/migrations/057_create_integration_core_tables.sql
      await setupPool.query(`CREATE TABLE IF NOT EXISTS integration_external_systems (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('source', 'target', 'bidirectional')), credentials_encrypted TEXT)`)
      //   attendance_integrations      src/db/migrations/zzzz20260202093000_create_attendance_integrations.ts
      await setupPool.query(`CREATE TABLE IF NOT EXISTS attendance_integrations (
        id uuid PRIMARY KEY, org_id text NOT NULL DEFAULT 'default', name text NOT NULL, type text NOT NULL,
        config jsonb NOT NULL DEFAULT '{}'::jsonb)`)
      //   system_configs               src/db/migrations/z20251231_create_system_configs.ts (value text)
      await setupPool.query(`CREATE TABLE IF NOT EXISTS system_configs (
        id uuid PRIMARY KEY, key varchar(255) NOT NULL UNIQUE, value text NOT NULL, is_encrypted boolean NOT NULL DEFAULT false)`)
      // YiDa probe-only column subsets from the material, target and approval migrations. Their encrypted columns
      // retain their real names, TEXT types and nullability; the approved target also retains its
      // permanent single-slot primary key / CHECK, so its two material variants cannot coexist.
      await setupPool.query(`CREATE TABLE integration_yida_credential_materials (
        credential_ref TEXT PRIMARY KEY, material_encrypted TEXT)`)
      await setupPool.query(`CREATE TABLE integration_yida_saved_connections (
        connection_id TEXT PRIMARY KEY, material_encrypted TEXT)`)
      await setupPool.query(`CREATE TABLE integration_yida_setup_drafts (
        command_id TEXT PRIMARY KEY, payload_encrypted TEXT NOT NULL)`)
      await setupPool.query(`CREATE TABLE integration_yida_target_edit_drafts (
        sheet_id TEXT PRIMARY KEY, payload_encrypted TEXT NOT NULL)`)
      await setupPool.query(`CREATE TABLE integration_yida_draft_targets (
        target_ref TEXT PRIMARY KEY, target_encrypted TEXT NOT NULL)`)
      await setupPool.query(`CREATE TABLE integration_yida_draft_operations (
        operation_id TEXT PRIMARY KEY, snapshot_encrypted TEXT NOT NULL)`)
      await setupPool.query(`CREATE TABLE integration_yida_approved_target (
        slot INTEGER PRIMARY KEY CHECK (slot = 1), evidence_encrypted TEXT NOT NULL)`)
      await setupPool.query(`CREATE TABLE integration_yida_target_reanchors (
        target_ref TEXT NOT NULL, new_generation INTEGER NOT NULL, evidence_encrypted TEXT NOT NULL,
        PRIMARY KEY (target_ref,new_generation))`)
      await setupPool.query(`CREATE TABLE integration_yida_send_approvals (
        grant_id TEXT PRIMARY KEY, snapshot_encrypted TEXT NOT NULL)`)
      //   dingtalk_login_repairs       src/db/migrations/zzzz20261102150000_dingtalk_login_repairs.ts
      //   (probe-only column subset; before_identity keeps its real name, TEXT type and NOT NULL)
      await setupPool.query(`CREATE TABLE dingtalk_login_repairs (
        id uuid PRIMARY KEY, before_identity text NOT NULL)`)

      const seedDataSource = async (id: string, credentials: Record<string, string>, active = true, deleted = false) => {
        await setupPool.query(
          `INSERT INTO data_sources (id, name, type, config, owner_id, workspace_id, tenant_id, scope_kind, is_active, auto_connect, deleted_at, created_at, updated_at)
           VALUES ($1, $2, 'postgres', $3::jsonb, $4, 'ws-realdb', 'tenant-realdb', 'private', $5, false, $6, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
          [id, `name-${id}`, JSON.stringify({ connection: CONNECTION, credentials: { username: SECRET.username, ...credentials } }), OWNER_ID, active, deleted ? '2026-01-02T00:00:00Z' : null],
        )
      }
      await seedDataSource('probe-current', { password: cur('ds-password'), apiKey: cur('ds-apikey'), token: cur('ds-token'), bearerToken: cur('ds-bearer') })
      await seedDataSource('probe-previous', { password: prev('ds-password'), apiKey: prev('ds-apikey'), token: prev('ds-token'), bearerToken: prev('ds-bearer') })
      await seedDataSource('probe-plaintext', { password: SECRET.secondPassword })
      // Rows the data-source loader never reads are not counted either.
      await seedDataSource('probe-inactive', { password: prev('ds-inactive') }, false)
      await seedDataSource('probe-deleted', { password: prev('ds-deleted') }, true, true)
      // directory_integrations: row A all current; row B all previous, its agent id only under the
      // legacy `agentId` key (the reader's `workNotificationAgentId ?? agentId` fallback = COALESCE).
      await setupPool.query(
        `INSERT INTO directory_integrations (id, name, corp_id, config) VALUES
           ('00000000-0000-4000-8000-0000000000a1', 'probe-dir-a', 'corp-probe-a', $1::jsonb),
           ('00000000-0000-4000-8000-0000000000b2', 'probe-dir-b', 'corp-probe-b', $2::jsonb)`,
        [
          JSON.stringify({ appKey: 'probe-app-key-a', appSecret: cur('dir-secret'), workNotificationAgentId: cur('dir-agent'), approvalCardLinkSecret: cur('dir-card') }),
          JSON.stringify({ appKey: 'probe-app-key-b', appSecret: prev('dir-secret'), workNotificationAgentId: null, agentId: prev('dir-agent'), approvalCardLinkSecret: prev('dir-card') }),
        ],
      )
      await setupPool.query(
        `INSERT INTO dingtalk_group_destinations (id, name, webhook_url, secret, created_by) VALUES
           ('probe-robot-a', 'probe robot a', $1, $2, 'probe-user'), ('probe-robot-b', 'probe robot b', $3, $4, 'probe-user')`,
        [cur('robot-webhook'), cur('robot-secret'), prev('robot-webhook'), prev('robot-secret')],
      )
      await setupPool.query(
        `INSERT INTO integration_external_systems (id, tenant_id, name, kind, role, credentials_encrypted) VALUES
           ('probe-ies-a', 'tenant-realdb', 'probe a', 'http', 'source', $1),
           ('probe-ies-b', 'tenant-realdb', 'probe b', 'http', 'source', $2),
           ('probe-ies-c', 'tenant-realdb', 'probe c', 'http', 'source', 'v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAA')`,
        [cur('ies-credentials'), prev('ies-credentials')],
      )
      // attendance_integrations: row A under `appSecret`, row B only under the `app_secret` alias.
      await setupPool.query(
        `INSERT INTO attendance_integrations (id, name, type, config) VALUES
           ('00000000-0000-4000-8000-0000000000c3', 'probe-att-a', 'dingtalk', $1::jsonb),
           ('00000000-0000-4000-8000-0000000000d4', 'probe-att-b', 'dingtalk', $2::jsonb)`,
        [JSON.stringify({ appKey: 'probe-att-key-a', appSecret: cur('att-secret') }), JSON.stringify({ appKey: 'probe-att-key-b', app_secret: prev('att-secret') })],
      )
      // system_configs: the reader's `enc:` envelope (current) and SecretManager's bare payload
      // (previous); a non-encrypted row is not read at all.
      await setupPool.query(
        `INSERT INTO system_configs (id, key, value, is_encrypted) VALUES
           ('00000000-0000-4000-8000-0000000000e5', 'probe.secret.a', $1, true),
           ('00000000-0000-4000-8000-0000000000f6', 'probe.secret.b', $2, true),
           ('00000000-0000-4000-8000-000000000107', 'probe.plain', '"plain"', false)`,
        [cur('sys-a'), prev('sys-b').slice('enc:'.length)],
      )
      await setupPool.query(
        `INSERT INTO integration_yida_credential_materials (credential_ref, material_encrypted) VALUES
           ('probe-yida-material-a', $1), ('probe-yida-material-b', $2)`,
        [cur('yida-material'), prev('yida-material')],
      )
      await setupPool.query(
        `INSERT INTO integration_yida_saved_connections (connection_id, material_encrypted) VALUES
           ('probe-yida-connection-a', $1), ('probe-yida-connection-b', $2)`,
        [cur('yida-connection'), prev('yida-connection')],
      )
      await setupPool.query(
        `INSERT INTO integration_yida_setup_drafts (command_id, payload_encrypted) VALUES
           ('probe-yida-draft-a', $1), ('probe-yida-draft-b', $2)`,
        [cur('yida-setup-draft'), prev('yida-setup-draft')],
      )
      await setupPool.query(
        `INSERT INTO integration_yida_target_edit_drafts (sheet_id, payload_encrypted) VALUES
           ('probe-yida-sheet-a', $1), ('probe-yida-sheet-b', $2)`,
        [cur('yida-target-edit-draft'), prev('yida-target-edit-draft')],
      )
      await setupPool.query(
        `INSERT INTO integration_yida_draft_targets (target_ref, target_encrypted) VALUES
           ('probe-yida-target-a', $1), ('probe-yida-target-b', $2)`,
        [cur('yida-target'), prev('yida-target')],
      )
      await setupPool.query(
        `INSERT INTO integration_yida_draft_operations (operation_id, snapshot_encrypted) VALUES
           ('probe-yida-operation-a', $1), ('probe-yida-operation-b', $2)`,
        [cur('yida-operation'), prev('yida-operation')],
      )
      await setupPool.query(
        `INSERT INTO integration_yida_approved_target (slot, evidence_encrypted) VALUES (1, $1)`,
        [approvedTargetMaterial === 'current' ? cur('yida-approved-target') : prev('yida-approved-target')],
      )
      await setupPool.query(
        `INSERT INTO integration_yida_target_reanchors (target_ref, new_generation, evidence_encrypted) VALUES
           ('probe-yida-target-a', 2, $1), ('probe-yida-target-a', 3, $2)`,
        [cur('yida-reanchor'), prev('yida-reanchor')],
      )
      await setupPool.query(
        `INSERT INTO integration_yida_send_approvals (grant_id, snapshot_encrypted) VALUES
           ('probe-yida-approval-a', $1), ('probe-yida-approval-b', $2)`,
        [cur('yida-approval'), prev('yida-approval')],
      )
      await setupPool.query(
        `INSERT INTO dingtalk_login_repairs (id, before_identity) VALUES
           ('00000000-0000-4000-8000-000000000118', $1), ('00000000-0000-4000-8000-000000000129', $2)`,
        [cur('login-repair-before'), prev('login-repair-before')],
      )

      const fingerprint = async () => {
        const parts: string[] = []
        for (const table of TABLES) {
          const r = await setupPool.query(`SELECT string_agg(xmin::text || ':' || row_to_json(t)::text, '|' ORDER BY row_to_json(t)::text) AS f FROM ${table} t`)
          parts.push(`${table}=${r.rows[0].f}`)
        }
        return parts.join('\n')
      }
      const before = await fingerprint()
      const statements: string[] = []
      const rejected: string[] = [] // every statement the server refused — each one is an ERROR in its log
      const runProbe = () => probeEncryptedStores({
        query: async (sql, params) => {
          statements.push(sql)
          try {
            return await readOnlyPool.query(sql, params)
          } catch (error) {
            rejected.push(sql)
            throw error
          }
        },
        env,
      })

      const report = await runProbe()
      const observed = report.stores.map((s) => [`${s.store}.${s.field}`, s.status, s.rows, s.encrypted, s.undecryptable, s.plaintext, s.legacyNotChecked ?? null])
      expect(observed).toEqual([
        ['data_sources.config.credentials.password', 'ok', 3, 2, 1, 1, null],
        ['data_sources.config.credentials.apiKey', 'ok', 2, 2, 1, 0, null],
        ['data_sources.config.credentials.token', 'ok', 2, 2, 1, 0, null],
        ['data_sources.config.credentials.bearerToken', 'ok', 2, 2, 1, 0, null],
        ['directory_integrations.config.appSecret', 'ok', 2, 2, 1, 0, null],
        ['directory_integrations.config.workNotificationAgentId|agentId', 'ok', 2, 2, 1, 0, null],
        ['directory_integrations.config.approvalCardLinkSecret', 'ok', 2, 2, 1, 0, null],
        ['dingtalk_group_destinations.webhook_url', 'ok', 2, 2, 1, 0, null],
        ['dingtalk_group_destinations.secret', 'ok', 2, 2, 1, 0, null],
        ['integration_external_systems.credentials_encrypted', 'ok', 3, 2, 1, 0, 1],
        ['attendance_integrations.config.appSecret|appsecret|app_secret', 'ok', 2, 2, 1, 0, null],
        ['system_configs.value (is_encrypted)', 'ok', 2, 2, 1, 0, null],
        ['integration_yida_credential_materials.material_encrypted', 'ok', 2, 2, 1, 0, null],
        ['integration_yida_saved_connections.material_encrypted', 'ok', 2, 2, 1, 0, null],
        ['integration_yida_setup_drafts.payload_encrypted', 'ok', 2, 2, 1, 0, null],
        ['integration_yida_target_edit_drafts.payload_encrypted', 'ok', 2, 2, 1, 0, null],
        ['integration_yida_draft_targets.target_encrypted', 'ok', 2, 2, 1, 0, null],
        ['integration_yida_draft_operations.snapshot_encrypted', 'ok', 2, 2, 1, 0, null],
        ['integration_yida_approved_target.evidence_encrypted', 'ok', 1, 1, approvedTargetUndecryptable, 0, null],
        ['integration_yida_target_reanchors.evidence_encrypted', 'ok', 2, 2, 1, 0, null],
        ['integration_yida_send_approvals.snapshot_encrypted', 'ok', 2, 2, 1, 0, null],
        ['dingtalk_login_repairs.before_identity', 'ok', 2, 2, 1, 0, null],
      ])
      expect(report.material.status).toBe('ok')
      expect(report.totals).toMatchObject({ encrypted: 43, undecryptable: 21 + approvedTargetUndecryptable, plaintext: 1, legacyNotChecked: 1, unreadable: 0, missing: 0 })
      // one existence precheck per table + one SELECT per field, every one a SELECT, none rejected
      expect(statements).toHaveLength(TABLES.length + report.stores.length)
      expect(statements.every((sql) => /^SELECT\s/.test(sql))).toBe(true)
      expect(rejected).toEqual([])
      expect(await fingerprint()).toBe(before)

      // A dropped column and a dropped table (fixture writes through the setup pool, not the probe): the
      // precheck reports them and their SELECTs are never issued — no 42703 / 42P01 is raised at all.
      await setupPool.query(`ALTER TABLE dingtalk_group_destinations DROP COLUMN secret`)
      await setupPool.query(`DROP TABLE system_configs`)
      statements.length = 0
      const degraded = await runProbe()
      const by = Object.fromEntries(degraded.stores.map((s) => [`${s.store}.${s.field}`, s]))
      expect(by['dingtalk_group_destinations.secret']).toMatchObject({ status: 'column_missing', rows: 0 })
      expect(by['system_configs.value (is_encrypted)']).toMatchObject({ status: 'table_missing', rows: 0 })
      expect([by['dingtalk_group_destinations.secret'].sqlState, by['system_configs.value (is_encrypted)'].sqlState]).toEqual([undefined, undefined])
      expect(rejected).toEqual([])
      expect(statements).toHaveLength(TABLES.length + report.stores.length - 2)
      expect(by['dingtalk_group_destinations.webhook_url']).toMatchObject({ status: 'ok', encrypted: 2, undecryptable: 1 })
      expect(degraded.totals).toMatchObject({ encrypted: 39, undecryptable: 19 + approvedTargetUndecryptable, missing: 2, unreadable: 0 })

      const serialized = JSON.stringify([report, degraded])
      for (const secret of [...sealed, SECRET.secondPassword, SECRET.username, 'MARKER', CURRENT.key, PREVIOUS.key]) {
        expect(serialized).not.toContain(secret)
      }
    } finally {
      await setupDb.destroy().catch(() => {})
      await readOnlyPool.end().catch(() => {})
      await admin.query(`DROP SCHEMA IF EXISTS ${probeSchema} CASCADE`)
    }
  })
})
