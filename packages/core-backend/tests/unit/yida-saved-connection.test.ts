import { EventEmitter } from 'node:events'
import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import type { YidaInitializationDatabase } from '../../src/integration/yida-initialization-bootstrap'
import { createYidaSavedConnectionResolver, createYidaSavedConnectionRuntime,
  maskYidaSavedConnectionHint, type YidaSavedConnectionRuntimeDependencies } from '../../src/integration/yida-saved-connection-runtime'
import { createIntegrationYidaOwnerRouter, yidaOwnerNoStoreMiddleware,
  type YidaConnectionTestHttpPort, type YidaInitializationHttpPort, type YidaOwnerHttpPort,
  type YidaSavedConnectionHttpPort } from '../../src/routes/integration-yida-owner'
import { YIDA_OWNER_HTTP_PREFIX as PREFIX } from '../../src/integration/yida-owner-http-observation'
import { YIDA_SUBJECT_ENSURE, YIDA_SUBJECT_SHARE } from '../utils/yida-subject-version'

// Issue #7066 saved connections. CONTROL/QUERY CONTRACT ONLY: a synthetic query model, a reversible synthetic
// encryption and the actual Express router with fake ports. No PostgreSQL, socket or real credential.
type Row = Record<string, unknown>
const actor = Object.freeze({ actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null })
const otherTenant = Object.freeze({ ...actor, tenantId: 'synthetic-other-tenant' })
const commandId = '00000000-0000-4000-8000-000000000001'
const connectionId = '00000000-0000-4000-8000-0000000000c1'
const missingId = '00000000-0000-4000-8000-0000000000c2'
const material = () => ({ appKey: 'synthetic-app-key-0123456789', appSecret: 'synthetic-app-secret',
  systemToken: 'synthetic-system-token', userId: 'synthetic-executor-01' })
const anchor = () => ({ slot: 1, command_id: commandId, owner_id: actor.actorId, tenant_id: actor.tenantId, workspace_id: null })

function fixture(options: { member?: boolean; enablement?: unknown; allowed?: boolean; verified?: boolean; seeded?: Row[] } = {}) {
  let enablement: unknown = Object.hasOwn(options, 'enablement') ? options.enablement : 'true'
  let allowed = options.allowed ?? true
  const table = new Map<string, Row>()
  for (const row of options.seeded ?? []) table.set(row.connection_id as string, { ...row })
  let transactions = 0
  const sql: string[] = []
  const query: Queryable['query'] = vi.fn(async (text: string, params?: unknown[]) => {
    sql.push(text)
    let rows: Row[] = []
    if (text.includes('transaction_isolation')) rows = [{ isolation: 'read committed' }]
    else if (text === YIDA_SUBJECT_ENSURE) rows = []
    else if (text.startsWith('INSERT INTO integration_yida_config_actions')) rows = [{ id: params?.[0] }]
    else if (text === YIDA_SUBJECT_SHARE) rows = [{ subject_id: params?.[0], version: '1' }]
    else if (text.includes('pg_current_xact_id')) rows = [{ xid: 'synthetic-stable-xid' }]
    else if (text.includes('pg_advisory_xact_lock')) rows = [{}]
    else if (/FROM user_roles\b/u.test(text)) rows = allowed ? [{ role_id: options.member ? 'yida_members' : 'admin' }] : []
    else if (/FROM role_permissions\b/u.test(text)) rows = options.member ? [{ role_id: 'yida_members', permission_code: 'admin:yida-operate' }] : []
    else if (/FROM user_permissions\b/u.test(text)) rows = []
    else if (/FROM users\b/u.test(text)) rows = [{ id: params?.[0], role: allowed ? 'admin' : 'user', is_active: true,
      activation_status: 'activated', permissions: [] }]
    else if (/FROM user_orgs\b/u.test(text)) rows = [{ user_id: params?.[0], org_id: params?.[1], is_active: true }]
    else if (/FROM user_namespace_admissions\b/u.test(text)) rows = []
    else if (text.includes('FROM integration_yida_initialization_anchor')) rows = [anchor()]
    else if (text.includes('INSERT INTO integration_yida_saved_connections')) {
      const row = { connection_id: params?.[0], tenant_id: params?.[1], created_by: params?.[2], updated_by: params?.[2],
        name: params?.[3], app_type: params?.[4], organization_id: params?.[5], app_key_hint: params?.[6], executor_hint: params?.[7],
        version: 1, status: 'active', material_encrypted: params?.[8] }
      table.set(row.connection_id as string, row); rows = [row]
    } else if (text.includes('UPDATE integration_yida_saved_connections') && text.includes("status='revoked'")) {
      const row = table.get(params?.[0] as string)
      if (row && row.tenant_id === params?.[1] && row.version === params?.[3] && row.status === 'active') {
        Object.assign(row, { status: 'revoked', material_encrypted: null, revoked_at: 'now', updated_by: params?.[2] })
        rows = [{ connection_id: row.connection_id, status: row.status }]
      } else rows = []
    } else if (text.includes('UPDATE integration_yida_saved_connections')) {
      const row = table.get(params?.[0] as string)
      if (row && row.tenant_id === params?.[1] && row.version === params?.[7] && row.status === 'active') {
        Object.assign(row, { version: params?.[2], material_encrypted: params?.[3], app_key_hint: params?.[4],
          executor_hint: params?.[5], updated_by: params?.[6] })
        rows = [{ ...row }]
      } else rows = []
    } else if (text.includes('FROM integration_yida_saved_connections')) {
      const rowsOf = [...table.values()]
      if (/WHERE connection_id=\$1 AND tenant_id=\$2/u.test(text)) {
        // The resolver and both mutating reads name the connection first and the tenant second.
        rows = rowsOf.filter(row => row.connection_id === params?.[0] && row.tenant_id === params?.[1])
      } else if (text.includes('AND name=$2')) {
        rows = rowsOf.filter(row => row.tenant_id === params?.[0] && row.name === params?.[1] && row.status === 'active')
      } else {
        // The list: this tenant's active rows, ORDER BY name.
        rows = rowsOf.filter(row => row.tenant_id === params?.[0] && row.status === 'active')
          .sort((left, right) => String(left.name).localeCompare(String(right.name), 'zh'))
      }
    } else throw new Error('Unexpected synthetic query')
    return { rows, rowCount: rows.length }
  })
  const database: YidaInitializationDatabase = { async transaction<T>(work: (trx: Queryable) => Promise<T>) {
    transactions++
    return work({ query })
  } }
  const security = { encrypt: vi.fn(async (value: string) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`),
    decrypt: vi.fn(async (value: string) => Buffer.from(value.slice(4), 'base64').toString('utf8')) }
  let verified = options.verified ?? true
  const verify = vi.fn(() => verified)
  const runtime = createYidaSavedConnectionRuntime({ database, security,
    readEnablement: () => enablement,
    hasVerifiedConnection: verify })
  return { runtime, security, sql, table, query, verify,
    get transactions() { return transactions }, set enablement(value: unknown) { enablement = value }, set allowed(value: boolean) { allowed = value },
    set verified(value: boolean) { verified = value } }
}
const rejected = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code: `YIDA_SAVED_CONNECTION_${code}` })

describe('YiDa saved connections — runtime', () => {
  const saved = (overrides: Row = {}) => ({ name: '备料测试应用', appType: 'APP_SYNTHETIC01', organizationId: 'synthetic-org', material: material(), ...overrides })
  // Saving keeps customer credentials at rest, so it shares the seal-material refusals; give the suite real-looking material.
  const env = { key: process.env.ENCRYPTION_KEY, salt: process.env.ENCRYPTION_SALT }
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = 'synthetic-saved-connection-key-0123456789abcdef'
    process.env.ENCRYPTION_SALT = 'synthetic-saved-connection-salt-0123456789abcdef'
  })
  afterEach(() => {
    if (env.key === undefined) delete process.env.ENCRYPTION_KEY; else process.env.ENCRYPTION_KEY = env.key
    if (env.salt === undefined) delete process.env.ENCRYPTION_SALT; else process.env.ENCRYPTION_SALT = env.salt
  })
  const identity = { tenantId: actor.tenantId, fixedOwnerId: actor.actorId, operatorId: actor.actorId }
  const fromSlot = () => ({ commandId, targetRef: '00000000-0000-4000-8000-000000000010',
    name: '已有应用', appType: 'APP_SYNTHETIC01', material: material() })
  it('#7250 reseals a verified slot in the host transaction once, independently of candidate tests', async () => {
    const f = fixture({ verified: false }), source = fromSlot(), trx = { query: f.query }
    const summary = await f.runtime.saveFromInitializedInTransaction(trx, identity, source)
    expect(summary.connectionId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u)
    expect(summary).toEqual({ connectionId: summary.connectionId, name: source.name, appType: source.appType,
      appKeyHint: 'sy***89', executorHint: 'sy***01', version: 1 })
    expect(await f.runtime.saveFromInitializedInTransaction(trx, identity, source)).toEqual(summary)
    expect(f.transactions).toBe(0)
    expect(f.table.size).toBe(1)
    expect(f.security.encrypt).toHaveBeenCalledTimes(1)
    expect(f.sql.filter(text => text.startsWith('INSERT'))).toEqual([
      expect.stringContaining('integration_yida_saved_connections'), expect.stringContaining('integration_yida_config_actions'),
    ])
    expect(f.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO integration_yida_config_actions'),
      [expect.any(String), actor.tenantId, actor.actorId, actor.actorId, 'create_connection', null, summary.connectionId, 1, commandId, 'committed', null])
    expect(f.sql.some(text => text.includes('FOR UPDATE'))).toBe(true)
    const resolve = createYidaSavedConnectionResolver(f.security)
    expect(await resolve(trx, actor.tenantId, summary.connectionId)).toEqual({
      connectionId: summary.connectionId, appType: source.appType, version: 1, material: source.material,
    })
    expect(await resolve(trx, otherTenant.tenantId, summary.connectionId)).toBeNull()
  })
  it('#7250 never adopts an unrelated connection with the requested name', async () => {
    const f = fixture(), source = fromSlot()
    await f.runtime.save(actor, saved({ name: source.name }))
    await expect(f.runtime.saveFromInitializedInTransaction({ query: f.query }, identity, source))
      .rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_CONFLICT' })
    expect(f.table.size).toBe(1)
    expect(f.security.encrypt).toHaveBeenCalledTimes(1)
  })
  it.each(['rename', 'replace', 'revoke'])('#7250 refuses reimport after %s without changing the existing row', async mode => {
    const f = fixture(), source = { ...fromSlot(), organizationId: 'synthetic-org' }, trx = { query: f.query }
    const { connectionId: imported } = await f.runtime.saveFromInitializedInTransaction(trx, identity, source)
    if (mode === 'replace') await f.runtime.replace(actor, imported, { expectedVersion: 1, material: material() })
    if (mode === 'revoke') await f.runtime.revoke(actor, imported, { expectedVersion: 1 })
    const before = structuredClone(f.table)
    await expect(f.runtime.saveFromInitializedInTransaction(trx, identity, mode === 'rename'
      ? { ...source, name: '另一个名字' } : source)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_CONFLICT' })
    expect(f.table).toEqual(before)
  })
  it.each(['organization', 'owner', 'app', 'hints', 'material'])('#7250 authenticated replay rejects a changed %s', async mode => {
    const f = fixture(), source = { ...fromSlot(), organizationId: 'synthetic-org' }, trx = { query: f.query }
    const first = await f.runtime.saveFromInitializedInTransaction(trx, identity, source)
    const row = f.table.get(first.connectionId)!
    if (mode === 'organization') row.organization_id = null
    if (mode === 'owner') row.created_by = 'other-owner'
    if (mode === 'app') row.app_type = 'ANOTHER_APP'
    if (mode === 'hints') row.executor_hint = 'synthetic-executor-01'
    if (mode === 'material') source.material.appSecret = 'different-secret'
    await expect(f.runtime.saveFromInitializedInTransaction(trx, identity, source))
      .rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_UNAVAILABLE' })
    expect(f.security.encrypt).toHaveBeenCalledTimes(1)
    expect(f.table.size).toBe(1)
  })
  it('refuses to seal while the host encryption material is not ready (before any write)', async () => {
    delete process.env.ENCRYPTION_KEY
    const f = fixture()
    await rejected(f.runtime.save(actor, saved()), 'ENCRYPTION_NOT_READY')
    expect(f.table.size).toBe(0)
    expect(f.security.encrypt).not.toHaveBeenCalled()
  })
  it.each([undefined, 'false', 'TRUE', ' true', '1', true])('switch %j: DISABLED before any transaction', async value => {
    const f = fixture({ enablement: value })
    await rejected(f.runtime.list(actor), 'DISABLED')
    await rejected(f.runtime.save(actor, saved()), 'DISABLED')
    expect(f.transactions).toBe(0)
    expect(f.runtime.enabled()).toBe(false)
  })
  it('a non-anchor or non-admin caller is DENIED and nothing is written', async () => {
    const f = fixture()
    await rejected(f.runtime.save({ ...actor, actorId: 'synthetic-second-admin' }, saved()), 'DENIED')
    const ordinary = fixture({ allowed: false })
    await rejected(ordinary.runtime.list(actor), 'DENIED')
    expect([...f.table.values(), ...ordinary.table.values()]).toHaveLength(0)
  })
  it('saving needs this owner’s just-passed test of the same material (VERIFY_REQUIRED before any write)', async () => {
    const f = fixture({ verified: false })
    await rejected(f.runtime.save(actor, saved()), 'VERIFY_REQUIRED')
    expect(f.table.size).toBe(0)
    expect(f.security.encrypt).not.toHaveBeenCalled()
  })
  it('binds the host-only verification to the current anchor and the actual save or replace operation', async () => {
    const f = fixture()
    const first = await f.runtime.save(actor, saved())
    expect(f.verify).toHaveBeenLastCalledWith(actor, { operation: 'save', commandId, appType: first.appType, material: material() })
    f.verified = false
    await rejected(f.runtime.replace(actor, first.connectionId, { material: material(), expectedVersion: first.version }), 'VERIFY_REQUIRED')
    expect(f.verify).toHaveBeenLastCalledWith(actor, { operation: 'replace', commandId, appType: first.appType, material: material() })
    expect([...f.table.values()][0].version).toBe(1)
  })
  it('binds a successful probe to the operator and keeps the saved connection under the fixed owner', async () => {
    const operator = { ...actor, actorId: 'synthetic-operator' }
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      const f = fixture({ member: true })
      const first = await f.runtime.save(operator, saved())
      const row = f.table.get(first.connectionId)
      expect(row).toMatchObject({ created_by: actor.actorId, updated_by: actor.actorId })
      await f.runtime.replace(operator, first.connectionId, { expectedVersion: first.version, material: material() })
      expect(row?.updated_by).toBe(actor.actorId)
      await f.runtime.revoke(operator, first.connectionId, { expectedVersion: 2 })
      expect(row).toMatchObject({ updated_by: actor.actorId, status: 'revoked' })
      const events = vi.mocked(f.query).mock.calls.filter(([sql]) => sql.includes('INSERT INTO integration_yida_config_actions'))
      expect(events.map(([, params]) => params)).toEqual(['create_connection', 'replace_connection', 'revoke_connection']
        .map((action, index) => [expect.any(String), actor.tenantId, actor.actorId, operator.actorId,
          action, null, first.connectionId, index === 0 ? 1 : 2, null, 'committed', null]))
      expect(f.sql.filter(sql => sql === YIDA_SUBJECT_SHARE || sql.includes('FROM user_roles')))
        .toEqual(['save', 'replace', 'revoke'].flatMap(() => [YIDA_SUBJECT_SHARE, expect.stringContaining('FROM user_roles')]))
      for (const operation of ['save', 'replace']) expect(f.verify).toHaveBeenCalledWith(operator, expect.objectContaining({ operation }))
      expect(vi.mocked(f.query).mock.calls.filter(([sql]) => sql.includes('FROM users')).map(([, params]) => params))
        .toEqual([[operator.actorId], [operator.actorId], [operator.actorId]])
    } finally { vi.unstubAllEnvs() }
  })
  it('saves one active connection: masked hints only, the material sealed under the row binding', async () => {
    const f = fixture()
    const summary = await f.runtime.save(actor, saved())
    expect(summary).toMatchObject({ name: '备料测试应用', appType: 'APP_SYNTHETIC01', organizationId: 'synthetic-org',
      appKeyHint: 'sy***89', executorHint: 'sy***01', version: 1 })
    expect(Object.isFrozen(summary)).toBe(true)
    expect(JSON.stringify(summary)).not.toMatch(/synthetic-app-secret|synthetic-system-token/u)
    const row = [...f.table.values()][0]
    const envelope = JSON.parse(Buffer.from(String(row.material_encrypted).slice(4), 'base64').toString('utf8')) as Row
    expect(envelope).toMatchObject({ purpose: 'yida-saved-connection', schemaVersion: 1, tenantId: actor.tenantId,
      appType: 'APP_SYNTHETIC01', version: 1 })
    expect(Object.keys(envelope)).toEqual(['purpose', 'schemaVersion', 'connectionId', 'tenantId', 'appType', 'version', 'material'])
  })
  it('a second active connection with the same name is CONFLICT', async () => {
    const f = fixture()
    await f.runtime.save(actor, saved())
    await rejected(f.runtime.save(actor, saved()), 'CONFLICT')
    expect(f.table.size).toBe(1)
    await f.runtime.save(actor, saved({ name: '备料第二应用' }))
    expect(f.table.size).toBe(2)
  })
  it('lists the tenant’s active connections by name, scoped to that tenant, without material', async () => {
    const f = fixture()
    const b = await f.runtime.save(actor, saved({ name: 'B 应用' }))
    const a = await f.runtime.save(actor, saved({ name: 'A 应用' }))
    const listed = await f.runtime.list(actor)
    expect(listed.connections.map(connection => connection.connectionId)).toEqual([a.connectionId, b.connectionId])
    expect(JSON.stringify(listed)).not.toMatch(/synthetic-app-secret|materialEncrypted/iu)
    // Only the anchor owner/tenant may use the feature at all; another tenant never sees a list.
    await rejected(f.runtime.list(otherTenant), 'DENIED')
  })
  it('replace needs the expected version, keeps the application and bumps the version', async () => {
    const f = fixture()
    const first = await f.runtime.save(actor, saved())
    await rejected(f.runtime.replace(actor, first.connectionId, { expectedVersion: 2,
      material: { ...material(), appSecret: 'synthetic-app-secret-v2' } }), 'CONFLICT')
    const next = await f.runtime.replace(actor, first.connectionId, { expectedVersion: 1,
      material: { ...material(), appSecret: 'synthetic-app-secret-v2' } })
    expect(next).toEqual({ ...first, version: 2 })
    const envelope = JSON.parse(Buffer.from(String([...f.table.values()][0].material_encrypted).slice(4), 'base64').toString('utf8')) as Row
    expect((envelope.material as Row).appSecret).toBe('synthetic-app-secret-v2')
    expect(envelope.version).toBe(2)
  })
  it('replace is denied to another tenant and still needs a fresh verified test', async () => {
    const f = fixture()
    const first = await f.runtime.save(actor, saved())
    await rejected(f.runtime.replace(otherTenant, first.connectionId, { expectedVersion: 1, material: material() }), 'DENIED')
    expect([...f.table.values()][0].version).toBe(1)
    // A replace carries new material: it needs a fresh passing test of ITS material, not the one that saved before.
    const unverified = fixture()
    const seeded = await unverified.runtime.save(actor, saved())
    unverified.verified = false
    await rejected(unverified.runtime.replace(actor, seeded.connectionId, { expectedVersion: 1, material: material() }), 'VERIFY_REQUIRED')
    expect([...unverified.table.values()][0].version).toBe(1)
  })
  it('revoke erases the material, leaves the list and cannot be repeated', async () => {
    const f = fixture()
    const first = await f.runtime.save(actor, saved())
    expect(await f.runtime.revoke(actor, first.connectionId, { expectedVersion: 1 })).toEqual({ connectionId: first.connectionId, revoked: true })
    const row = [...f.table.values()][0]
    expect(row).toMatchObject({ status: 'revoked', material_encrypted: null })
    expect((await f.runtime.list(actor)).connections).toEqual([])
    await rejected(f.runtime.revoke(actor, first.connectionId, { expectedVersion: 1 }), 'NOT_FOUND')
  })
  it('malformed input is refused before the port writes anything', async () => {
    const f = fixture()
    for (const bad of [
      saved({ name: '' }), saved({ name: ' padded' }), saved({ name: 'x'.repeat(65) }),
      saved({ appType: 'APP/BAD' }), saved({ organizationId: '' }),
      saved({ material: { ...material(), appKey: ' padded' } }),
      saved({ material: { ...material(), userId: 'x'.repeat(129) } }),
      saved({ material: { ...material(), systemToken: '' } }),
    ]) await rejected(f.runtime.save(actor, bad), 'INPUT')
    expect(f.table.size).toBe(0)
  })
  // R-107 revision (2026-12-04): the organization is optional. Omitted = no key in, SQL NULL stored, no key out; never ''
  // and never a default organization. A present value is still an id, so null/''/blank/padded/over-long stays INPUT.
  it('saves a connection without an organization as NULL and returns it without the key; replace keeps it omitted', async () => {
    const f = fixture()
    const { organizationId: _organizationId, ...withoutOrganization } = saved()
    for (const organizationId of [null, '', '   ', ' synthetic-org', 'x'.repeat(129), undefined]) {
      await rejected(f.runtime.save(actor, { ...withoutOrganization, organizationId }), 'INPUT')
    }
    expect(f.transactions).toBe(0)
    const summary = await f.runtime.save(actor, withoutOrganization)
    expect(Object.hasOwn(summary, 'organizationId')).toBe(false)
    expect(summary).toMatchObject({ name: '备料测试应用', appType: 'APP_SYNTHETIC01', version: 1 })
    expect([...f.table.values()][0].organization_id).toBeNull()
    const listed = (await f.runtime.list(actor)).connections
    expect(listed).toEqual([summary])
    const next = await f.runtime.replace(actor, summary.connectionId, { expectedVersion: 1, material: material() })
    expect(next).toEqual({ ...summary, version: 2 })
    expect([...f.table.values()][0].organization_id).toBeNull()
  })
  it('a stored row whose organization is present but not an id is UNAVAILABLE (only NULL means omitted)', async () => {
    for (const organization_id of ['', ' padded', undefined]) {
      const f = fixture()
      const made = await f.runtime.save(actor, saved())
      const row = f.table.get(made.connectionId)!
      if (organization_id === undefined) delete row.organization_id
      else row.organization_id = organization_id
      await rejected(f.runtime.list(actor), 'UNAVAILABLE')
    }
  })
})

describe('YiDa saved connections — host resolver (inside an authorized transaction)', () => {
  const security = { encrypt: async (value: string) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
    decrypt: async (value: string) => Buffer.from(value.slice(4), 'base64').toString('utf8') }
  function row(overrides: Row = {}) {
    const envelope = { purpose: 'yida-saved-connection', schemaVersion: 1, connectionId, tenantId: actor.tenantId,
      appType: 'APP_SYNTHETIC01', version: 1, material: material() }
    return { connection_id: connectionId, tenant_id: actor.tenantId, name: 'A', app_type: 'APP_SYNTHETIC01',
      organization_id: 'synthetic-org', app_key_hint: 'sy***89', executor_hint: 'sy***01', version: 1, status: 'active',
      material_encrypted: `enc:${Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64')}`, ...overrides }
  }
  const trx = (rows: Row[]): Queryable => ({ query: vi.fn(async () => ({ rows, rowCount: rows.length })) } as unknown as Queryable)
  it('returns the decrypted material for the tenant’s active connection', async () => {
    const resolved = await createYidaSavedConnectionResolver(security)(trx([row()]), actor.tenantId, connectionId)
    expect(resolved).toEqual({ connectionId, appType: 'APP_SYNTHETIC01', organizationId: 'synthetic-org', version: 1, material: material() })
  })
  it('a connection saved without an organization resolves without the key (never undefined, null or a default)', async () => {
    const resolved = await createYidaSavedConnectionResolver(security)(trx([row({ organization_id: null })]), actor.tenantId, connectionId)
    expect(resolved).toEqual({ connectionId, appType: 'APP_SYNTHETIC01', version: 1, material: material() })
    expect(Object.hasOwn(resolved!, 'organizationId')).toBe(false)
    await expect(createYidaSavedConnectionResolver(security)(trx([row({ organization_id: '' })]), actor.tenantId, connectionId))
      .rejects.toMatchObject({ code: 'YIDA_SAVED_CONNECTION_UNAVAILABLE' })
  })
  it('null for another tenant’s, a revoked and an unknown connection', async () => {
    const resolve = createYidaSavedConnectionResolver(security)
    expect(await resolve(trx([]), actor.tenantId, connectionId)).toBeNull()
    expect(await resolve(trx([row({ status: 'revoked', material_encrypted: null })]), actor.tenantId, connectionId)).toBeNull()
  })
  it('an envelope bound to another row, app or version is UNAVAILABLE, never a wrong material', async () => {
    const resolve = createYidaSavedConnectionResolver(security)
    for (const overrides of [{ app_type: 'APP_OTHER' }, { version: 2 }, { tenant_id: 'synthetic-other-tenant' }]) {
      await expect(resolve(trx([row(overrides)]), actor.tenantId, connectionId)).rejects.toMatchObject({ code: 'YIDA_SAVED_CONNECTION_UNAVAILABLE' })
    }
  })
})

describe('YiDa saved connections — HTTP contract (actual router, fake ports)', () => {
  const summary = { connectionId, name: '备料测试应用', appType: 'APP_SYNTHETIC01', organizationId: 'synthetic-org',
    appKeyHint: 'sy***89', executorHint: 'sy***01', version: 1 }
  function port(options: { enabled?: boolean; result?: unknown } = {}) {
    const calls: Array<{ method: string; args: unknown[] }> = []
    const value: YidaSavedConnectionHttpPort = {
      enabled: () => options.enabled ?? true,
      async list(owner) { calls.push({ method: 'list', args: [owner] }); return { connections: [summary] } },
      async save(owner, input) { calls.push({ method: 'save', args: [owner, input] }); return summary },
      async replace(owner, id, input) { calls.push({ method: 'replace', args: [owner, id, input] }); return { ...summary, version: 2 } },
      async revoke(owner, id, input) { calls.push({ method: 'revoke', args: [owner, id, input] }); return { connectionId: id, revoked: true } },
    }
    return { value, calls }
  }
  const probe: YidaConnectionTestHttpPort = { async test() { return {} }, connectionTestEnabled: () => true,
    formFieldsReadEnabled: () => true, savedConnectionsEnabled: () => true }
  const init: YidaInitializationHttpPort = { async status() { return { commandId, status: 'ready', draft: null, canSend: false,
    tokenIssued: false, externalWriteAttempted: false } }, async initialize() { return {} } }
  async function dispatch(method: string, url: string, payload: unknown, saved?: YidaSavedConnectionHttpPort,
    options: { probe?: YidaConnectionTestHttpPort; init?: YidaInitializationHttpPort } = {}) {
    const req = Object.assign(new EventEmitter(), { method, url, originalUrl: PREFIX + url, headers: {}, query: {},
      body: payload, user: { id: actor.actorId }, authenticatedTenantId: actor.tenantId, aborted: false })
    let status = 0
    const router = createIntegrationYidaOwnerRouter({ sendEnabled: () => false } as unknown as YidaOwnerHttpPort,
      options.init ?? init, options.probe ?? probe, undefined, undefined, saved)
    const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, setHeader() {},
      status(value: number) { status = value; return this }, json(_body: unknown) {} })
    const result = await new Promise<unknown>((resolve, reject) => {
      res.json = (sent: unknown) => { res.writableEnded = true; resolve(sent) }
      yidaOwnerNoStoreMiddleware(req as unknown as Request, res as unknown as Response, () => {
        router(req as unknown as Request, res as unknown as Response, reject)
      })
    })
    await Promise.resolve()
    return { status, result }
  }
  it('lists, saves, replaces and revokes through closed bodies and DTOs', async () => {
    const f = port()
    expect(await dispatch('GET', '/connections', undefined, f.value)).toEqual({ status: 200, result: { ok: true, data: { connections: [summary] } } })
    const body = { name: '备料测试应用', appType: 'APP_SYNTHETIC01', organizationId: 'synthetic-org', material: material() }
    expect((await dispatch('POST', '/connections', body, f.value)).status).toBe(201)
    expect(f.calls[1]).toEqual({ method: 'save', args: [actor, body] })
    expect((await dispatch('POST', `/connections/${connectionId}/replace`, { expectedVersion: 1, material: material() }, f.value)).status).toBe(200)
    expect(f.calls[2]).toEqual({ method: 'replace', args: [actor, connectionId, { expectedVersion: 1, material: material() }] })
    expect(await dispatch('POST', `/connections/${connectionId}/revoke`, { expectedVersion: 1 }, f.value))
      .toEqual({ status: 200, result: { ok: true, data: { connectionId, revoked: true } } })
  })
  it('permits explicit add-connection candidates with a form only when all three capabilities are enabled', async () => {
    const f = port()
    const { appKey, appSecret, systemToken, userId } = material()
    const body = { commandId, mode: 'candidate', purpose: 'add-connection', material: { appKey, appSecret },
      form: { appType: summary.appType, formUuid: 'FORM-SYNTHETIC', systemToken, userId } }
    const data = { commandId, mode: 'candidate', outcome: 'ok', tokenIssued: true, tokenRetained: false,
      externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: [
        { fieldId: 'textField_one', label: '项目', componentName: 'TextField', parentId: null },
      ] } }
    const test = vi.fn(async () => data)
    const post = (payload: unknown, overrides: Partial<YidaConnectionTestHttpPort> = {}, enabled = true) =>
      dispatch('POST', '/initialization/connection-test', payload, enabled ? f.value : port({ enabled: false }).value,
        { probe: { ...probe, test, ...overrides } })
    const { form: _form, ...missingForm } = body
    for (const invalid of [missingForm, { ...body, purpose: 'replace' }, { ...body, purpose: null },
      { ...body, form: { ...body.form, tenantId: 'other' } }, { ...body, connectionId },
      { commandId, mode: 'saved', connectionId, purpose: body.purpose, form: { appType: summary.appType, formUuid: body.form.formUuid } }]) {
      expect((await post(invalid)).status).toBe(400)
    }
    expect((await post(body, { formFieldsReadEnabled: () => false })).status).toBe(400)
    expect((await post(body, { savedConnectionsEnabled: () => false })).status).toBe(400)
    expect((await post(body, {}, false)).status).toBe(400)
    expect((await post(body, { connectionTestEnabled: () => false })).status).toBe(403)
    expect(test).not.toHaveBeenCalled()
    expect(await post(body)).toEqual({ status: 200, result: { ok: true, data } })
    expect(test).toHaveBeenCalledWith(actor, body, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(f.calls).toHaveLength(0)
  })
  it('accepts only explicit confirmation for the initialized command and returns a masked connection', async () => {
    const f = port()
    const body = { commandId, name: summary.name, confirm: true }
    const calls: unknown[] = []
    const from: YidaInitializationHttpPort = { ...init, async createConnectionFromInitialized(owner, input, options) {
      calls.push([owner, input, options.signal.aborted])
      return summary
    } }
    const post = (payload: unknown, source = from) =>
      dispatch('POST', '/connections/from-initialized', payload, f.value, { init: source })
    for (const invalid of [{ commandId, name: summary.name }, { ...body, confirm: false }, { ...body, confirm: 'true' },
      { ...body, name: ' ' }, { ...body, commandId: 'other' }, { ...body, material: material() },
      { ...body, appType: summary.appType }, { ...body, targetRef: connectionId }, { ...body, tenantId: actor.tenantId }]) {
      expect((await post(invalid)).status).toBe(400)
    }
    expect(calls).toEqual([])
    expect(await post(body)).toEqual({ status: 200, result: { ok: true, data: summary } })
    expect(calls).toEqual([[actor, body, false]])
    expect(f.calls).toEqual([])
    for (const source of [init, { ...init, async createConnectionFromInitialized() { return { ...summary, material: material() } } }]) {
      expect(await post(body, source)).toEqual({ status: 503, result: { ok: false, error: { code: 'YIDA_OWNER_HTTP_UNAVAILABLE' } } })
    }
  })
  it('every path is the generic 404 while the switch is off', async () => {
    for (const [method, url] of [['GET', '/connections'], ['POST', '/connections'],
      ['POST', '/connections/from-initialized'],
      ['POST', `/connections/${connectionId}/replace`], ['POST', `/connections/${connectionId}/revoke`]] as const) {
      expect(await dispatch(method, url, {}, port({ enabled: false }).value)).toEqual({ status: 404, result: { ok: false, error: { code: 'NOT_FOUND' } } })
    }
  })
  it.each([
    ['extra key', { name: 'A', appType: 'APP_X', organizationId: 'org', material: material(), appSecretHint: 'x' }],
    ['missing material', { name: 'A', appType: 'APP_X', organizationId: 'org' }],
    ['padded secret', { name: 'A', appType: 'APP_X', organizationId: 'org', material: { ...material(), appSecret: ' x' } }],
  ])('refuses %s with 400 before the port', async (_label, body) => {
    const f = port()
    expect(await dispatch('POST', '/connections', body, f.value)).toEqual({ status: 400, result: { ok: false, error: { code: 'YIDA_OWNER_HTTP_INPUT' } } })
    expect(f.calls).toHaveLength(0)
  })
  it('R-107: saves and lists a connection without an organization; a present null, blank or padded value is refused', async () => {
    const { organizationId: _organizationId, ...withoutOrganization } = summary
    const other = { ...summary, connectionId: missingId, name: '备料第二应用' }
    const f = port()
    f.value.list = async () => ({ connections: [withoutOrganization, other] })
    f.value.save = async (owner, input) => { f.calls.push({ method: 'save', args: [owner, input] }); return withoutOrganization }
    expect(await dispatch('GET', '/connections', undefined, f.value))
      .toEqual({ status: 200, result: { ok: true, data: { connections: [withoutOrganization, other] } } })
    const body = { name: '备料测试应用', appType: 'APP_SYNTHETIC01', material: material() }
    for (const organizationId of [null, '', '  ', ' padded', 'x'.repeat(129)]) {
      expect((await dispatch('POST', '/connections', { ...body, organizationId }, f.value)).status).toBe(400)
    }
    expect(f.calls).toHaveLength(0)
    expect(await dispatch('POST', '/connections', body, f.value))
      .toEqual({ status: 201, result: { ok: true, data: withoutOrganization } })
    expect(f.calls).toEqual([{ method: 'save', args: [actor, body] }])
    expect(Object.hasOwn(f.calls[0].args[1] as object, 'organizationId')).toBe(false)
    for (const organizationId of [null, '', ' padded']) {
      f.value.list = async () => ({ connections: [{ ...summary, organizationId }] })
      expect((await dispatch('GET', '/connections', undefined, f.value)).status).toBe(503)
    }
  })
  it('a material echo in a reply is refused as UNAVAILABLE', async () => {
    const f = port()
    f.value.save = async () => ({ ...summary, appSecret: 'synthetic-app-secret' })
    expect(await dispatch('POST', '/connections', { name: 'A', appType: 'APP_X', organizationId: 'org', material: material() }, f.value))
      .toEqual({ status: 503, result: { ok: false, error: { code: 'YIDA_OWNER_HTTP_UNAVAILABLE' } } })
  })
})
