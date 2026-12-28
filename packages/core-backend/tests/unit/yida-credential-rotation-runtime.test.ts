import { randomBytes, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { createYidaConnectionTestRuntime, YIDA_CONNECTION_TEST_SAVE_WINDOW_MS } from '../../src/integration/yida-connection-test-runtime'
import type { YidaBindingVerifier } from '../../src/integration/yida-effective-binding'
import { createYidaInitializationRuntime } from '../../src/integration/yida-initialization-runtime'
import { YIDA_SUBJECT_ENSURE, YIDA_SUBJECT_SHARE } from '../utils/yida-subject-version'

const actor = { actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null }
const commandId = randomUUID(), connectionId = randomUUID()
const material = { appKey: 'synthetic-key', appSecret: 'synthetic-secret', userId: 'synthetic-executor', systemToken: 'synthetic-token' }
const form = { appType: 'synthetic-app', formUuid: 'synthetic-form' }
const saved = { connectionId, version: 1, appType: form.appType, material }
const request = { commandId: randomUUID(), connectionId, targetRef: randomUUID(), expectedGeneration: 1,
  executor: material.userId, confirm: true as const }
const anchor = { slot: 1, tenant_id: actor.tenantId, workspace_id: null, owner_id: actor.actorId, command_id: commandId }
const receipt = { ...anchor, credential_ref: randomUUID(), operation_id: randomUUID(), target_ref: request.targetRef, credential_generation: 1 }
const answer = { commandId: request.commandId, targetRef: request.targetRef, credentialGeneration: 2 }
const target = { slot: 1, targetRef: request.targetRef, operationId: receipt.operation_id, credentialRef: receipt.credential_ref,
  credentialGeneration: 1, command: 'new', ...form }
const enabled = () => 'true'
const security = { encrypt: vi.fn(), decrypt: vi.fn() }
function fixture(operator = actor, verifyBinding?: YidaBindingVerifier) {
  const statements: string[] = []
  const state = { member: true, initialized: true, confirmed: true, flag: 'true' as unknown }
  const trx: Queryable = { async query(sql, params) {
    statements.push(sql)
    let rows: Record<string, unknown>[] = []
    if (sql.includes('transaction_isolation')) rows = [{ isolation: 'read committed' }]
    else if (sql === YIDA_SUBJECT_ENSURE) rows = []
    else if (sql.startsWith('INSERT INTO integration_yida_config_actions')) rows = [{ id: params?.[0] }]
    else if (sql === YIDA_SUBJECT_SHARE) rows = [{ subject_id: params?.[0], version: '1' }]
    else if (sql.includes('pg_current_xact_id')) rows = [{ xid: 'synthetic-xid' }]
    else if (sql.includes('FROM user_roles')) rows = state.member ? [{ role_id: 'yida_members' }] : []
    else if (sql.includes('FROM role_permissions')) rows = state.member ? [{ role_id: 'yida_members', permission_code: 'admin:yida-operate' }] : []
    else if (sql.includes('FROM users')) rows = [{ id: operator.actorId, role: 'admin', is_active: true, activation_status: 'activated' }]
    else if (sql.includes('FROM user_orgs')) rows = [{ user_id: operator.actorId, org_id: operator.tenantId, is_active: true }]
    else if (sql.includes('FROM integration_yida_initialization_anchor')) rows = [anchor]
    else if (sql.includes('locator_digest') && verifyBinding) rows = [{ slot: 1, target_ref: request.targetRef }]
    else if (sql.includes('FROM integration_yida_initializations')) rows = state.initialized ? [receipt] : []
    else if (sql.includes('FROM integration_yida_delivery_ledger')) rows = [{ sending: false, authorized: false }]
    else if (sql.includes('FROM integration_yida_target_reanchors')) rows = state.confirmed ? [{}] : []
    return { rows, rowCount: rows.length }
  } }
  const database = { async transaction<T>(work: (trx: Queryable) => Promise<T>) { return work(trx) } }
  const resolveSavedConnection = vi.fn(async () => saved)
  const shared = { database, readSavedConnectionsEnablement: enabled, resolveSavedConnection }
  const probe = createYidaConnectionTestRuntime({ ...shared, verifyBinding, fetch: vi.fn(), readEnablement: enabled, readFormFieldsEnablement: enabled })
  const runtime = createYidaInitializationRuntime({ ...shared, security, readRotationEnablement: () => state.flag,
    hasVerifiedRotationForm: probe.hasVerifiedRotationForm })
  const read = vi.fn(async (): Promise<unknown> => target)
  const write = vi.fn(async (): Promise<unknown> => ({ ...answer, credentialRef: receipt.credential_ref }))
  const createInitializationProducer = vi.fn(() => ({
    initializeInTransaction: vi.fn(), inspectDraftInTransaction: vi.fn(),
    readRotationTargetInTransaction: read, rotateCredentialsInTransaction: write,
  }))
  async function start() {
    await runtime.createPluginCapability().activate({ createInitializationProducer })
    await probe.createPluginCapability().activate({ createConnectionProbe: () => ({ probe: vi.fn(),
      async probeForm() { return Object.freeze({ outcome: 'ok', form: Object.freeze({ outcome: 'ok', fields: Object.freeze([]) }) }) },
    }) })
  }
  const test = () => probe.test(operator, { commandId, mode: 'saved', connectionId, form })
  return { runtime, probe, state, statements, read, write, start, resolveSavedConnection, test, trx, createInitializationProducer }
}

describe('YiDa owner rotation inside the initialization runtime', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })
  it('checks the operator on both calls and binds the registered form and rotation to the fixed owner', async () => {
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'))
    vi.stubEnv('ENCRYPTION_SALT', randomBytes(32).toString('hex'))
    const operator = { ...actor, actorId: 'synthetic-operator' }
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    const scope = { ownerId: anchor.owner_id, tenantId: actor.tenantId, workspaceId: null }
    const verifyBinding = vi.fn(async () => ({ ...scope, slot: 1, targetRef: request.targetRef, draftTargetRef: randomUUID(),
      operationId: receipt.operation_id, credentialRef: receipt.credential_ref, credentialGeneration: 1, evidenceVersion: 1 as const }))
    const f = fixture(operator, verifyBinding)
    const query = vi.spyOn(f.trx, 'query')
    await f.start()
    await f.test()
    expect(query).toHaveBeenCalledWith(expect.stringContaining('locator_digest'), [actor.tenantId, anchor.owner_id, expect.any(String)])
    expect(verifyBinding).toHaveBeenCalledWith(expect.anything(), scope, request.targetRef)
    expect(f.probe.hasVerifiedRotationForm(operator, commandId, form.formUuid, saved)).toBe(true)
    expect(f.probe.hasVerifiedRotationForm(actor, commandId, form.formUuid, saved)).toBe(false)
    expect(await f.runtime.rotateCredentials(operator, request)).toEqual(answer)
    expect(f.createInitializationProducer).toHaveBeenCalledWith(actor)
    expect(f.write).toHaveBeenCalledTimes(1)
    expect(f.statements.filter(sql => sql === YIDA_SUBJECT_SHARE || sql.includes('FROM user_roles')))
      .toEqual([YIDA_SUBJECT_SHARE, expect.stringContaining('FROM user_roles'), YIDA_SUBJECT_SHARE, expect.stringContaining('FROM user_roles')])
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM integration_yida_target_reanchors'),
      [request.commandId, request.targetRef, receipt.credential_ref, 2, actor.tenantId, anchor.owner_id, 2])
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO integration_yida_config_actions'),
      [expect.any(String), actor.tenantId, anchor.owner_id, operator.actorId, 'change_credential',
        request.targetRef, null, 2, request.commandId, 'committed', null])
    expect(query.mock.calls.filter(([sql]) => sql.includes('FROM users')).map(([, params]) => params))
      .toEqual([[operator.actorId], [operator.actorId]])
    f.state.member = false
    await expect(f.runtime.rotateCredentials(operator, request)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_DENIED' })
    expect(f.write).toHaveBeenCalledTimes(1)
  })
  it('refuses a disabled switch and malformed input before the first query', async () => {
    const f = fixture()
    await f.start()
    for (const value of [undefined, true, 'TRUE', 'true ', ' true', '1', 'false']) {
      f.state.flag = value
      expect(f.runtime.credentialRotationEnabled()).toBe(false)
      await expect(f.runtime.rotateCredentials(actor, request)).rejects.toThrow('YIDA_INITIALIZATION_DISABLED')
    }
    f.state.flag = 'true'
    expect(f.runtime.credentialRotationEnabled()).toBe(true)
    const get = vi.fn(() => request.executor)
    for (const invalid of [{ ...request, executor: ' trimmed ' }, { ...request, expectedGeneration: 0 },
      { ...request, material }, Object.defineProperty({ ...request }, 'executor', { get })]) {
      await expect(f.runtime.rotateCredentials(actor, invalid)).rejects.toThrow('YIDA_INITIALIZATION_INPUT')
    }
    expect(get).not.toHaveBeenCalled()
    expect(f.statements).toEqual([])
  })
  it('requires a saved-mode success for this owner, anchor, form, connection and every material value for 15 minutes', async () => {
    const f = fixture()
    await f.start()
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const check = f.probe.hasVerifiedRotationForm
    f.state.initialized = false
    const { appKey, appSecret, systemToken, userId } = material
    await f.probe.test(actor, { commandId, mode: 'candidate', form: { ...form, systemToken, userId }, material: { appKey, appSecret } })
    expect(check(actor, commandId, form.formUuid, saved)).toBe(false)
    now.mockReturnValue(10000)
    await f.test()
    expect(check(actor, commandId, form.formUuid, saved)).toBe(true)
    expect(check({ ...actor, actorId: 'other' }, commandId, form.formUuid, saved)).toBe(false)
    expect(check(actor, randomUUID(), form.formUuid, saved)).toBe(false)
    expect(check(actor, commandId, 'other-form', saved)).toBe(false)
    expect(check(actor, commandId, form.formUuid, { ...saved, connectionId: randomUUID() })).toBe(false)
    for (const key of Object.keys(material)) {
      expect(check(actor, commandId, form.formUuid, { ...saved, material: { ...material, [key]: 'other' } })).toBe(false)
    }
    for (const age of [-1, YIDA_CONNECTION_TEST_SAVE_WINDOW_MS, YIDA_CONNECTION_TEST_SAVE_WINDOW_MS + 1]) {
      now.mockReturnValue(10000 + age)
      expect(check(actor, commandId, form.formUuid, saved)).toBe(age === YIDA_CONNECTION_TEST_SAVE_WINDOW_MS)
    }
  })
  it('replays the audited generation without reopening the saved connection or writing again', async () => {
    const f = fixture()
    await f.start()
    f.read.mockResolvedValue({ ...target, command: 'replay', credentialGeneration: 3 })
    expect(await f.runtime.rotateCredentials(actor, request)).toEqual(answer)
    f.state.confirmed = false
    await expect(f.runtime.rotateCredentials(actor, request)).rejects.toThrow('YIDA_INITIALIZATION_UNAVAILABLE')
    expect(f.resolveSavedConnection).not.toHaveBeenCalled()
    expect(f.write).not.toHaveBeenCalled()
    expect(f.statements.some(sql => sql.includes('integration_yida_config_actions'))).toBe(false)
  })
  it('captures the request before waiting, checks the actual write, and closes foreign failures', async () => {
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'))
    vi.stubEnv('ENCRYPTION_SALT', randomBytes(32).toString('hex'))
    const f = fixture()
    await f.start()
    await f.test()
    const caller = { ...request }
    const pending = f.runtime.rotateCredentials(actor, caller)
    caller.executor = 'changed'
    expect(await pending).toEqual(answer)
    expect(f.read).toHaveBeenCalledWith(expect.anything(), request)
    f.write.mockResolvedValueOnce({ ...answer, credentialRef: receipt.credential_ref, executor: request.executor })
    await expect(f.runtime.rotateCredentials(actor, request)).rejects.toThrow('YIDA_INITIALIZATION_UNAVAILABLE')
    f.state.confirmed = false
    await expect(f.runtime.rotateCredentials(actor, request)).rejects.toThrow('YIDA_INITIALIZATION_UNAVAILABLE')
    f.write.mockRejectedValueOnce(new Error(request.executor))
    await expect(f.runtime.rotateCredentials(actor, request)).rejects.toMatchObject({ message: 'YIDA_INITIALIZATION_UNAVAILABLE' })
    f.read.mockResolvedValueOnce({ ...target, credentialRef: randomUUID() })
    await expect(f.runtime.rotateCredentials(actor, request)).rejects.toThrow('YIDA_INITIALIZATION_TARGET_UNAVAILABLE')
  })
})
