import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import type { YidaInitializationDatabase } from '../../src/integration/yida-initialization-bootstrap'
import { captureYidaSetupDraftContent, createYidaSetupDraftRuntime, YIDA_SETUP_DRAFT_MAX_AGE_DAYS } from '../../src/integration/yida-setup-draft-runtime'
import { createIntegrationYidaOwnerRouter, yidaOwnerNoStoreMiddleware,
  type YidaConnectionTestHttpPort, type YidaInitializationHttpPort, type YidaOwnerHttpPort,
  type YidaSetupDraftHttpPort } from '../../src/routes/integration-yida-owner'
import { YIDA_OWNER_HTTP_PREFIX as PREFIX } from '../../src/integration/yida-owner-http-observation'
import { YIDA_SUBJECT_ENSURE, YIDA_SUBJECT_SHARE } from '../utils/yida-subject-version'

// Issue #7066 「填写过程中刷新后继续」: setup drafts. CONTROL/QUERY CONTRACT ONLY: a synthetic query model, a reversible
// synthetic encryption and the actual Express router with fake ports. No PostgreSQL, socket or real credential.
type Row = Record<string, unknown>
const actor = Object.freeze({ actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null })
const commandId = '00000000-0000-4000-8000-000000000001'
const oldCommandId = '00000000-0000-4000-8000-000000000002'
const connectionId = '00000000-0000-4000-8000-0000000000c1'
const content = (overrides: Row = {}) => ({
  appType: 'APP_SYNTHETIC01', formUuid: 'FORM-SYNTHETIC02', organizationId: 'synthetic-org', connectionId: '',
  mappingRows: [{ source: 'projectNo', target: 'textField_synth01', control: 'text', optionsText: '', yidaRequired: true },
    { source: 'unit', target: 'selectField_synth02', control: 'select', optionsText: '件\n套', yidaRequired: false }],
  rowsText: '[{"projectNo":"SYN-P1","componentCode":"SYN-001","quantity":2}]', allocationMode: 'equal_integer',
  allocationProjectsText: 'SYN-P1\nSYN-P2', reviewRef: 'REVIEW-SYN-1', ...overrides,
})
const key = (row: Row) => `${row.tenant_id}|${row.owner_id}|${row.command_id}`

function fixture(options: { member?: boolean; enablement?: unknown; allowed?: boolean; initialized?: boolean; owner?: string; activeConnections?: string[]; now?: number } = {}) {
  let enablement: unknown = Object.hasOwn(options, 'enablement') ? options.enablement : 'true'
  let allowed = options.allowed ?? true
  let initialized = options.initialized ?? false
  let owner = options.owner ?? actor.actorId
  const active = new Set(options.activeConnections ?? [])
  const table = new Map<string, Row>()
  let lastVersion = 0
  let transactions = 0, clock = 1000
  const sql: string[] = []
  const query: Queryable['query'] = vi.fn(async (text: string, params?: unknown[]) => {
    sql.push(text)
    let rows: Row[] = []
    if (text.includes('transaction_isolation')) rows = [{ isolation: 'read committed' }]
    else if (text === YIDA_SUBJECT_ENSURE) rows = []
    else if (text.includes('pg_advisory_xact_lock')) rows = []
    else if (text.includes('MAX(result_version)')) {
      expect(params).toEqual([actor.tenantId, owner])
      rows = [{ last_version: lastVersion }]
    } else if (text.startsWith('INSERT INTO integration_yida_config_actions')) {
      lastVersion = Math.max(lastVersion, Number(params?.[7]))
      rows = [{ id: params?.[0] }]
    }
    else if (text === YIDA_SUBJECT_SHARE) rows = [{ subject_id: params?.[0], version: '1' }]
    else if (text.includes('pg_current_xact_id')) rows = [{ xid: 'synthetic-stable-xid' }]
    else if (/FROM user_roles\b/u.test(text)) rows = allowed ? [{ role_id: options.member ? 'yida_members' : 'admin' }] : []
    else if (/FROM role_permissions\b/u.test(text)) rows = options.member ? [{ role_id: 'yida_members', permission_code: 'admin:yida-operate' }] : []
    else if (/FROM user_permissions\b/u.test(text)) rows = []
    else if (/FROM users\b/u.test(text)) rows = [{ id: params?.[0], role: allowed ? 'admin' : 'user', is_active: true,
      activation_status: 'activated', permissions: [] }]
    else if (/FROM user_orgs\b/u.test(text)) rows = [{ user_id: params?.[0], org_id: params?.[1], is_active: true }]
    else if (/FROM user_namespace_admissions\b/u.test(text)) rows = []
    else if (text.includes('FROM integration_yida_initialization_anchor')) rows = [{ slot: 1, command_id: commandId, owner_id: owner, tenant_id: actor.tenantId, workspace_id: null }]
    else if (text.includes('FROM integration_yida_initializations')) rows = initialized ? [{ command_id: commandId }] : []
    else if (text.includes('FROM integration_yida_saved_connections')) rows = active.has(params?.[0] as string) && params?.[1] === actor.tenantId ? [{ connection_id: params?.[0] }] : []
    else if (text.includes('DELETE FROM integration_yida_setup_drafts') && text.includes('updated_at <')) {
      for (const [k, row] of table) if (row.tenant_id === params?.[0] && (row.updated_ms as number) < (params?.[1] as number)) table.delete(k)
    } else if (text.includes('DELETE FROM integration_yida_setup_drafts') && text.includes('command_id<>$3')) {
      for (const [k, row] of table) if (row.tenant_id === params?.[0] && row.owner_id === params?.[1] && (row.command_id !== params?.[2] || params?.[3] === true)) table.delete(k)
    } else if (text.includes('DELETE FROM integration_yida_setup_drafts')) {
      const id = `${params?.[0]}|${params?.[1]}|${params?.[2]}`, row = table.get(id)
      if (row && row.version === params?.[3] && text.includes('version=$4') && table.delete(id)) rows = [{ version: row.version }]
    } else if (text.includes('INSERT INTO integration_yida_setup_drafts')) {
      const row = { tenant_id: params?.[0], owner_id: params?.[1], command_id: params?.[2], version: params?.[3], payload_encrypted: params?.[4],
        updated_at: new Date(clock).toISOString(), updated_ms: clock }
      if (table.has(key(row))) rows = []
      else { table.set(key(row), row); rows = [{ version: row.version, updated_at: new Date(clock) }] }
    } else if (text.includes('UPDATE integration_yida_setup_drafts')) {
      const row = table.get(`${params?.[0]}|${params?.[1]}|${params?.[2]}`)
      if (row && row.version === params?.[5]) {
        Object.assign(row, { version: params?.[3], payload_encrypted: params?.[4], updated_at: new Date(clock).toISOString(), updated_ms: clock })
        rows = [{ version: row.version, updated_at: new Date(clock) }]
      }
    } else if (text.includes('FROM integration_yida_setup_drafts')) {
      const row = table.get(`${params?.[0]}|${params?.[1]}|${params?.[2]}`)
      rows = row ? [{ ...row }] : []
    } else throw new Error('Unexpected synthetic query')
    return { rows, rowCount: rows.length }
  })
  const database: YidaInitializationDatabase = { async transaction<T>(work: (trx: Queryable) => Promise<T>) {
    transactions++
    return work({ query })
  } }
  const security = { encrypt: vi.fn(async (value: string) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`),
    decrypt: vi.fn(async (value: string) => Buffer.from(value.slice(4), 'base64').toString('utf8')) }
  const runtime = createYidaSetupDraftRuntime({ database, security, readEnablement: () => enablement, now: () => options.now ?? clock })
  return { runtime, security, sql, table, active, query,
    get transactions() { return transactions }, set enablement(value: unknown) { enablement = value },
    set allowed(value: boolean) { allowed = value }, set initialized(value: boolean) { initialized = value },
    set owner(value: string) { owner = value }, set clock(value: number) { clock = value } }
}
const rejected = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code: `YIDA_SETUP_DRAFT_${code}` })
const write = (f: ReturnType<typeof fixture>, expectedVersion: number, overrides: Row = {}, who: unknown = actor) =>
  f.runtime.write(who, { commandId, expectedVersion, content: content(overrides) })

describe('YiDa setup drafts — runtime', () => {
  it.each([undefined, 'false', 'TRUE', ' true', '1', true])('switch %j: DISABLED before any transaction', async value => {
    const f = fixture({ enablement: value })
    await rejected(f.runtime.read(actor), 'DISABLED')
    await rejected(write(f, 0), 'DISABLED')
    await rejected(f.runtime.discard(actor, { commandId, expectedVersion: 1 }), 'DISABLED')
    expect(f.transactions).toBe(0)
    expect(f.runtime.enabled()).toBe(false)
  })
  it('saves a half-finished form before any test or mapping, and reads it back', async () => {
    const f = fixture()
    const empty = content({ appType: 'APP_SYN', formUuid: '', organizationId: '', mappingRows: [], rowsText: '', allocationMode: 'original',
      allocationProjectsText: '', reviewRef: '' })
    const saved = await f.runtime.write(actor, { commandId, expectedVersion: 0, content: empty })
    expect(saved.commandId).toBe(commandId)
    expect(saved.version).toBeGreaterThan(1)
    expect(saved.version).toBeLessThan(2147483647)
    const view = await f.runtime.read(actor)
    expect(view.draft).toMatchObject({ version: saved.version, connectionDropped: false, content: empty })
  })
  it('restores mapping, controls, options, preview rows and allocation exactly; version increments per save', async () => {
    const f = fixture()
    const first = await write(f, 0)
    f.clock = 2000
    const second = await write(f, first.version, { reviewRef: 'REVIEW-SYN-2' })
    expect(second.version).toBe(first.version + 1)
    expect((await f.runtime.read(actor)).draft).toMatchObject({ version: second.version, content: content({ reviewRef: 'REVIEW-SYN-2' }) })
  })
  it('round-trips multiSelect on priority without allowing arbitrary mixed-case controls', async () => {
    const f = fixture()
    const row = { source: 'priority', target: 'priorityField', control: 'multiSelect', optionsText: 'normal\nrush', yidaRequired: false }
    await rejected(write(f, 0, { mappingRows: [{ ...row, control: 'multiSelectExtra' }] }), 'INPUT')
    await write(f, 0, { mappingRows: [row] })
    expect((await f.runtime.read(actor)).draft?.content.mappingRows).toEqual([row])
  })
  it('restores raw choices alongside legacy rows and rejects extra selection data', async () => {
    const f = fixture()
    const raw = { ...content().mappingRows[1], control: 'multiSelect', optionsText: '', selection: { mode: 'raw' } }
    const mappingRows = [content().mappingRows[0], raw]
    await write(f, 0, { mappingRows })
    expect((await f.runtime.read(actor)).draft?.content.mappingRows).toEqual(mappingRows)
    for (const patch of [{ control: 'text' }, { selection: { mode: 'raw', values: [] } }, { selection: { mode: 'other' } }]) {
      expect(() => captureYidaSetupDraftContent(content({ mappingRows: [{ ...raw, ...patch }] }))).toThrow()
    }
  })
  it('uses the fixed owner for draft storage and sealing and the operator for live checks', async () => {
    const operator = { ...actor, actorId: 'synthetic-operator' }
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      const f = fixture({ member: true })
      const saved = await write(f, 0, {}, operator)
      expect(vi.mocked(f.query).mock.calls.filter(([sql]) => sql.includes('FOR SHARE')).slice(0, 2)).toEqual([
        [YIDA_SUBJECT_SHARE, [operator.actorId]], [expect.stringContaining('FROM user_roles'), [operator.actorId]],
      ])
      expect([...f.table.values()]).toMatchObject([{ owner_id: actor.actorId }])
      expect(JSON.parse(f.security.encrypt.mock.calls[0][0]).ownerId).toBe(actor.actorId)
      expect((await f.runtime.read(operator)).draft?.content).toEqual(content())
      await f.runtime.discard(operator, { commandId, expectedVersion: saved.version })
      expect(f.table.size).toBe(0)
      const events = vi.mocked(f.query).mock.calls.filter(([sql]) => sql.includes('INSERT INTO integration_yida_config_actions'))
      expect(events.map(([, params]) => params)).toEqual(['save_setup_draft', 'discard_setup_draft'].map(action => [
        expect.any(String), actor.tenantId, actor.actorId, operator.actorId, action, null, null, saved.version, null, 'committed', null,
      ]))
      expect(vi.mocked(f.query).mock.calls.filter(([sql]) => sql.includes('FROM users')).map(([, params]) => params))
        .toEqual([[operator.actorId], [operator.actorId], [operator.actorId]])
    } finally { vi.unstubAllEnvs() }
  })
  it('the stored row is one sealed envelope bound to tenant, owner, command and version (no plaintext column)', async () => {
    const f = fixture()
    const saved = await write(f, 0)
    const row = [...f.table.values()][0]
    expect(String(row.payload_encrypted)).toMatch(/^enc:/u)
    expect(JSON.stringify(row)).not.toContain('REVIEW-SYN-1')
    const envelope = JSON.parse(Buffer.from(String(row.payload_encrypted).slice(4), 'base64').toString('utf8'))
    expect(envelope).toMatchObject({ purpose: 'yida-setup-draft', schemaVersion: 1, tenantId: actor.tenantId, ownerId: actor.actorId, commandId, version: saved.version })
    // A row whose envelope binding differs (here: the version) is never decrypted into a draft.
    row.version = saved.version + 1
    await rejected(f.runtime.read(actor), 'UNAVAILABLE')
  })
  it('has no key that could carry a credential or a token: such a body is INPUT before any transaction', async () => {
    const f = fixture()
    for (const extra of [{ appKey: 'x' }, { appSecret: 'x' }, { systemToken: 'x' }, { userId: 'x' }, { accessToken: 'x' }, { material: {} }]) {
      await rejected(f.runtime.write(actor, { commandId, expectedVersion: 0, content: { ...content(), ...extra } }), 'INPUT')
    }
    await rejected(f.runtime.write(actor, { commandId, expectedVersion: 0, content: content({ mappingRows: [{ ...content().mappingRows[0], appSecret: 'x' }] }) }), 'INPUT')
    expect(f.transactions).toBe(0)
    expect(() => captureYidaSetupDraftContent(content({ connectionId: 'not-a-uuid' }))).toThrow()
    expect(() => captureYidaSetupDraftContent(content({ rowsText: 'x'.repeat(128 * 1024 + 1) }))).toThrow()
    expect(() => captureYidaSetupDraftContent(content({ formUuid: 'FORM\u0000' }))).toThrow()
  })
  // R-107 revision (2026-12-04): the organization is optional. A draft may hold '' (typed nothing) or no organizationId key
  // at all; both write and read back exactly as given. The content stays a closed set; a present value is still checked.
  it('a draft without an organization ("" or no key) writes and reads back exactly; any other key is still INPUT', async () => {
    const { organizationId: _organizationId, ...withoutOrganization } = content()
    const f = fixture()
    const first = await f.runtime.write(actor, { commandId, expectedVersion: 0, content: withoutOrganization })
    const view = await f.runtime.read(actor)
    expect(view.draft?.content).toEqual(withoutOrganization)
    expect(Object.hasOwn(view.draft!.content, 'organizationId')).toBe(false)
    const second = await write(f, first.version, { organizationId: '' })
    expect((await f.runtime.read(actor)).draft).toMatchObject({ version: first.version + 1, content: content({ organizationId: '' }) })
    const before = f.transactions
    for (const bad of [{ ...withoutOrganization, organisationId: '' }, { ...content(), organizationId: null },
      { ...content(), organizationId: 'x'.repeat(129) }, { ...content(), organizationId: 'ORG\u0000' }]) {
      await rejected(f.runtime.write(actor, { commandId, expectedVersion: second.version, content: bad }), 'INPUT')
    }
    expect(f.transactions).toBe(before)
  })
  it('isolation: another admin, a non-admin and another tenant are DENIED and read nothing', async () => {
    const f = fixture()
    const first = await write(f, 0)
    await rejected(f.runtime.read({ ...actor, actorId: 'synthetic-second-admin' }), 'DENIED')
    await rejected(f.runtime.read({ ...actor, tenantId: 'synthetic-other-tenant' }), 'DENIED')
    f.allowed = false
    await rejected(f.runtime.read(actor), 'DENIED')
    await rejected(write(f, first.version), 'DENIED')
    // The slot changed hands: the former owner's draft is unreadable, and the new owner sees none.
    f.allowed = true; f.owner = 'synthetic-new-owner'
    await rejected(f.runtime.read(actor), 'DENIED')
    expect((await f.runtime.read({ ...actor, actorId: 'synthetic-new-owner' })).draft).toBeNull()
  })
  it('another window saved first: CONFLICT, nothing overwritten', async () => {
    const f = fixture()
    const first = await write(f, 0)
    await write(f, first.version, { reviewRef: 'FROM-WINDOW-A' })
    await rejected(write(f, first.version, { reviewRef: 'FROM-WINDOW-B' }), 'CONFLICT')
    await rejected(write(f, 0), 'CONFLICT')
    expect((await f.runtime.read(actor)).draft?.content.reviewRef).toBe('FROM-WINDOW-A')
  })
  it('a draft for another command, or for a slot already saved and enabled, is refused; a saved slot keeps no draft', async () => {
    const f = fixture()
    await rejected(f.runtime.write(actor, { commandId: oldCommandId, expectedVersion: 0, content: content() }), 'CONFLICT')
    const first = await write(f, 0)
    f.initialized = true
    await rejected(write(f, first.version), 'CONFLICT')
    expect(await f.runtime.read(actor)).toEqual({ commandId, draft: null })
    expect(f.table.size).toBe(0)
  })
  it('a stale discard conflicts and leaves the newer save intact', async () => {
    const f = fixture()
    const first = await write(f, 0)
    const second = await write(f, first.version, { reviewRef: 'NEWER' })
    await rejected(f.runtime.discard(actor, { commandId, expectedVersion: first.version }), 'CONFLICT')
    expect((await f.runtime.read(actor)).draft).toMatchObject({ version: second.version, content: { reviewRef: 'NEWER' } })
  })
  it('discard is idempotent, but a recreated draft rejects both writes and discards from the old window', async () => {
    const f = fixture()
    const first = await write(f, 0)
    const discard = () => f.runtime.discard(actor, { commandId, expectedVersion: first.version })
    expect(await discard()).toEqual({ commandId, discarded: true })
    expect(await discard()).toEqual({ commandId, discarded: true })
    expect((await f.runtime.read(actor)).draft).toBeNull()
    const fresh = await write(f, 0, { reviewRef: 'FRESH' })
    expect(fresh.version).not.toBe(first.version)
    await rejected(write(f, first.version, { reviewRef: 'STALE' }), 'CONFLICT')
    await rejected(discard(), 'CONFLICT')
    expect((await f.runtime.read(actor)).draft).toMatchObject({ version: fresh.version, content: { reviewRef: 'FRESH' } })
  })
  it('requires the observed version and the current command even for cleanup', async () => {
    const f = fixture()
    const saved = await write(f, 0)
    for (const initialized of [false, true]) {
      f.initialized = initialized
      await rejected(f.runtime.discard(actor, { commandId }), 'INPUT')
      await rejected(f.runtime.discard(actor, { commandId, expectedVersion: 0 }), 'INPUT')
      await rejected(f.runtime.discard(actor, { commandId: oldCommandId, expectedVersion: saved.version }), 'CONFLICT')
      expect(f.table.size).toBe(1)
    }
    await f.runtime.discard(actor, { commandId, expectedVersion: saved.version })
    expect(f.table.size).toBe(0)
  })
  it('only an active saved connection of this tenant is restored; otherwise it is dropped and flagged', async () => {
    const f = fixture({ activeConnections: [connectionId] })
    await write(f, 0, { connectionId })
    expect((await f.runtime.read(actor)).draft).toMatchObject({ connectionDropped: false, content: { connectionId } })
    f.active.delete(connectionId)
    expect((await f.runtime.read(actor)).draft).toMatchObject({ connectionDropped: true, content: { connectionId: '', formUuid: 'FORM-SYNTHETIC02' } })
  })
  it(`a draft untouched for ${YIDA_SETUP_DRAFT_MAX_AGE_DAYS} days is deleted on the next read`, async () => {
    const f = fixture()
    const expired = await write(f, 0)
    f.clock = 1000 + YIDA_SETUP_DRAFT_MAX_AGE_DAYS * 86400000 + 1
    expect((await f.runtime.read(actor)).draft).toBeNull()
    expect(f.table.size).toBe(0)
    await write(f, 0)
    await rejected(write(f, expired.version), 'CONFLICT')
  })
  it('never touches YiDa, a slot, an approval or a credential table', async () => {
    const f = fixture({ activeConnections: [connectionId] })
    const saved = await write(f, 0, { connectionId })
    await f.runtime.read(actor)
    await f.runtime.discard(actor, { commandId, expectedVersion: saved.version })
    const writes = f.sql.filter(text => text !== YIDA_SUBJECT_ENSURE && /^\s*(INSERT|UPDATE|DELETE|TRUNCATE)/iu.test(text))
    expect(writes.every(text => text.includes('integration_yida_setup_drafts') || text.startsWith('INSERT INTO integration_yida_config_actions'))).toBe(true)
    expect(f.sql.some(text => /material_encrypted|integration_yida_credential_materials|send_approvals/u.test(text))).toBe(false)
  })
})

describe('YiDa setup drafts — HTTP contract (actual router, fake ports)', () => {
  const view = { commandId, draft: { version: 3, updatedAt: '2026-12-04T09:00:00.000Z', connectionDropped: false, content: content() } }
  function port(options: { enabled?: boolean } = {}) {
    const calls: Array<{ method: string; args: unknown[] }> = []
    const value: YidaSetupDraftHttpPort = {
      enabled: () => options.enabled ?? true,
      async read(owner) { calls.push({ method: 'read', args: [owner] }); return view },
      async write(owner, input) { calls.push({ method: 'write', args: [owner, input] }); return { commandId, version: 4, updatedAt: '2026-12-04T09:00:01.000Z' } },
      async discard(owner, input) { calls.push({ method: 'discard', args: [owner, input] }); return { commandId, discarded: true } },
    }
    return { value, calls }
  }
  const probe: YidaConnectionTestHttpPort = { async test() { return {} }, connectionTestEnabled: () => true, formFieldsReadEnabled: () => true }
  const init: YidaInitializationHttpPort = { async status() { return { commandId, status: 'ready', draft: null, canSend: false,
    tokenIssued: false, externalWriteAttempted: false } }, async initialize() { return {} } }
  async function dispatch(method: string, url: string, payload: unknown, drafts?: YidaSetupDraftHttpPort,
    headers: Row = { 'x-metasheet-yida-setup-draft-version': '2' }) {
    const req = Object.assign(new EventEmitter(), { method, url, originalUrl: PREFIX + url, headers, query: {},
      body: payload, user: { id: actor.actorId }, authenticatedTenantId: actor.tenantId, aborted: false })
    let status = 0
    const router = createIntegrationYidaOwnerRouter({ sendEnabled: () => false } as unknown as YidaOwnerHttpPort,
      init, probe, undefined, undefined, undefined, drafts)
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
  it('reads, writes and discards through closed bodies and DTOs; the status shows the draft bit', async () => {
    const f = port()
    expect(await dispatch('GET', '/initialization/draft', undefined, f.value)).toEqual({ status: 200, result: { ok: true, data: view } })
    const body = { commandId, expectedVersion: 3, content: content() }
    expect(await dispatch('POST', '/initialization/draft', body, f.value))
      .toEqual({ status: 200, result: { ok: true, data: { commandId, version: 4, updatedAt: '2026-12-04T09:00:01.000Z' } } })
    expect(f.calls[1]).toEqual({ method: 'write', args: [actor, body] })
    const discard = { commandId, expectedVersion: 4 }
    expect(await dispatch('POST', '/initialization/draft/discard', discard, f.value))
      .toEqual({ status: 200, result: { ok: true, data: { commandId, discarded: true } } })
    expect(f.calls[2]).toEqual({ method: 'discard', args: [actor, discard] })
    expect((await dispatch('GET', '/initialization', undefined, f.value)).result).toMatchObject({ ok: true, data: { setupDraftsEnabled: true } })
  })
  it('reads and updates a legacy version 1 draft and refuses older discards', async () => {
    const f = fixture()
    const row = { tenant_id: actor.tenantId, owner_id: actor.actorId, command_id: commandId, version: 1, updated_at: new Date(1000), updated_ms: 1000,
      payload_encrypted: await f.security.encrypt(JSON.stringify({ purpose: 'yida-setup-draft', schemaVersion: 1,
        tenantId: actor.tenantId, ownerId: actor.actorId, commandId, version: 1, content: content() })) }
    f.table.set(key(row), row)
    expect((await f.runtime.read(actor)).draft?.version).toBe(1)
    expect((await write(f, 1)).version).toBe(2)
    const discard = (body: Row) => dispatch('POST', '/initialization/draft/discard', body, f.runtime)
    expect(await discard({ commandId, expectedVersion: 1 })).toEqual({ status: 409, result: { ok: false, error: { code: 'YIDA_SETUP_DRAFT_CONFLICT' } } })
    expect((await f.runtime.read(actor)).draft?.version).toBe(2)
    f.initialized = true
    expect((await discard({ commandId })).status).toBe(409)
    expect((await discard({ commandId, expectedVersion: 2 })).status).toBe(200)
  })
  it('asks old editors and unversioned draft requests to refresh before writing', async () => {
    const f = port()
    const path = '/initialization/draft'
    for (const reply of [
      await dispatch('POST', path, { commandId, content: content(), expectedVersion: 3 }, f.value, {}),
      await dispatch('POST', path, { commandId, content: content() }, f.value),
      await dispatch('POST', path + '/discard', { commandId }, f.value),
      await dispatch('POST', path + '/discard', { commandId, expectedVersion: 3 }, f.value, {}),
    ]) expect(reply).toEqual({ status: 409, result: { ok: false,
      error: { code: 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED', message: '请刷新页面后重试。' } } })
    expect(f.calls).toHaveLength(0)
  })
  it('every path is the generic 404 while the switch is off, and the status has no draft bit', async () => {
    for (const [method, url] of [['GET', '/initialization/draft'], ['POST', '/initialization/draft'], ['POST', '/initialization/draft/discard']] as const) {
      expect(await dispatch(method, url, {}, port({ enabled: false }).value)).toEqual({ status: 404, result: { ok: false, error: { code: 'NOT_FOUND' } } })
    }
    const status = await dispatch('GET', '/initialization', undefined, port({ enabled: false }).value)
    expect(Object.keys((status.result as { data: Row }).data)).not.toContain('setupDraftsEnabled')
  })
  it('refuses an extra body key with 400 before the port', async () => {
    const f = port()
    expect(await dispatch('POST', '/initialization/draft', { commandId, expectedVersion: 0, content: content(), material: {} }, f.value))
      .toEqual({ status: 400, result: { ok: false, error: { code: 'YIDA_OWNER_HTTP_INPUT' } } })
    expect(f.calls).toHaveLength(0)
  })
  it('rejects malformed discard versions and extra keys before the port', async () => {
    const f = port()
    for (const extra of [{ expectedVersion: 0 }, { expectedVersion: '1' }, { expectedVersion: 2147483648 }, { initialized: true }]) {
      expect(await dispatch('POST', '/initialization/draft/discard', { commandId, ...extra }, f.value))
        .toEqual({ status: 400, result: { ok: false, error: { code: 'YIDA_OWNER_HTTP_INPUT' } } })
    }
    expect(f.calls).toHaveLength(0)
  })
  it('a reply carrying a credential-shaped key is refused as UNAVAILABLE', async () => {
    const f = port()
    f.value.read = async () => ({ ...view, draft: { ...view.draft, content: { ...content(), appSecret: 'synthetic-app-secret' } } })
    expect(await dispatch('GET', '/initialization/draft', undefined, f.value))
      .toEqual({ status: 503, result: { ok: false, error: { code: 'YIDA_OWNER_HTTP_UNAVAILABLE' } } })
  })
})

describe('YiDa setup drafts and saved connections — host wiring', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const host = readFileSync(path.join(root, 'src/index.ts'), 'utf8')
  it('the owner router receives the saved-connection and setup-draft ports (otherwise both stay 404 with the switch ON)', () => {
    const mount = host.slice(host.indexOf('createIntegrationYidaOwnerRouter(this.yidaOwnerRuntime'))
    const call = mount.slice(0, mount.indexOf('))') + 2)
    expect(call).toContain('this.yidaSavedConnectionRuntime')
    expect(call).toContain('this.yidaSetupDraftRuntime')
    expect(call.indexOf('this.yidaSavedConnectionRuntime')).toBeLessThan(call.indexOf('this.yidaSetupDraftRuntime'))
    expect(host).toContain('readEnablement: () => process.env.INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED,')
  })
})
