import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { YIDA_MULTI_TARGET_UP_SQL } from '../../src/db/migrations/zzzz20261103130000_add_integration_yida_multi_target_slots'
import { YIDA_DELIVERY_AUDIT_RECEIPT_UNPARSED_UP_SQL } from '../../src/db/migrations/zzzz20261105033000_add_integration_yida_delivery_audit_receipt_unparsed'
import { YIDA_SOURCE_BINDING_UP_SQL } from '../../src/db/migrations/zzzz20261106110300_add_integration_yida_source_binding'
import { YIDA_RECONCILED_EXISTING_UP_SQL } from '../../src/db/migrations/zzzz20261106110700_add_integration_yida_delivery_reconciled_existing'
import { YIDA_GENERATED_LAYOUT_UP_SQL } from '../../src/db/migrations/zzzz20261108120000_create_integration_yida_generated_layout'
import { YIDA_ACK_BUSINESS_TIMEZONE_UP_SQL } from '../../src/db/migrations/zzzz20261126202000_pin_yida_ack_business_timezone'
import { YIDA_SAVED_CONNECTIONS_UP_SQL } from '../../src/db/migrations/zzzz20261204100000_create_integration_yida_saved_connections'
import { YIDA_SAVED_CONNECTION_ORGANIZATION_UP_SQL } from '../../src/db/migrations/zzzz20261205100000_allow_integration_yida_saved_connection_without_organization'
import { YIDA_TARGET_REANCHORS_UP_SQL } from '../../src/db/migrations/zzzz20261227210000_create_integration_yida_target_reanchors'
import { YIDA_CONFIG_ACTIONS_UP_SQL } from '../../src/db/migrations/zzzz20261228100000_create_integration_yida_config_actions'
import { YIDA_RECONCILIATION_GENERATION_DOWN_SQL, YIDA_RECONCILIATION_GENERATION_UP_SQL } from '../../src/db/migrations/zzzz20261227220000_add_integration_yida_reconciliation_generation'
import { YIDA_RECONCILIATION_COUNT_KEYS_UP_SQL } from '../../src/db/migrations/zzzz20261230153000_add_integration_yida_reconciliation_count_keys'
import { createYidaConnectionTestRuntime } from '../../src/integration/yida-connection-test-runtime'
import type { YidaRotationInput } from '../../src/integration/yida-credential-rotation-runtime'
import { provisionYidaInitializationAnchor } from '../../src/integration/yida-initialization-bootstrap'
import { createYidaInitializationRuntime, type YidaInitializationDraft, type YidaInitializationRuntimeBinding } from '../../src/integration/yida-initialization-runtime'
import { createYidaSavedConnectionRuntime, createYidaSavedConnectionResolver } from '../../src/integration/yida-saved-connection-runtime'
import { createInternalYidaSendExecutionAuthority, type YidaSendExecutionPrimitives } from '../../src/integration/yida-send-approval-service'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { PluginRuntimeSecurityService } from '../../src/security/plugin-runtime-security-service'

const importNative = createRequire(import.meta.url)('../utils/yida-native-module-import.cjs') as (url: string) => Promise<Record<string, unknown>>
const load = (name: string) => importNative(pathToFileURL(path.resolve(__dirname, '../../../../plugins/plugin-integration-core/lib', name)).href)
const actor = { actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null }
const context = { ownerId: actor.actorId, tenantId: actor.tenantId, workspaceId: null }
const enabled = () => 'true'
const material = (n: number) => ({ appKey: 'synthetic-key-' + n, appSecret: 'synthetic-secret-' + n,
  systemToken: 'synthetic-token-' + n, userId: 'synthetic-executor-' + n })
const refusal = (pending: Promise<unknown>, code: string) => expect(pending).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_' + code })
const outcome = (pending: Promise<unknown>) => pending.then(() => 'ok', (error: Error) => error.message)

it('sentinel: credential rotation requires EXPECT_DB=1 and dedicated DATABASE_URL', () => {
  expect(process.env.EXPECT_DB).toBe('1')
  expect(Boolean(process.env.DATABASE_URL)).toBe(true)
})

const realdb = process.env.EXPECT_DB === '1' && process.env.DATABASE_URL ? describe : describe.skip
realdb('YiDa local owner credential rotation with native stores and live ACL', () => {
  let schema: string, first: ReturnType<typeof session>, peer: ReturnType<typeof session>
  let binding: YidaInitializationRuntimeBinding, probe: ReturnType<typeof createYidaConnectionTestRuntime>
  let runtime: ReturnType<typeof createYidaInitializationRuntime>, other: typeof runtime
  let saved: ReturnType<typeof createYidaSavedConnectionRuntime>
  let anchor: string, targetRef: string, form: { appType: string; formUuid: string }, input: YidaRotationInput
  let flag: unknown, readTime: number
  const service = new PluginRuntimeSecurityService()
  const security = Object.freeze({ encrypt: service.encrypt.bind(service), decrypt: service.decrypt.bind(service) })
  const resolveSavedConnection = createYidaSavedConnectionResolver(security)
  const rotate = (change: YidaRotationInput = input) => runtime.rotateCredentials(actor, change)

  function session() {
    const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 })
    const state = { transactions: 0, failAfter: '', loseReply: false, clockMs: 0,
      beforeCommit: undefined as (() => Promise<void>) | undefined, afterTargetLock: undefined as (() => Promise<void>) | undefined }
    const database = { async transaction<T>(work: (trx: Queryable) => Promise<T>) {
      state.transactions++
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
      try {
        const result = await work({ async query(sql, params) {
          // Pin the rotation clock to the exact millisecond relative to the real grant's expiry.
          const text = state.clockMs ? sql.replaceAll('clock_timestamp()', `TIMESTAMPTZ '${new Date(state.clockMs).toISOString()}'`) : sql
          const answer = await client.query(text, params)
          if (sql.includes('"integration_yida_approved_target"') && sql.endsWith('FOR UPDATE')) await state.afterTargetLock?.()
          if (state.failAfter && /^(INSERT|UPDATE)/u.test(sql) && sql.includes(state.failAfter) && answer.rowCount === 1) {
            state.failAfter = ''
            throw new Error('SYNTHETIC_AFTER_WRITE')
          }
          return { rows: answer.rows, rowCount: answer.rowCount }
        } })
        await state.beforeCommit?.()
        await client.query('COMMIT')
        if (state.loseReply) { state.loseReply = false; throw new Error('SYNTHETIC_LOST_COMMIT') }
        return result
      } catch (error) { await client.query('ROLLBACK'); throw error }
    } }
    return { database, client, state }
  }

  async function init(s: typeof first) {
    const instance = createYidaInitializationRuntime({ database: s.database, security, readMultiTargetEnablement: enabled,
      readSavedConnectionsEnablement: enabled, readFormFieldsEnablement: () => 'false', resolveSavedConnection,
      readRotationEnablement: () => flag, hasVerifiedRotationForm: (...args) => probe.hasVerifiedRotationForm(...args) })
    await instance.createPluginCapability().activate(binding)
    return instance
  }
  async function save(n: number, extra: Record<string, unknown> = {}) {
    const { connectionId } = await saved.save(actor, { name: randomUUID(), appType: form.appType, material: material(n), ...extra })
    return { commandId: randomUUID(), expectedGeneration: n - 1, connectionId, targetRef, executor: material(n).userId, confirm: true as const }
  }
  async function testForm(change = input, formUuid = form.formUuid) {
    readTime += 6000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(readTime)
    try {
      const result = await probe.test(actor, { commandId: anchor, mode: 'saved', connectionId: change.connectionId,
        form: { appType: form.appType, formUuid } })
      expect(result.formRead?.outcome).toBe('ok')
    } finally { clock.mockRestore() }
  }
  async function startRun() {
    await first.client.query(`INSERT INTO integration_yida_reconciliation_runs
      (id,command_id,tenant_id,owner_id,target_ref,project_no,project_key_target,key_definition_digest,mode,page_size,count_keys_page)
      SELECT $1,$2,tenant_id,owner_id,target_ref,'DEMO-P1','project',key_definition_digest,'count',50,0
      FROM integration_yida_approved_target WHERE target_ref=$3`, [randomUUID(), randomUUID(), targetRef])
  }
  async function state(slot = 1) {
    return (await first.client.query(`SELECT generation, md5(material_encrypted) AS digest,
      (SELECT count(*)::int FROM integration_yida_target_reanchors) AS changes,
      (SELECT count(*)::int FROM integration_yida_credential_audit WHERE event='rotate') AS audits,
      (SELECT last_error_code FROM integration_yida_reconciliation_runs) AS abandoned,
      (SELECT count(*)::int FROM integration_yida_send_admissions) AS admissions
      FROM integration_yida_credential_materials WHERE credential_ref=(SELECT credential_ref FROM integration_yida_approved_target WHERE slot=$1)`, [slot])).rows[0]
  }
  async function exampleDraft(formUuid?: string) {
    const example = (await load('yida-static-plan.mjs')).createYidaProtocolExample as () => { config: { target: typeof form }; text: string }
    const { config, text } = example()
    if (formUuid) config.target.formUuid = formUuid
    return { config, rowsText: text, allocation: { mode: 'original' } }
  }

  async function prepareApproval(extra?: { targetRef: string; formUuid: string }) {
    const primitives = (await load('yida-send-authority-primitives.mjs')).createYidaSendAuthorityPrimitives as
      (options: { security: typeof security; context: typeof context }) => YidaSendExecutionPrimitives
    const authority = createInternalYidaSendExecutionAuthority({
      database: peer.database, context: actor, security, primitives: primitives({ security, context }),
      ...(extra ? { multiTarget: true, unboundTestTargetRefs: new Set([extra.targetRef]) } : {}),
    })
    const target = extra ? { targetRef: extra.targetRef } : {}
    // Registration examples stay separate from drafts prepared for sending.
    const draft = await authority.prepareDraft({ ...await exampleDraft(extra?.formUuid), ...target }) as YidaInitializationDraft
    expect(draft.reused).toBe(false)
    const approval = { ...target, operationId: draft.operationId, rowKey: draft.rows[0].rowKey, confirmationId: randomUUID() }
    return { approvals: authority.approvals, approval }
  }

  beforeEach(async () => {
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'))
    vi.stubEnv('ENCRYPTION_SALT', randomBytes(32).toString('hex'))
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('NO_EXTERNAL_IO') })
    flag = 'true'
    readTime = Date.now() - 60000
    first = session()
    peer = session()
    await Promise.all([first.client.connect(), peer.client.connect()])
    schema = 'yida_rotation_' + randomUUID().replaceAll('-', '')
    await first.client.query(`CREATE SCHEMA "${schema}"`)
    for (const s of [first, peer]) await s.client.query(`SET search_path TO "${schema}"; SET statement_timeout = '10s'`)
    await first.client.query(`CREATE TABLE user_roles(user_id text,role_id text);
      CREATE TABLE role_permissions(role_id text,permission_code text);
      CREATE TABLE user_permissions(user_id text,permission_code text);
      CREATE TABLE users(id text PRIMARY KEY,role text,is_active boolean,activation_status text,permissions jsonb);
      CREATE TABLE user_orgs(user_id text,org_id text,is_active boolean);
      CREATE TABLE org_isolation_rules(rule text,mode text);
      CREATE TABLE user_home_org(user_id text,org_id text);
      CREATE TABLE user_namespace_admissions(user_id text,namespace text,enabled boolean);
      CREATE TABLE subject_authorization_versions(subject_id text PRIMARY KEY,version bigint NOT NULL DEFAULT 1,updated_at timestamptz DEFAULT now())`)
    for (const id of [actor.actorId, 'other-admin']) {
      await first.client.query("INSERT INTO users VALUES($1,'admin',true,'activated','[]')", [id])
      await first.client.query('INSERT INTO user_orgs VALUES($1,$2,true)', [id, actor.tenantId])
    }
    for (const name of ['090_create_integration_yida_delivery_ledger.sql', '091_create_integration_yida_create_fence.sql',
      '092_create_integration_yida_credential_materials.sql', '093_create_integration_yida_draft_plans.sql',
      '094_create_integration_yida_approved_target.sql', '095_create_integration_yida_send_approvals.sql',
      '096_create_integration_yida_initialization.sql']) await first.client.query(readFileSync(path.resolve(__dirname, '../../migrations', name), 'utf8'))
    for (const sql of [YIDA_MULTI_TARGET_UP_SQL, YIDA_DELIVERY_AUDIT_RECEIPT_UNPARSED_UP_SQL, YIDA_SOURCE_BINDING_UP_SQL,
      YIDA_RECONCILED_EXISTING_UP_SQL, YIDA_GENERATED_LAYOUT_UP_SQL, YIDA_ACK_BUSINESS_TIMEZONE_UP_SQL, YIDA_SAVED_CONNECTIONS_UP_SQL,
      YIDA_SAVED_CONNECTION_ORGANIZATION_UP_SQL, YIDA_TARGET_REANCHORS_UP_SQL, YIDA_RECONCILIATION_GENERATION_UP_SQL,
      YIDA_CONFIG_ACTIONS_UP_SQL, YIDA_RECONCILIATION_COUNT_KEYS_UP_SQL.replaceAll('public.', `"${schema}".`)]) await first.client.query(sql)
    const createBinding = (await load('yida-initialization-producer.mjs')).createYidaInitializationBinding as
      (options: { security: typeof security }) => YidaInitializationRuntimeBinding
    binding = createBinding({ security })
    runtime = await init(first)
    other = await init(peer)
    const database = first.database
    probe = createYidaConnectionTestRuntime({ database, fetch: globalThis.fetch, readEnablement: enabled,
      readSavedConnectionsEnablement: enabled, readFormFieldsEnablement: enabled, resolveSavedConnection,
      verifyBinding: runtime.verifyBinding })
    // Only the remote read is synthetic. The host resolves, fingerprints and ages the real saved connection.
    await probe.createPluginCapability().activate({ createConnectionProbe: () => ({ probe: vi.fn(),
      async probeForm() { return Object.freeze({ outcome: 'ok', form: Object.freeze({ outcome: 'ok', fields: Object.freeze([]) }) }) },
    }) })
    saved = createYidaSavedConnectionRuntime({ database, security, readEnablement: enabled, hasVerifiedConnection: () => true })
    anchor = (await provisionYidaInitializationAnchor({ database }, { ownerId: actor.actorId, tenantId: actor.tenantId })).commandId
    const draft = await exampleDraft()
    form = draft.config.target
    const initialized = await runtime.initialize(actor, { commandId: anchor, material: material(1), draft,
      attestation: { kind: 'owner-reviewed-target', executionIdentity: material(1).userId, reviewRef: 'synthetic-review' } })
    expect(initialized.draft?.rows[0]?.rowKey).toEqual(expect.any(String))
    targetRef = (await runtime.targets(actor)).targets[0].targetRef
    input = await save(2)
  })
  afterEach(async () => {
    try {
      await Promise.all([runtime?.stop(), other?.stop(), probe?.stop()])
      if (schema) await first.client.query(`DROP SCHEMA "${schema}" CASCADE`)
      expect(globalThis.fetch).not.toHaveBeenCalled()
    } finally {
      await Promise.all([first.client.end(), peer.client.end()])
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
    }
  })

  it('logs creation, replacement and revocation under the actual member, including the retained version', async () => {
    const operator = { ...actor, actorId: 'other-admin' }
    await first.client.query("INSERT INTO user_roles VALUES($1,'yida_members')", [operator.actorId])
    await first.client.query("INSERT INTO role_permissions VALUES('yida_members','admin:yida-operate')")
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    const { connectionId } = await saved.save(operator, { name: 'synthetic-private-name', appType: form.appType, material: material(3) })
    first.state.failAfter = 'integration_yida_config_actions'
    const replace = () => saved.replace(operator, connectionId, { expectedVersion: 1, material: material(4) })
    await expect(replace()).rejects.toThrow('YIDA_SAVED_CONNECTION_UNAVAILABLE')
    expect((await replace()).version).toBe(2)
    await saved.revoke(operator, connectionId, { expectedVersion: 2 })
    const { rows } = await first.client.query('SELECT * FROM integration_yida_config_actions WHERE connection_id=$1 ORDER BY action', [connectionId])
    const scope = { id: expect.any(String), created_at: expect.any(Date), tenant_id: actor.tenantId, owner_id: actor.actorId,
      operator_id: operator.actorId, connection_id: connectionId, target_ref: null, command_id: null, outcome: 'committed', run_updated_at: null }
    expect(rows).toEqual([
      { ...scope, action: 'create_connection', result_version: 1 },
      { ...scope, action: 'replace_connection', result_version: 2 },
      { ...scope, action: 'revoke_connection', result_version: 2 },
    ])
  })

  it('recovers a lost commit, rotates 1 → 2 → 3, then replays the first result after revocation', async () => {
    await testForm()
    await startRun()
    first.state.loseReply = true
    await refusal(rotate(), 'UNAVAILABLE')
    const result = { commandId: input.commandId, targetRef, credentialGeneration: 2 }
    expect(await rotate()).toEqual(result)
    expect(await state()).toMatchObject({ generation: 2, changes: 1, audits: 1, abandoned: 'ABORTED' })
    const next = await save(3)
    await testForm(next)
    expect(await rotate(next)).toEqual({ commandId: next.commandId, targetRef, credentialGeneration: 3 })
    await saved.revoke(actor, input.connectionId, { expectedVersion: 1 })
    expect(await rotate()).toEqual(result)
    for (const patch of [{ expectedGeneration: 2 }, { connectionId: next.connectionId }, { executor: next.executor }]) {
      await refusal(rotate({ ...input, ...patch }), 'COMMAND_CONFLICT')
    }
    expect(await state()).toMatchObject({ generation: 3, audits: 2, changes: 2 })
    const audit = await first.client.query(`SELECT actor_id,target_ref,old_generation,new_generation,created_at IS NOT NULL AS stamped
      FROM integration_yida_target_reanchors ORDER BY new_generation`)
    expect(audit.rows).toEqual([1, 2].map(n => ({ actor_id: actor.actorId, target_ref: targetRef,
      old_generation: n, new_generation: n + 1, stamped: true })))
    const actions = await first.client.query(`SELECT tenant_id,owner_id,operator_id,target_ref,command_id,result_version
      FROM integration_yida_config_actions WHERE action='change_credential' ORDER BY result_version`)
    expect(actions.rows).toEqual([input, next].map(change => ({ tenant_id: actor.tenantId, owner_id: actor.actorId,
      operator_id: actor.actorId, target_ref: targetRef, command_id: change.commandId, result_version: change.expectedGeneration + 1 })))
    expect((await runtime.status(actor)).credentialGeneration).toBe(3)
  })

  it('refuses rollback after the first re-anchor even without any reconciliation runs', async () => {
    await testForm()
    expect((await rotate()).credentialGeneration).toBe(2)
    await expect(first.client.query(YIDA_RECONCILIATION_GENERATION_DOWN_SQL))
      .rejects.toMatchObject({ code: '55000', message: 'YIDA_TARGET_REANCHORS_PRESENT' })
    expect((await first.client.query('SELECT credential_generation FROM integration_yida_reconciliation_runs')).rows).toEqual([])
    expect(await state()).toMatchObject({ generation: 2, changes: 1 })
  })

  it('refuses OFF before a transaction, a different admin, revoked authority and invalid selections', async () => {
    const before = first.state.transactions
    flag = 'TRUE'
    await refusal(rotate(), 'DISABLED')
    expect(first.state.transactions).toBe(before)
    flag = 'true'
    await refusal(runtime.rotateCredentials({ ...actor, actorId: 'other-admin' }, input), 'DENIED')
    await refusal(rotate({ ...input, targetRef: randomUUID() }), 'TARGET_UNAVAILABLE')
    await refusal(rotate({ ...input, expectedGeneration: 2 }), 'GENERATION_CHANGED')
    await refusal(rotate({ ...input, executor: input.executor.toUpperCase() }), 'EXECUTOR_MISMATCH')
    await refusal(rotate(await save(2, { appType: 'other-app' })), 'APP_MISMATCH')
    await refusal(rotate(await save(2, { organizationId: 'another' })), 'ORGANIZATION_MISMATCH')
    await saved.revoke(actor, input.connectionId, { expectedVersion: 1 })
    await refusal(rotate(), 'CONNECTION_REVOKED')
    await first.client.query("UPDATE users SET role='user' WHERE id=$1", [actor.actorId])
    await refusal(rotate(), 'DENIED')
    expect(await state()).toMatchObject({ generation: 1, changes: 0, audits: 0 })
  })

  it('requires the recent read for this connection, form and material, and refuses unchanged credentials', async () => {
    await refusal(rotate(), 'CONNECTION_TEST_REQUIRED')
    await testForm(input, 'other-form')
    await refusal(rotate(), 'CONNECTION_TEST_REQUIRED')
    await testForm()
    await refusal(rotate(await save(2)), 'CONNECTION_TEST_REQUIRED')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(readTime + 900001)
    try { await refusal(rotate(), 'CONNECTION_TEST_REQUIRED') } finally { clock.mockRestore() }
    await saved.replace(actor, input.connectionId, { expectedVersion: 1, material: { ...material(2), appSecret: randomUUID() } })
    await refusal(rotate(), 'CONNECTION_TEST_REQUIRED')
    const same = { ...await save(1), expectedGeneration: 1 }
    await testForm(same)
    await refusal(rotate(same), 'SAME_CREDENTIALS')
    expect(await state()).toMatchObject({ generation: 1, changes: 0, audits: 0 })
  })

  async function registerAdditionalForm() {
    const draft = await exampleDraft('other-form')
    const { registered } = await runtime.registerTarget(actor, { commandId: randomUUID(), material: material(1), draft,
      attestation: { kind: 'owner-reviewed-target', executionIdentity: material(1).userId, reviewRef: 'review', organizationId: 'org' } })
    expect(registered?.slot).toBe(2)
    expect(registered?.draft.rows[0]?.rowKey).toEqual(expect.any(String))
    return { ...registered!, formUuid: draft.config.target.formUuid }
  }

  it('changes only a named additional form and matches both presence and value of the organization', async () => {
    const { targetRef: extra, formUuid } = await registerAdditionalForm()
    await refusal(rotate({ ...input, targetRef: extra }), 'ORGANIZATION_MISMATCH')
    await refusal(rotate({ ...await save(2, { organizationId: 'different' }), targetRef: extra }), 'ORGANIZATION_MISMATCH')
    const change = { ...await save(2, { organizationId: 'org' }), targetRef: extra }
    await testForm(change)
    await refusal(rotate(change), 'CONNECTION_TEST_REQUIRED')
    await testForm(change, formUuid)
    await startRun()
    const { approvals, approval } = await prepareApproval()
    const grant = await approvals.approve(approval)
    await approvals.admit({ grantId: grant.grantId, submissionId: randomUUID() })
    expect(await rotate(change)).toEqual({ commandId: change.commandId, targetRef: extra, credentialGeneration: 2 })
    await refusal(rotate({ ...change, targetRef }), 'COMMAND_CONFLICT')
    expect((await runtime.targets(actor)).targets.map(item => item.credentialGeneration)).toEqual([undefined, 2])
    expect(await state()).toMatchObject({ generation: 1, abandoned: null, admissions: 1 })
  })

  it.each(['integration_yida_reconciliation_runs', 'integration_yida_credential_materials',
    'integration_yida_credential_audit', 'integration_yida_target_reanchors', 'integration_yida_config_actions'])('rolls back after writing %s', async table => {
    await testForm()
    await startRun()
    const before = await state()
    first.state.failAfter = table
    await refusal(rotate(), 'UNAVAILABLE')
    expect(first.state.failAfter).toBe('')
    expect(await state()).toEqual(before)
    expect((await first.client.query("SELECT * FROM integration_yida_config_actions WHERE action='change_credential'")).rows).toEqual([])
    expect((await rotate()).credentialGeneration).toBe(2)
  })

  it.each([
    { status: 'prepared', ageMs: 299999 },
    { status: 'prepared', ageMs: 300000 },
    { status: 'dispatching', ageMs: 600000 },
  ])('checks a $status delivery $ageMs ms after grant expiry', async ({ status, ageMs }) => {
    await testForm()
    const { approvals, approval } = await prepareApproval()
    const { grantId, expiresAt } = await approvals.approve({ ...approval, ttlMs: 60000 })
    const send = { grantId, submissionId: randomUUID() }
    const admitted = await approvals.admit(send)
    first.state.clockMs = expiresAt + ageMs
    if (status === 'dispatching') {
      await first.client.query(`UPDATE integration_yida_delivery_ledger SET status='dispatching',claim_token=$1,claim_actor_id=$2
        WHERE id=$3`, ['d'.repeat(64), actor.actorId, admitted.ledgerId])
      await refusal(rotate(), 'SENDING_IN_PROGRESS')
    } else if (ageMs === 299999) {
      await refusal(rotate(), 'OPEN_AUTHORIZATIONS')
    } else {
      expect((await rotate()).credentialGeneration).toBe(2)
      await expect(approvals.admit(send)).rejects.toThrow('YIDA_SEND_APPROVAL_CONFLICT')
      const ledger = await first.client.query('SELECT status,credential_generation FROM integration_yida_delivery_ledger')
      expect(ledger.rows).toEqual([{ status: 'prepared', credential_generation: 1 }])
    }
  })

  async function waitForBlock(holder: typeof first, pid: number) {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const { rows } = await holder.client.query('SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [pid])
      if (rows[0].blocked) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error('SYNTHETIC_LOCK_NOT_OBSERVED')
  }

  it('a returning page and additional registration both complete with rotation off', async () => {
    flag = 'false'
    const { createDb } = createRequire(import.meta.url)('../../../../plugins/plugin-integration-core/lib/db.cjs')
    const db = createDb({ database: { ...peer.database, query: peer.client.query.bind(peer.client) } })
    const createPort = (await load('yida-reconciliation-port.mjs')).createYidaReconciliationPort as
      (options: Record<string, unknown>) => { step(request: Record<string, unknown>): Promise<unknown> }
    const pid = (await first.client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    let registration: Promise<string> | undefined
    const port = createPort({ db, security, context: { ...context, actorId: actor.actorId },
      readEnablement: enabled, readProjectSheetsEnablement: () => 'false',
      async fetch(url: string) {
        if (url.endsWith('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'synthetic-token', expireIn: 3600 }))
        if (!url.endsWith('/instances/advances/query')) throw new Error('SYNTHETIC_UNEXPECTED_FETCH')
        // Pause only the returning page, after it locks slot 1 but before it requests the draft.
        peer.state.afterTargetLock = async () => {
          peer.state.afterTargetLock = undefined
          registration = outcome(registerAdditionalForm())
          await waitForBlock(peer, pid)
        }
        return new Response(JSON.stringify({ pageNumber: 1, totalCount: 0, data: [] }))
      },
    })
    const page = await port.step({ commandId: randomUUID(), mode: 'register', projectNo: 'DEMO-P1', projectKeyTarget: 'project',
      expectedKeyTargets: ['project', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode'] })
    expect(await registration).toBe('ok')
    expect(page).toMatchObject({ status: 'completed', pagesDone: 1, targetRef })
  })

  // Start the contender with the winner still inside its transaction. Verify an actual PG
  // blocker on the other connection before allowing the winner to commit.
  async function race(holder: typeof first, waiter: typeof peer, win: () => Promise<unknown>, wait: () => Promise<unknown>) {
    const pid = (await waiter.client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    let loser!: Promise<string>
    holder.state.beforeCommit = async () => {
      holder.state.beforeCommit = undefined
      loser = outcome(wait())
      await waitForBlock(holder, pid)
    }
    await win()
    return loser
  }
  it('serializes two commands for one expected generation', async () => {
    await testForm()
    expect(await race(first, peer, rotate, () => other.rotateCredentials(actor, { ...input, commandId: randomUUID() })))
      .toBe('YIDA_INITIALIZATION_GENERATION_CHANGED')
    expect(await state()).toMatchObject({ generation: 2, changes: 1, audits: 1 })
  })
  it.each([
    { slot: 1, winner: 'rotation' }, { slot: 1, winner: 'admission' },
    { slot: 2, winner: 'rotation' }, { slot: 2, winner: 'admission' },
  ])('serializes send admission and change on slot $slot with $winner first', async ({ slot, winner }) => {
    const extra = slot === 2 ? await registerAdditionalForm() : undefined
    const change = extra ? { ...await save(2, { organizationId: 'org' }), targetRef: extra.targetRef } : input
    await testForm(change, extra?.formUuid)
    const { approvals: sender, approval } = await prepareApproval(extra)
    const { grantId, targetRef: grantTarget } = await sender.approve(approval)
    expect(grantTarget).toBe(change.targetRef)
    const admit = () => sender.admit({ grantId, submissionId: randomUUID() })
    const rotateTarget = () => rotate(change)
    if (winner === 'rotation') {
      expect(await race(first, peer, rotateTarget, admit)).toBe('YIDA_SEND_APPROVAL_CONFLICT')
      expect(await sender.inspect({ grantId })).toMatchObject({ remainingAttempts: 0, status: 'expired' })
      expect(await state(slot)).toMatchObject({ generation: 2, admissions: 0 })
    } else {
      expect(await race(peer, first, admit, rotateTarget)).toBe('YIDA_INITIALIZATION_OPEN_AUTHORIZATIONS')
      expect(await state(slot)).toMatchObject({ generation: 1, admissions: 1 })
    }
  })
})
