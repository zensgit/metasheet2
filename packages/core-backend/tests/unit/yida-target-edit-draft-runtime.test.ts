import { EventEmitter } from 'node:events'
import type { Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import type { YidaSheetSourceDependencies } from '../../src/integration/yida-sheet-source'
import { createYidaTargetEditDraftRuntime, type YidaTargetEditDraftRuntime } from '../../src/integration/yida-target-edit-draft-runtime'
import { createIntegrationYidaOwnerRouter, type YidaOwnerHttpPort } from '../../src/routes/integration-yida-owner'

type Row = Record<string, unknown>
const actor = { actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null }
const targetRef = '00000000-0000-4000-8000-000000000002'
const connectionId = '00000000-0000-4000-8000-000000000003'
const targets = [{ slot: 2, targetRef, appType: 'APP_SYN', formUuid: 'FORM-SYN' }]
const mapped = { mode: 'map', entries: [{ from: '样例', values: ['甲', '乙'] }] }
const row = { fieldId: 'column', source: 'col1', target: 'choice', control: 'checkbox', optionsText: '甲\n乙',
  yidaRequired: true, selection: mapped }
const draft = { name: '合成目标', viewId: 'view', enabled: true, reviewRef: 'SYN', appType: 'APP_SYN',
  formUuid: 'FORM-SYN', connectionId, rows: [row], baseVersion: 0, registeredTargetRef: '' }
const list = { kind: 'list', sheetId: 'sheet' }
const save = { kind: 'save', sheetId: 'sheet', targetRef: '', expectedVersion: 0, draft }
const discard = { kind: 'discard', sheetId: 'sheet', targetRef: '', expectedVersion: 1 }
const rejected = (promise: Promise<unknown>, code: string) =>
  expect(promise).rejects.toMatchObject({ code: 'YIDA_SETUP_DRAFT_' + code, message: 'YIDA_SETUP_DRAFT_' + code })

function savedVersion(result: Awaited<ReturnType<YidaTargetEditDraftRuntime['execute']>>) {
  if (!('version' in result) || typeof result.version !== 'number') throw new Error('Expected a saved draft')
  return result.version
}

// A query model with synthetic authority rows, an adjustable clock and reversible synthetic encryption.
function fixture() {
  const state = { flag: 'true' as unknown, admin: true, initialized: true, owner: actor.actorId, tenant: actor.tenantId,
    project: true, connectionTenant: actor.tenantId, clock: 1000, transactions: 0 }
  const rights = { userId: actor.actorId, live: true, canRead: true, canExport: true, bounded: false }
  const sheet = {
    resolveAccess: async () => rights, resolveProjectSheet: async () => state.project ? { projectNo: 'SYN' } : null,
  } as unknown as YidaSheetSourceDependencies
  const table = new Map<string, Row>()
  const query: Queryable['query'] = async (sql, params = []) => {
    let rows: Row[] = []
    const key = JSON.stringify(params.slice(0, 4))
    const existing = table.get(key)
    if (sql.includes('transaction_isolation')) rows = [{ isolation: 'read committed' }]
    else if (sql.includes('pg_current_xact_id')) rows = [{ xid: 'synthetic-xid' }]
    else if (/FROM user_roles\b/u.test(sql)) rows = state.admin ? [{ role_id: 'admin' }] : []
    else if (/FROM (role_permissions|user_permissions|user_namespace_admissions)\b/u.test(sql)) rows = []
    else if (/FROM users\b/u.test(sql)) rows = [{ id: params[0], role: state.admin ? 'admin' : 'user', is_active: true,
      activation_status: 'activated', permissions: [] }]
    else if (/FROM user_orgs\b/u.test(sql)) rows = [{ user_id: params[0], org_id: params[1], is_active: true }]
    else if (sql.includes('FROM integration_yida_initialization_anchor')) {
      if (state.initialized && state.tenant === params[0] && state.owner === params[1]) rows = [{ command_id: targetRef }]
    } else if (sql.includes('FROM integration_yida_saved_connections')) {
      if (Array.isArray(params[0]) && params[0].includes(connectionId) && params[1] === state.connectionTenant && sql.includes("status='active'")) {
        rows = [{ connection_id: connectionId }]
      }
    } else if (sql.includes('updated_at <')) {
      for (const [k, record] of table) {
        if (record.tenant_id === params[0] && Number(record.updated_at) < Number(params[1])) table.delete(k)
      }
    } else if (sql.startsWith('INSERT INTO integration_yida_target_edit_drafts')) {
      if (!existing) {
        table.set(key, { tenant_id: params[0], owner_id: params[1], sheet_id: params[2], target_ref: params[3],
          version: params[4], payload_encrypted: params[5], updated_at: state.clock })
        rows = [{ version: params[4] }]
      }
    } else if (sql.startsWith('UPDATE integration_yida_target_edit_drafts')) {
      if (existing && existing.version === params[5]) {
        Object.assign(existing, { version: Number(params[5]) + 1, payload_encrypted: params[4], updated_at: state.clock })
        rows = [{ version: existing.version }]
      }
    } else if (sql.startsWith('DELETE FROM integration_yida_target_edit_drafts')) {
      if (existing && existing.version === params[4]) { table.delete(key); rows = [existing] }
    } else if (sql.includes('FROM integration_yida_target_edit_drafts')) {
      rows = [...table.values()].filter(r => r.tenant_id === params[0] && r.owner_id === params[1] && r.sheet_id === params[2])
    } else throw new Error('Unexpected synthetic query')
    return { rows, rowCount: rows.length }
  }
  const security = {
    encrypt: vi.fn(async (value: string) => 'enc:' + Buffer.from(value).toString('base64')),
    decrypt: vi.fn(async (value: string) => Buffer.from(value.slice(4), 'base64').toString('utf8')),
  }
  const runtime = createYidaTargetEditDraftRuntime({
    database: { transaction: work => { state.transactions++; return work({ query }) } }, security,
    readEnablement: () => state.flag, now: () => state.clock,
  })
  const run = (input: unknown) => runtime.execute({} as Request, actor, sheet, targets, input, new AbortController().signal)
  return { state, rights, security, run, table, runtime, sheet }
}

describe('YiDa target edit drafts', () => {
  it('restores incomplete, linked and versioned drafts scoped to the sheet and target', async () => {
    const f = fixture()
    const incomplete = { ...draft, formUuid: '', connectionId: '', rows: [] }
    const editing = { ...draft, baseVersion: 7, rows: [{ ...row, selection: { mode: 'fixed', values: [] } }] }
    const initial = savedVersion(await f.run({ ...save, draft: incomplete }))
    const linked = savedVersion(await f.run({ ...save, targetRef }))
    const other = savedVersion(await f.run({ ...save, sheetId: 'other', targetRef, draft: editing }))
    expect(await f.run(list)).toEqual({ drafts: [
      { targetRef: '', draft: incomplete, version: initial, connectionRevoked: false },
      { targetRef, draft, version: linked, connectionRevoked: false },
    ] })
    expect(await f.run({ ...list, sheetId: 'other' })).toEqual({ drafts: [
      { targetRef, draft: editing, version: other, connectionRevoked: false },
    ] })
    const registered = { ...draft, registeredTargetRef: targetRef }
    expect(await f.run({ ...save, expectedVersion: initial, draft: registered })).toEqual({ version: initial + 1 })
    expect(await f.run(list)).toMatchObject({ drafts: [{ draft: registered }, { draft }] })
    expect(JSON.stringify([...f.table.values()])).not.toContain(draft.name)
  })
  it('rechecks admin, initialized owner, tenant, project and read/export access on each operation', async () => {
    const f = fixture()
    const expectedVersion = savedVersion(await f.run(save))
    for (const condition of [{ admin: false }, { owner: 'other' }, { tenant: 'other' }, { initialized: false },
      { project: false }, { userId: 'other' }, { live: false }, { bounded: true }, { canRead: false }, { canExport: false }]) {
      const current = Object.keys(condition)[0] in f.state ? f.state : f.rights
      const original = { ...current }
      Object.assign(current, condition)
      for (const action of [list, { ...save, expectedVersion }, { ...discard, expectedVersion }]) await rejected(f.run(action), 'DENIED')
      Object.assign(current, original)
    }
    expect(f.security.decrypt).not.toHaveBeenCalled()
    expect(f.table.size).toBe(1)
  })
  it('does no work when switched off, even for truthy non-literal values', async () => {
    const f = fixture()
    for (const flag of [undefined, false, true, 'TRUE', ' true', '1', 'false']) {
      f.state.flag = flag
      for (const action of [list, save, discard]) await rejected(f.run(action), 'DISABLED')
    }
    expect(f.state.transactions).toBe(0)
  })
  it('rejects unknown keys at each depth and refuses oversized or malformed drafts', async () => {
    const f = fixture()
    for (const key of ['appKey', 'appSecret', 'systemToken', 'userId', 'token', 'fields', 'testResult', 'confirm', 'confirmRequired']) {
      await rejected(f.run({ ...save, draft: { ...draft, [key]: 'x' } }), 'INPUT')
    }
    const getter = vi.fn(() => 'x')
    const malformed = [
      { ...row, label: 'x' }, { ...row, selection: { ...mapped, extra: true } },
      { ...row, selection: { mode: 'map', entries: [{ ...mapped.entries[0], token: 'x' }] } },
      { ...row, selection: { mode: 'fixed', values: ['x'], entries: [] } },
      { ...row, selection: { mode: 'fixed', values: Object.assign([], { token: 'x' }) } },
      Object.defineProperty({ ...row }, 'source', { get: getter }),
    ]
    for (const rows of [...malformed.map(r => [r]), new Array(2), Array(65).fill(row),
      Array.from({ length: 20 }, (_, i) => ({ ...row, target: 'field' + i, optionsText: 'x'.repeat(4096) }))]) {
      await rejected(f.run({ ...save, draft: { ...draft, rows } }), 'INPUT')
    }
    await rejected(f.run({ ...save, token: 'x' }), 'INPUT')
    await rejected(f.run({ ...save, draft: { ...draft, baseVersion: 1 } }), 'INPUT')
    await rejected(f.run({ ...save, targetRef, draft: { ...draft, registeredTargetRef: targetRef } }), 'INPUT')
    expect(getter).not.toHaveBeenCalled()
    expect(f.state.transactions).toBe(0)
    await rejected(f.run({ ...save, targetRef: connectionId }), 'CONFLICT')
    await rejected(f.run({ ...save, draft: { ...draft, registeredTargetRef: connectionId } }), 'CONFLICT')
    expect(f.table.size).toBe(0)
  })
  it('checks the version on create, update and discard without overwriting a newer draft', async () => {
    const f = fixture()
    const attempts = await Promise.allSettled([f.run(save), f.run(save)])
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const winner = attempts.find(r => r.status === 'fulfilled')
    if (winner?.status !== 'fulfilled') throw new Error('Missing winner')
    const expectedVersion = savedVersion(winner.value)
    expect(expectedVersion).toBeGreaterThan(1)
    expect(expectedVersion).toBeLessThan(2 ** 30)
    await rejected(f.run(save), 'CONFLICT')
    expect(await f.run({ ...save, expectedVersion })).toEqual({ version: expectedVersion + 1 })
    await rejected(f.run({ ...save, expectedVersion }), 'CONFLICT')
    await rejected(f.run({ ...discard, expectedVersion }), 'CONFLICT')
    expect(await f.run({ ...discard, expectedVersion: expectedVersion + 1 })).toEqual({ discarded: true })
    expect(await f.run(list)).toEqual({ drafts: [] })
  })
  it.each(['save', 'discard'])('rejects a stale %s from a version-1 window after discard and recreation', async kind => {
    const f = fixture()
    // A legacy draft opened by window A before the rollout.
    const key = JSON.stringify([actor.tenantId, actor.actorId, list.sheetId, ''])
    const encrypted = await f.security.encrypt(JSON.stringify({ purpose: 'yida-target-edit-draft', schemaVersion: 1,
      tenantId: actor.tenantId, ownerId: actor.actorId, sheetId: list.sheetId, targetRef: '', version: 1, content: draft }))
    f.table.set(key, { tenant_id: actor.tenantId, owner_id: actor.actorId, sheet_id: list.sheetId,
      target_ref: '', version: 1, payload_encrypted: encrypted, updated_at: f.state.clock })
    expect(await f.run(list)).toMatchObject({ drafts: [{ version: 1, draft }] })
    await f.run(discard)
    const replacement = { ...draft, name: 'window B' }
    const version = savedVersion(await f.run({ ...save, draft: replacement }))
    await rejected(f.run(kind === 'save' ? { ...save, expectedVersion: 1 } : discard), 'CONFLICT')
    expect(await f.run(list)).toMatchObject({ drafts: [{ version, draft: replacement }] })
  })
  it('checks every envelope binding and translates foreign errors to a fixed code', async () => {
    const f = fixture()
    const version = savedVersion(await f.run(save))
    const stored = [...f.table.values()][0]
    expect(stored.version).toBe(version)
    const original = JSON.parse(await f.security.decrypt(String(stored.payload_encrypted)))
    expect(original).toMatchObject({ tenantId: actor.tenantId, ownerId: actor.actorId, sheetId: list.sheetId, targetRef: '', version })
    for (const key of ['purpose', 'schemaVersion', 'tenantId', 'ownerId', 'sheetId', 'targetRef', 'version', 'extra']) {
      stored.payload_encrypted = await f.security.encrypt(JSON.stringify({ ...original, [key]: 'other' }))
      await rejected(f.run(list), 'UNAVAILABLE')
    }
    stored.payload_encrypted = JSON.stringify(original)
    await rejected(f.run(list), 'UNAVAILABLE')
    f.security.encrypt.mockRejectedValueOnce(new Error('synthetic value'))
    await rejected(f.run({ ...save, expectedVersion: version }), 'UNAVAILABLE')
  })
  it('clears a revoked or foreign connection without losing the rest of the draft', async () => {
    const f = fixture()
    const version = savedVersion(await f.run(save))
    for (const tenant of ['', 'other']) {
      f.state.connectionTenant = tenant
      expect(await f.run(list)).toEqual({ drafts: [{ targetRef: '', version, connectionRevoked: true,
        draft: { ...draft, connectionId: '' } }] })
    }
  })
  it('expires only stale rows of this tenant, based on the last write', async () => {
    const f = fixture()
    const expectedVersion = savedVersion(await f.run(save))
    await f.run({ ...save, targetRef })
    f.table.set('other', { tenant_id: 'other', updated_at: 0 })
    f.state.clock += 30 * 86400000
    await f.run({ ...save, expectedVersion })
    f.state.clock++
    expect(await f.run(list)).toMatchObject({ drafts: [{ targetRef: '', version: expectedVersion + 1 }] })
    expect(f.table.size).toBe(2)
  })
})

describe('YiDa target edit draft HTTP contract', () => {
  function http() {
    const f = fixture()
    const loadTargets = vi.fn(async () => ({
      targets: [{ ...targets[0], slot: 1, targetRef: connectionId, formUuid: 'FORM-ONE' }, ...targets],
      registered: null, canSend: false, tokenIssued: false, externalWriteAttempted: false,
    }))
    const post = async (body: unknown, multi = true, runtime: YidaTargetEditDraftRuntime = f.runtime) => {
      const router = createIntegrationYidaOwnerRouter(
        { sendEnabled: () => false, multiTargetEnabled: () => multi } as unknown as YidaOwnerHttpPort,
        { targets: loadTargets, status: vi.fn(), initialize: vi.fn() }, undefined, f.sheet, undefined, undefined,
        { enabled: f.runtime.enabled, read: vi.fn(), write: vi.fn(), discard: vi.fn() }, undefined, runtime)
      const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/target-settings/edit-drafts',
        headers: {}, query: {}, body, user: { id: actor.actorId }, authenticatedTenantId: actor.tenantId, aborted: false })
      let status = 0
      const result = await new Promise<unknown>((resolve, reject) => {
        const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false,
          status(code: number) { status = code; return this },
          json(sent: unknown) { this.writableEnded = true; resolve(sent) } })
        router(req as unknown as Request, res as unknown as Response, reject)
      })
      return { status, result }
    }
    return { ...f, post, loadTargets }
  }
  it('uses the generic 404 without even listing targets when either gate is off', async () => {
    const f = http()
    const missing = { status: 404, result: { ok: false, error: { code: 'NOT_FOUND' } } }
    expect(await f.post(list, false)).toEqual(missing)
    f.state.flag = 'false'
    for (const input of [list, save, discard]) expect(await f.post(input)).toEqual(missing)
    expect(f.loadTargets).not.toHaveBeenCalled()
    expect(f.state.transactions).toBe(0)
  })
  it('passes only edit data through the router and keeps failures values-free', async () => {
    const f = http()
    const created = await f.post(save)
    const version = Number([...f.table.values()][0].version)
    expect(created).toEqual({ status: 200, result: { ok: true, data: { version } } })
    expect(await f.post(save)).toEqual({ status: 409, result: { ok: false, error: { code: 'YIDA_SETUP_DRAFT_CONFLICT' } } })
    expect(await f.post(list)).toEqual({ status: 200, result: { ok: true, data: { drafts: [
      { targetRef: '', draft, version, connectionRevoked: false },
    ] } } })
    expect(await f.post({ ...save, token: 'synthetic' })).toEqual({
      status: 400, result: { ok: false, error: { code: 'YIDA_SETUP_DRAFT_INPUT' } },
    })
    const badReply = { enabled: () => true, execute: async () => ({ drafts: [
      { targetRef: '', draft: { ...draft, token: 'synthetic' }, version: 1, connectionRevoked: false },
    ] }) } as unknown as YidaTargetEditDraftRuntime
    expect(await f.post(list, true, badReply)).toEqual({
      status: 503, result: { ok: false, error: { code: 'YIDA_OWNER_HTTP_UNAVAILABLE' } },
    })
    expect(await f.post({ ...save, expectedVersion: version }))
      .toEqual({ status: 200, result: { ok: true, data: { version: version + 1 } } })
    expect(await f.post({ ...discard, expectedVersion: version + 1 })).toEqual({ status: 200, result: { ok: true, data: { discarded: true } } })
  })
  it('accepts a positive initial version but rejects invalid versions and skipped updates', async () => {
    const f = http()
    const reply = (version: number, expectedVersion = 0) => f.post({ ...save, expectedVersion }, true,
      { ...f.runtime, execute: async () => ({ version }) })
    for (const version of [1, 719283, 2147483647]) expect((await reply(version)).status).toBe(200)
    for (const version of [0, -1, 1.5, 2147483648]) expect((await reply(version)).status).toBe(503)
    expect((await reply(81, 80)).status).toBe(200)
    for (const version of [80, 82]) expect((await reply(version, 80)).status).toBe(503)
  })
})
