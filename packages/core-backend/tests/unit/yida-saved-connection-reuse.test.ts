import { createRequire } from 'node:module'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createYidaConnectionTestRuntime, YIDA_CONNECTION_TEST_COOLDOWN_MS, YIDA_CONNECTION_TEST_SAVE_WINDOW_MS,
  type YidaConnectionTestRuntimeBinding } from '../../src/integration/yida-connection-test-runtime'
import { createYidaInitializationRuntime, type YidaInitializationRuntimeBinding } from '../../src/integration/yida-initialization-runtime'
import type { YidaInitializationDatabase } from '../../src/integration/yida-initialization-bootstrap'
import type { YidaBindingVerifier } from '../../src/integration/yida-effective-binding'
import type { YidaSavedConnectionResolved } from '../../src/integration/yida-saved-connection-runtime'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { YIDA_SUBJECT_ENSURE, YIDA_SUBJECT_SHARE } from '../utils/yida-subject-version'

// Issue #7066: one saved connection, a second form of the same YiDa application. CONTROL/QUERY CONTRACT ONLY:
// synthetic query models, the actual runtimes and the actual plugin probe over an injected fetch. No PostgreSQL,
// socket or real credential; every identifier below is synthetic.
type Row = Record<string, unknown>
const requireCjs = createRequire(import.meta.url)
const { createYidaConnectionProbeBinding } = requireCjs(path.resolve(__dirname,
  '../../../../plugins/plugin-integration-core/lib/yida-connection-probe.cjs')) as {
  createYidaConnectionProbeBinding(): YidaConnectionTestRuntimeBinding
}
const OAUTH = 'https://api.dingtalk.com/v1.0/oauth2/accessToken'
const FORM_FIELDS = 'https://api.dingtalk.com/v1.0/yida/forms/formFields'
const actor = Object.freeze({ actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null })
const commandId = '00000000-0000-4000-8000-000000000001'
const connectionId = '00000000-0000-4000-8000-0000000000c1'
const resolvedMaterial = () => Object.freeze({ appKey: 'synthetic-app-key-0123456789', appSecret: 'synthetic-app-secret',
  systemToken: 'synthetic-system-token', userId: 'synthetic-executor-01' })
const resolved = (overrides: Partial<YidaSavedConnectionResolved> = {}): YidaSavedConnectionResolved => Object.freeze({
  connectionId, appType: 'APP_SYNTHETIC01', organizationId: 'synthetic-org', version: 1, material: resolvedMaterial(), ...overrides })
const tokenResponse = () => new Response(JSON.stringify({ accessToken: 'synthetic-access-token', expireIn: 7200 }), { status: 200 })
const definitionsResponse = () => new Response(JSON.stringify({ success: true, result: [
  { fieldId: 'textField_proj02', label: '项目号', componentName: 'TextField', behavior: 'NORMAL' },
] }), { status: 200 })

function aclAnswer(text: string, params: unknown[] | undefined): Row[] {
  if (text.includes('transaction_isolation')) return [{ isolation: 'read committed' }]
  if (text === YIDA_SUBJECT_ENSURE) return []
  if (text === YIDA_SUBJECT_SHARE) return [{ subject_id: params?.[0], version: '1' }]
  if (text.includes('pg_current_xact_id')) return [{ xid: 'synthetic-stable-xid' }]
  if (text.includes('pg_advisory_xact_lock')) return [{}]
  if (/FROM user_roles\b/u.test(text)) return [{ role_id: 'admin' }]
  if (/FROM role_permissions\b|FROM user_permissions\b/u.test(text)) return []
  if (/FROM users\b/u.test(text)) return [{ id: params?.[0], role: 'admin', is_active: true, activation_status: 'activated', permissions: [] }]
  if (/FROM user_orgs\b/u.test(text)) return [{ user_id: params?.[0], org_id: params?.[1], is_active: true }]
  if (/FROM user_namespace_admissions\b/u.test(text)) return []
  return []
}

describe('connection test with a saved connection (mode saved)', () => {
  function fixture(options: { saved?: unknown; formFields?: unknown; connection?: YidaSavedConnectionResolved | null
    seededInitialization?: boolean; resolvedError?: Error; initial?: Row; target?: Row | null; source?: Row
    verifyBinding?: YidaBindingVerifier; beforeCommit?: () => void } = {}) {
    let saved: unknown = Object.hasOwn(options, 'saved') ? options.saved : 'true'
    const queries: string[] = []
    const query: Queryable['query'] = vi.fn(async (text: string, params?: unknown[]) => {
      queries.push(text)
      let rows: Row[] = aclAnswer(text, params)
      if (text.includes('FROM integration_yida_initialization_anchor')) {
        rows = [{ slot: 1, command_id: commandId, owner_id: actor.actorId, tenant_id: actor.tenantId, workspace_id: null }]
      } else if (text.includes('FROM integration_yida_initializations')) {
        rows = options.seededInitialization ? [{ ...slot, command_id: commandId, ...options.initial }] : []
      } else if (text.includes('locator_digest=')) {
        rows = [] // The fixture probes a second, unregistered form.
      } else if (text.includes('FROM integration_yida_approved_target')) {
        rows = options.seededInitialization && options.target !== null
          ? [{ ...slot, evidence_version: 1, status: 'manually_confirmed', ...options.target }] : []
      } else if (text.includes('FROM integration_yida_credential_materials')) {
        rows = params?.[0] === slot.credential_ref ? [{ ...slot, generation: 1, status: 'current', ...options.source }] : []
      }
      return { rows, rowCount: rows.length }
    })
    const database: YidaInitializationDatabase = { async transaction<T>(work: (trx: Queryable) => Promise<T>) {
      const result = await work({ query })
      options.beforeCommit?.()
      return result
    } }
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = []
    const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init })
      return String(url) === OAUTH ? tokenResponse() : definitionsResponse()
    }) as unknown as typeof globalThis.fetch
    const runtime = createYidaConnectionTestRuntime({ database, fetch,
      verifyBinding: options.verifyBinding,
      readEnablement: () => 'true',
      readFormFieldsEnablement: () => Object.hasOwn(options, 'formFields') ? options.formFields : 'true',
      readSavedConnectionsEnablement: () => saved,
      resolveSavedConnection: async () => {
        if (options.resolvedError) throw options.resolvedError
        return Object.hasOwn(options, 'connection') ? options.connection! : resolved()
      } })
    return { runtime, queries, fetchCalls, fetch, set saved(value: unknown) { saved = value } }
  }
  async function active(options: Parameters<typeof fixture>[0] = {}) {
    const f = fixture(options)
    await f.runtime.createPluginCapability().activate(createYidaConnectionProbeBinding())
    return f
  }
  const savedInput = (overrides: Row = {}) => ({ commandId, mode: 'saved' as const, connectionId,
    form: { appType: 'APP_SYNTHETIC01', formUuid: 'FORM-SYNTHETIC-02' }, ...overrides })
  const rejected = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code: `YIDA_CONNECTION_TEST_${code}` })
  const slot = { slot: 1, owner_id: actor.actorId, tenant_id: actor.tenantId, workspace_id: null, credential_generation: 1,
    target_ref: '00000000-0000-4000-8000-000000000002', operation_id: '00000000-0000-4000-8000-000000000003',
    credential_ref: '00000000-0000-4000-8000-000000000004' }
  const addition = () => {
    const { appKey, appSecret, systemToken, userId } = resolvedMaterial()
    return { commandId, mode: 'candidate' as const, purpose: 'add-connection' as const,
      material: { appKey, appSecret }, form: { ...savedInput().form, systemToken, userId } }
  }
  const proof = () => ({ commandId, operation: 'save' as const, appType: savedInput().form.appType, material: resolvedMaterial() })

  it('authorizes only a new exact application connection after initialization, never a replacement or reinitialization', async () => {
    const f = await active({ seededInitialization: true })
    const input = addition()
    const { purpose: _purpose, ...plain } = input
    await rejected(f.runtime.test(actor, plain), 'CONFLICT')
    expect(f.fetchCalls).toHaveLength(0)
    const result = await f.runtime.test(actor, input)
    expect(result).toMatchObject({ mode: 'candidate', outcome: 'ok', tokenRetained: false,
      formRead: { outcome: 'ok' }, externalWriteAttempted: false, canSend: false })
    expect(f.fetchCalls.map(call => call.url.split('?')[0])).toEqual([OAUTH, FORM_FIELDS])
    expect(f.queries.some(sql => sql !== YIDA_SUBJECT_ENSURE && /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/iu.test(sql))).toBe(false)
    expect(f.runtime.hasVerifiedConnection(actor, proof())).toBe(true)
    expect(f.runtime.hasVerifiedConnection(actor, { ...proof(), operation: 'replace' })).toBe(false)
    expect(f.runtime.hasVerifiedConnection(actor, { ...proof(), commandId: connectionId })).toBe(false)
    expect(f.runtime.hasVerifiedConnection({ ...actor, tenantId: 'other' }, proof())).toBe(false)
    expect(f.runtime.hasVerifiedConnection({ ...actor, actorId: 'other' }, proof())).toBe(false)
    expect(f.runtime.hasVerifiedConnection(actor, { ...proof(), appType: 'APP_OTHER' })).toBe(false)
    for (const key of Object.keys(resolvedMaterial())) {
      expect(f.runtime.hasVerifiedConnection(actor, { ...proof(), material: { ...resolvedMaterial(), [key]: 'different' } })).toBe(false)
    }
    const draft = { commandId, material: resolvedMaterial(), draft: { config: { target: savedInput().form,
      fieldMap: [{ target: 'textField_proj02', type: 'string' }], fieldCatalog: [{ id: 'textField_proj02', control: 'text' }] } },
      attestation: {} } as never
    expect(f.runtime.hasVerifiedFormRead(actor, draft)).toBe(false)
    expect(f.runtime.hasVerifiedFormRead(actor, draft, true)).toBe(true)
    f.saved = 'false'
    expect(f.runtime.hasVerifiedConnection(actor, proof())).toBe(false)
    expect(f.runtime.hasVerifiedFormRead(actor, draft, true)).toBe(false)
  })

  it('admits another candidate only after authenticating the exact changed slot, never probing the stored material', async () => {
    const draftTargetRef = '00000000-0000-4000-8000-000000000005'
    const source = { generation: 2, draft_target_ref: draftTargetRef, updated_at: new Date() }
    const changed = { tenantId: actor.tenantId, workspaceId: null, ownerId: actor.actorId, slot: 1,
      targetRef: slot.target_ref, operationId: slot.operation_id, credentialRef: slot.credential_ref, draftTargetRef,
      credentialGeneration: 2, reanchorCommandId: '00000000-0000-4000-8000-000000000006', evidenceVersion: 1 as const }
    const verifyBinding = vi.fn(async () => changed)
    const f = await active({ seededInitialization: true, source, verifyBinding })
    for (const patch of [{ credentialGeneration: 3 }, { credentialRef: connectionId }, { reanchorCommandId: '' },
      { slot: 2 }, { tenantId: 'other' }, { ownerId: 'other' }]) {
      verifyBinding.mockResolvedValueOnce({ ...changed, ...patch })
      await rejected(f.runtime.test(actor, addition()), 'CONFLICT')
    }
    expect(f.fetchCalls).toHaveLength(0)
    expect(await f.runtime.test(actor, addition())).toMatchObject({ outcome: 'ok', formRead: { outcome: 'ok' } })
    expect(verifyBinding).toHaveBeenCalledWith(expect.anything(),
      { tenantId: actor.tenantId, workspaceId: null, ownerId: actor.actorId }, slot.target_ref)
    expect(f.fetchCalls).toHaveLength(2)
    expect(JSON.parse(String(f.fetchCalls[0].init?.body))).toEqual(addition().material)
  })

  it.each([
    ['not initialized', { seededInitialization: false }, 'CONFLICT'],
    ['missing approval', { target: null }, 'CONFLICT'],
    ['wrong command', { initial: { command_id: connectionId } }, 'CONFLICT'],
    ['wrong owner', { initial: { owner_id: 'other' } }, 'DENIED'],
    ['wrong tenant', { target: { tenant_id: 'other' } }, 'DENIED'],
    ['wrong workspace', { target: { workspace_id: 'other' } }, 'DENIED'],
    ['different registration', { target: { target_ref: 'other' } }, 'CONFLICT'],
    ['stale approval', { target: { evidence_version: 2 } }, 'CONFLICT'],
    ['wrong generation', { target: { credential_generation: 2 } }, 'CONFLICT'],
    ['changed receipt', { initial: { credential_generation: 2 } }, 'CONFLICT'],
    ['unverified successor', { source: { generation: 2 } }, 'CONFLICT'],
    ['inactive source', { source: { status: 'revoked' } }, 'CONFLICT'],
    ['saved connections disabled', { saved: true }, 'DISABLED'],
    ['form definitions disabled', { formFields: 'false' }, 'DISABLED'],
  ] as const)('blocks add-connection before any probe for %s', async (_reason, options, code) => {
    const f = await active({ seededInitialization: true, ...options })
    await rejected(f.runtime.test(actor, addition()), code)
    expect(f.fetchCalls).toHaveLength(0)
    expect(f.runtime.hasVerifiedConnection(actor, proof())).toBe(false)
  })

  it('rejects malformed purposes, stale anchors and a saved switch turned off after authorization', async () => {
    const f = await active({ seededInitialization: true, beforeCommit: () => { f.saved = 'false' } })
    for (const invalid of [{ ...addition(), purpose: 'replace' }, { ...addition(), form: undefined },
      { ...savedInput(), purpose: 'add-connection' }, { ...addition(), connectionId }]) {
      await rejected(f.runtime.test(actor, invalid as never), 'INPUT')
    }
    expect(f.queries).toHaveLength(0)
    await rejected(f.runtime.test({ ...actor, actorId: 'other' }, addition()), 'DENIED')
    await rejected(f.runtime.test({ ...actor, tenantId: 'other' }, addition()), 'DENIED')
    await rejected(f.runtime.test(actor, { ...addition(), commandId: connectionId }), 'CONFLICT')
    await rejected(f.runtime.test(actor, addition()), 'DISABLED')
    expect(f.fetchCalls).toHaveLength(0)
  })

  it('expires a new-connection proof and withdraws it before any admitted failed retest', async () => {
    const clock = vi.spyOn(Date, 'now')
    const now = Date.now()
    try {
      clock.mockReturnValue(now)
      const f = await active({ seededInitialization: true })
      await f.runtime.test(actor, addition())
      expect(f.runtime.hasVerifiedConnection(actor, proof())).toBe(true)
      clock.mockReturnValue(now + YIDA_CONNECTION_TEST_SAVE_WINDOW_MS + 1)
      expect(f.runtime.hasVerifiedConnection(actor, proof())).toBe(false)
      await f.runtime.test(actor, addition())
      expect(f.runtime.hasVerifiedConnection(actor, proof())).toBe(true)
      clock.mockReturnValue(now + YIDA_CONNECTION_TEST_SAVE_WINDOW_MS + YIDA_CONNECTION_TEST_COOLDOWN_MS + 2)
      vi.mocked(f.fetch).mockResolvedValueOnce(new Response(null, { status: 403 }))
      await f.runtime.test(actor, addition())
      expect(f.runtime.hasVerifiedConnection(actor, proof())).toBe(false)
    } finally { clock.mockRestore() }
  })

  it.each([undefined, 'false', 'TRUE', true])('switch %j: mode saved is DISABLED before any transaction or fetch', async value => {
    const f = await active({ saved: value })
    await rejected(f.runtime.test(actor, savedInput() as never), 'DISABLED')
    expect([f.queries.length, f.fetchCalls.length]).toEqual([0, 0])
    expect(f.runtime.savedConnectionsEnabled()).toBe(false)
  })
  it('needs the form-field read too: the saved connection reads a form', async () => {
    const f = await active({ formFields: 'false' })
    await rejected(f.runtime.test(actor, savedInput() as never), 'DISABLED')
    expect(f.fetchCalls).toHaveLength(0)
  })
  it('an unknown, revoked or other-tenant connection is CONNECTION_REVOKED with zero network', async () => {
    const f = await active({ connection: null })
    await rejected(f.runtime.test(actor, savedInput() as never), 'CONNECTION_REVOKED')
    expect(f.fetchCalls).toHaveLength(0)
  })
  it('a connection of another YiDa application is APP_MISMATCH with zero network', async () => {
    const f = await active({ connection: resolved({ appType: 'APP_SYNTHETIC99' }) })
    await rejected(f.runtime.test(actor, savedInput() as never), 'APP_MISMATCH')
    expect(f.fetchCalls).toHaveLength(0)
  })
  it('mode saved works on an already initialized slot: one exchange, one definitions GET, fields for the new form', async () => {
    const f = await active({ seededInitialization: true })
    const result = await f.runtime.test(actor, savedInput() as never)
    expect(result).toEqual({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true, tokenRetained: false,
      externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: [
        { fieldId: 'textField_proj02', label: '项目号', componentName: 'TextField', parentId: null },
      ] } })
    const read = new URL(f.fetchCalls[1].url)
    expect([f.fetchCalls[0].url, read.origin + read.pathname]).toEqual([OAUTH, FORM_FIELDS])
    expect(read.searchParams.get('formUuid')).toBe('FORM-SYNTHETIC-02')
    expect(JSON.stringify(result)).not.toMatch(/synthetic-access-token|synthetic-system-token|synthetic-app-secret/u)
    // The exchange used the connection's pair, and the read its systemToken/userId — never a browser value.
    expect(String(f.fetchCalls[0].init?.body)).toContain('synthetic-app-key-0123456789')
    expect((f.fetchCalls[1].init?.headers as Row)['x-acs-dingtalk-access-token']).toBe('synthetic-access-token')
    // A saved-connection read is not a candidate test: it never authorises saving or replacing a connection.
    expect(f.runtime.hasVerifiedConnection(actor, { appType: 'APP_SYNTHETIC01', material: resolvedMaterial() })).toBe(false)
  })
  it('a saved-connection read is the evidence 保存启用 needs, for exactly that material, application and form', async () => {
    const f = await active({ seededInitialization: true })
    await f.runtime.test(actor, savedInput() as never)
    const initializationInput = (formUuid: string) => ({ commandId, material: resolvedMaterial(),
      draft: { config: { target: { appType: 'APP_SYNTHETIC01', formUuid },
        fieldMap: [{ target: 'textField_proj02', type: 'string' }],
        fieldCatalog: [{ id: 'textField_proj02', control: 'text' }],
      } },
      attestation: {} } as never)
    expect(f.runtime.hasVerifiedFormRead(actor, initializationInput('FORM-SYNTHETIC-02'))).toBe(true)
    // Another form, or another form of another application, is not covered by that read.
    expect(f.runtime.hasVerifiedFormRead(actor, initializationInput('FORM-SYNTHETIC-03'))).toBe(false)
  })

  it('expires settings evidence after 15 minutes, on connection replacement, on a newer read and on restart', async () => {
    const proof = { commandId, connectionId, connectionVersion: 1, material: resolvedMaterial(), attestation: {},
      draft: { config: { target: savedInput().form, fieldMap: [{ target: 'textField_proj02', type: 'string' }],
        fieldCatalog: [{ id: 'textField_proj02', control: 'text' }] } } }
    const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const { runtime } = await active({ seededInitialization: true })
      const matches = () => runtime.hasVerifiedFormRead(actor, proof, true)
      await runtime.test(actor, savedInput())
      expect(matches()).toBe(true)
      expect(runtime.hasVerifiedFormRead(actor, { ...proof, connectionId: commandId }, true)).toBe(false)
      expect(runtime.hasVerifiedFormRead(actor, { ...proof, connectionVersion: 2 }, true)).toBe(false)
      clock.mockReturnValue(now + 15 * 60_000)
      expect(matches()).toBe(true)
      clock.mockReturnValue(now + 15 * 60_000 + 1)
      expect(matches()).toBe(false)
      await runtime.test(actor, savedInput())
      expect(matches()).toBe(true)
      await rejected(runtime.test(actor, savedInput()), 'THROTTLED')
      expect(matches()).toBe(true)
      clock.mockReturnValue(Date.now() + YIDA_CONNECTION_TEST_COOLDOWN_MS)
      await runtime.test(actor, savedInput({ form: { ...savedInput().form, formUuid: 'FORM-OTHER' } }))
      expect(matches()).toBe(false)
      clock.mockReturnValue(Date.now() + YIDA_CONNECTION_TEST_COOLDOWN_MS)
      await runtime.test(actor, savedInput())
      expect(matches()).toBe(true)
      await runtime.stop()
      const restarted = await active({ seededInitialization: true })
      expect(restarted.runtime.hasVerifiedFormRead(actor, proof, true)).toBe(false)
      await restarted.runtime.test(actor, savedInput())
      expect(restarted.runtime.hasVerifiedFormRead(actor, proof, true)).toBe(true)
    } finally { clock.mockRestore() }
  })
})

describe('保存启用 with a saved connection (connectionId instead of material)', () => {
  const draft = Object.freeze({ targetRef: '00000000-0000-4000-8000-000000000005', operationId: '00000000-0000-4000-8000-000000000003',
    status: 'unverified', identityKind: 'local-unverified', canSend: false, canApply: false, tokenIssued: false,
    externalWriteAttempted: false, rowCount: 1, rows: Object.freeze([Object.freeze({ rowKey: '00000000-0000-4000-8000-000000000006', index: 0 })]),
    reused: false })
  const targetRef = '00000000-0000-4000-8000-000000000002', operationId = '00000000-0000-4000-8000-000000000003'
  const credentialRef = '00000000-0000-4000-8000-000000000004', draftTargetRef = '00000000-0000-4000-8000-000000000005'
  const rowKey = '00000000-0000-4000-8000-000000000006'
  function fixture(options: { saved?: unknown; connection?: YidaSavedConnectionResolved | null; appType?: string; drafts?: boolean } = {}) {
    let saved: unknown = Object.hasOwn(options, 'saved') ? options.saved : 'true'
    let working: Row = { anchor: { slot: 1, command_id: commandId, owner_id: actor.actorId, tenant_id: actor.tenantId, workspace_id: null } }
    const query: Queryable['query'] = vi.fn(async (text: string, params?: unknown[]) => {
      let rows: Row[] = aclAnswer(text, params)
      if (text.startsWith('INSERT INTO integration_yida_config_actions')) rows = [{ id: params?.[0] }]
      else if (text.includes('FROM integration_yida_initialization_anchor')) rows = [working.anchor as Row]
      else if (text.startsWith('INSERT INTO integration_yida_initializations')) {
        rows = [{ slot: 1, command_id: params?.[0], owner_id: params?.[1], tenant_id: params?.[2], workspace_id: null,
          target_ref: params?.[3], operation_id: params?.[4], credential_ref: params?.[5], credential_generation: 1 }]
        working.result = rows[0]
      } else if (text.includes('FROM integration_yida_initializations')) rows = working.result ? [working.result as Row] : []
      else if (text.includes('FROM integration_yida_approved_target')) rows = working.target ? [working.target as Row] : []
      else if (text.includes('FROM integration_yida_credential_materials')) rows = working.material ? [working.material as Row] : []
      else if (text.includes('FROM integration_yida_draft_operations')) rows = working.operation ? [working.operation as Row] : []
      else if (text.includes('FROM integration_yida_draft_rows')) rows = (working.members as Row[]) ?? []
      return { rows, rowCount: rows.length }
    })
    const database: YidaInitializationDatabase = { async transaction<T>(work: (trx: Queryable) => Promise<T>) { return work({ query }) } }
    const initialize = vi.fn(async (_trx: Queryable, supplied: unknown) => {
      working.target = { slot: 1, target_ref: targetRef, tenant_id: actor.tenantId, workspace_id: null, owner_id: actor.actorId,
        operation_id: operationId, draft_target_ref: draftTargetRef, credential_ref: credentialRef, credential_generation: 1,
        evidence_version: 1, status: 'manually_confirmed' }
      working.material = { tenant_id: actor.tenantId, workspace_id: null, owner_id: actor.actorId, generation: 1, status: 'current' }
      working.operation = { tenant_id: actor.tenantId, workspace_id: null, owner_id: actor.actorId, target_ref: draftTargetRef,
        row_count: 1, target_status: 'unverified', operation_status: 'unverified' }
      working.members = [{ row_key: rowKey, ordinal: 0 }]
      return { draft, credentialRef, credentialGeneration: 1, targetRef }
    })
    const runtime = createYidaInitializationRuntime({ database,
      security: { encrypt: async (value: string) => `enc:${value}`, decrypt: async () => 'synthetic' },
      readSetupDraftsEnablement: () => options.drafts ? 'true' : 'false',
      readSavedConnectionsEnablement: () => saved,
      resolveSavedConnection: async () => Object.hasOwn(options, 'connection') ? options.connection! : resolved() })
    const binding: YidaInitializationRuntimeBinding = { createInitializationProducer: () => ({
      initializeInTransaction: initialize, inspectDraftInTransaction: async () => ({ ...draft, reused: true }) }) }
    return { runtime, initialize, set saved(value: unknown) { saved = value } }
  }
  async function active(options: Parameters<typeof fixture>[0] = {}) {
    const f = fixture(options)
    await f.runtime.createPluginCapability().activate({ createInitializationProducer: () => ({
      initializeInTransaction: f.initialize, inspectDraftInTransaction: async () => ({ ...draft, reused: true }) }) })
    return f
  }
  const body = (overrides: Row = {}) => ({ commandId, connectionId,
    draft: { config: { target: { appType: 'APP_SYNTHETIC01', formUuid: 'FORM-SYNTHETIC-02' }, fieldMap: [], fieldCatalog: [] },
      rowsText: '[{"synthetic":true}]', allocation: { mode: 'original' } },
    attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-review' }, ...overrides })
  const rejected = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code: `YIDA_INITIALIZATION_${code}` })

  const env = { key: process.env.ENCRYPTION_KEY, salt: process.env.ENCRYPTION_SALT }
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = 'synthetic-connection-key-0123456789abcdef'
    process.env.ENCRYPTION_SALT = 'synthetic-connection-salt-0123456789abcdef'
  })
  afterEach(() => {
    if (env.key === undefined) delete process.env.ENCRYPTION_KEY; else process.env.ENCRYPTION_KEY = env.key
    if (env.salt === undefined) delete process.env.ENCRYPTION_SALT; else process.env.ENCRYPTION_SALT = env.salt
  })

  it.each([undefined, 'false', 'TRUE', true])('switch %j: the connectionId body is DISABLED, nothing written', async value => {
    const f = await active({ saved: value })
    await rejected(f.runtime.initialize(actor, body() as never), 'DISABLED')
    expect(f.initialize).not.toHaveBeenCalled()
  })
  it('a connection of another application than the draft target is APP_MISMATCH before the producer', async () => {
    const f = await active({ connection: resolved({ appType: 'APP_SYNTHETIC99' }) })
    await rejected(f.runtime.initialize(actor, body() as never), 'APP_MISMATCH')
    expect(f.initialize).not.toHaveBeenCalled()
  })
  it('an unknown or revoked connection is CONNECTION_REVOKED before the producer', async () => {
    const f = await active({ connection: null })
    await rejected(f.runtime.initialize(actor, body() as never), 'CONNECTION_REVOKED')
    expect(f.initialize).not.toHaveBeenCalled()
  })
  it('checks the observed setup version for a saved connection even after a draft was discarded', async () => {
    const f = await active({ drafts: true })
    await rejected(f.runtime.initialize(actor, body()), 'DRAFT_CHANGED')
    await rejected(f.runtime.initialize(actor, body(), { expectedDraftVersion: 3 }), 'DRAFT_CHANGED')
    expect(f.initialize).not.toHaveBeenCalled()
    expect(await f.runtime.initialize(actor, body(), { expectedDraftVersion: 0 })).toMatchObject({ status: 'initialized' })
    expect(f.initialize.mock.calls[0][1]).not.toHaveProperty('expectedDraftVersion')
  })
  it('seals the connection’s material and the connection’s organization and executor, keeping the review reference', async () => {
    const f = await active()
    const result = await f.runtime.initialize(actor, body() as never) as { status: string }
    expect(result.status).toBe('initialized')
    expect(f.initialize).toHaveBeenCalledTimes(1)
    const supplied = f.initialize.mock.calls[0][1] as Row
    expect(supplied.material).toEqual(resolvedMaterial())
    expect(supplied.attestation).toEqual({ kind: 'owner-reviewed-target', reviewRef: 'synthetic-review',
      organizationId: 'synthetic-org', executionIdentity: 'synthetic-executor-01' })
    // The browser named the id and the draft only: no material key came from it.
    expect(Object.keys(supplied).sort()).toEqual(['attestation', 'commandId', 'draft', 'material'])
  })
  // R-107 revision: a connection saved without an organization seals an attestation WITHOUT the key (never undefined,
  // '' or a default), so the plugin's exact-replay rule (omitted vs supplied = CONFLICT) sees what the connection holds.
  it('a connection without an organization seals an attestation without the organizationId key', async () => {
    const { organizationId: _organizationId, ...withoutOrganization } = resolved()
    const f = await active({ connection: Object.freeze(withoutOrganization) })
    expect(await f.runtime.initialize(actor, body() as never)).toMatchObject({ status: 'initialized' })
    const supplied = f.initialize.mock.calls[0][1] as Row
    expect(supplied.attestation).toEqual({ kind: 'owner-reviewed-target', reviewRef: 'synthetic-review', executionIdentity: 'synthetic-executor-01' })
    expect(Object.hasOwn(supplied.attestation as Row, 'organizationId')).toBe(false)
  })
})
