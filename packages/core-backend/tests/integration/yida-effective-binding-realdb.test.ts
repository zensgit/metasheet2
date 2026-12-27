import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { YIDA_MULTI_TARGET_UP_SQL } from '../../src/db/migrations/zzzz20261103130000_add_integration_yida_multi_target_slots'
import { YIDA_SOURCE_BINDING_UP_SQL } from '../../src/db/migrations/zzzz20261106110300_add_integration_yida_source_binding'
import { createYidaBindingResolver, type YidaBindingVerifier } from '../../src/integration/yida-effective-binding'
import { provisionYidaInitializationAnchor } from '../../src/integration/yida-initialization-bootstrap'
import { createYidaInitializationRuntime, type YidaInitializationActor, type YidaInitializationRuntimeBinding } from '../../src/integration/yida-initialization-runtime'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { PluginRuntimeSecurityService } from '../../src/security/plugin-runtime-security-service'

const importNative = createRequire(import.meta.url)('../utils/yida-native-module-import.cjs') as (url: string) => Promise<Record<string, unknown>>
const load = (name: string) => importNative(pathToFileURL(path.resolve(__dirname, '../../../../plugins/plugin-integration-core/lib', name)).href)
const actor: YidaInitializationActor = { actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null }

it('sentinel: real binding proof requires EXPECT_DB=1 and dedicated DATABASE_URL', () => {
  expect(process.env.EXPECT_DB).toBe('1')
  expect(Boolean(process.env.DATABASE_URL)).toBe(true)
})
const realdb = process.env.EXPECT_DB === '1' && process.env.DATABASE_URL ? describe : describe.skip
realdb('YiDa generation-one binding with live ACL and native stores', () => {
  let client: Client, schema: string, commandId: string
  let runtime: ReturnType<typeof createYidaInitializationRuntime>, resolve: ReturnType<typeof createYidaBindingResolver>
  let binding: YidaInitializationRuntimeBinding
  let example: () => { config: { target: { formUuid: string } }; text: string }
  const reads: string[] = []
  const database = { async transaction<T>(work: (trx: Queryable) => Promise<T>) {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    try {
      const result = await work({ query: (sql, params) => client.query(sql, params) })
      await client.query('COMMIT')
      return result
    } catch (error) { await client.query('ROLLBACK'); throw error }
  } }
  function read(selector: Parameters<typeof resolve>[2], principal = actor) {
    return database.transaction(trx => resolve({ query(sql, params) {
      reads.push(sql)
      return trx.query(sql, params)
    } }, principal, selector, selector.kind === 'anchor' ? 'inspect' : 'use'))
  }
  function input(id: string, form: string) {
    const { config, text } = example()
    config.target.formUuid = form
    const material = { appKey: 'synthetic-key', appSecret: 'synthetic-secret', systemToken: 'synthetic-token', userId: 'synthetic-executor' }
    return { commandId: id, material, draft: { config, rowsText: text, allocation: { mode: 'original' } },
      attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-review', executionIdentity: material.userId } }
  }
  beforeEach(async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('NO_EXTERNAL_IO') })
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'))
    vi.stubEnv('ENCRYPTION_SALT', randomBytes(32).toString('hex'))
    reads.length = 0
    client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 })
    await client.connect()
    schema = 'yida_binding_' + randomUUID().replaceAll('-', '')
    await client.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}";
      CREATE TABLE user_roles(user_id text,role_id text);
      CREATE TABLE role_permissions(role_id text,permission_code text);
      CREATE TABLE user_permissions(user_id text,permission_code text);
      CREATE TABLE users(id text PRIMARY KEY,role text,is_active boolean,activation_status text,permissions jsonb);
      CREATE TABLE user_orgs(user_id text,org_id text,is_active boolean);
      CREATE TABLE org_isolation_rules(rule text,mode text);
      CREATE TABLE user_home_org(user_id text,org_id text);
      CREATE TABLE user_namespace_admissions(user_id text,namespace text,enabled boolean)`)
    for (const name of ['090_create_integration_yida_delivery_ledger.sql', '091_create_integration_yida_create_fence.sql',
      '092_create_integration_yida_credential_materials.sql', '093_create_integration_yida_draft_plans.sql',
      '094_create_integration_yida_approved_target.sql', '095_create_integration_yida_send_approvals.sql',
      '096_create_integration_yida_initialization.sql']) await client.query(readFileSync(path.resolve(__dirname, '../../migrations', name), 'utf8'))
    await client.query(YIDA_MULTI_TARGET_UP_SQL)
    await client.query(YIDA_SOURCE_BINDING_UP_SQL)
    for (const id of [actor.actorId, 'second-admin']) {
      await client.query("INSERT INTO users VALUES($1,'admin',true,'activated','[]')", [id])
      await client.query("INSERT INTO user_orgs VALUES($1,$2,true),($1,'other-tenant',true)", [id, actor.tenantId])
    }
    const service = new PluginRuntimeSecurityService()
    const security = Object.freeze({ encrypt: service.encrypt.bind(service), decrypt: service.decrypt.bind(service) })
    const createBinding = (await load('yida-initialization-producer.mjs')).createYidaInitializationBinding as
      (options: { security: typeof security }) => YidaInitializationRuntimeBinding
    const createVerifier = (await load('yida-approved-target-store.mjs')).createInternalYidaBindingVerifier as
      (options: { security: typeof security }) => YidaBindingVerifier
    example = (await load('yida-static-plan.mjs')).createYidaProtocolExample as typeof example
    binding = createBinding({ security })
    resolve = createYidaBindingResolver(createVerifier({ security }))
    runtime = createYidaInitializationRuntime({ database, security, readMultiTargetEnablement: () => 'true', readFormFieldsEnablement: () => 'false' })
    await runtime.createPluginCapability().activate(binding)
    commandId = (await provisionYidaInitializationAnchor({ database }, { tenantId: actor.tenantId, ownerId: actor.actorId })).commandId
  })
  afterEach(async () => {
    try {
      await runtime?.stop()
      if (schema) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
      expect(globalThis.fetch).not.toHaveBeenCalled()
      expect(reads.filter(sql => !/^\s*SELECT\b/iu.test(sql))).toEqual([])
    } finally { await client.end(); vi.restoreAllMocks(); vi.unstubAllEnvs() }
  })

  it('reads the empty anchor, then both registered forms and their distinct original drafts', async () => {
    const identity = { tenantId: actor.tenantId, workspaceId: null, fixedOwnerId: actor.actorId, actingUserId: actor.actorId }
    expect(await read({ kind: 'anchor' })).toMatchObject({ ...identity, kind: 'anchor' })
    const first = await runtime.initialize(actor, input(commandId, 'FORM-FIRST'))
    const { targets, registered } = await runtime.registerTarget(actor, input(randomUUID(), 'FORM-SECOND'))
    for (const { slot, targetRef } of targets) {
      const result = await read({ kind: 'target', targetRef })
      expect(result).toMatchObject({ ...identity, kind: 'target', slot, targetRef, credentialGeneration: 1,
        draftTargetRef: slot === 1 ? first.draft!.targetRef : registered!.draft.targetRef, evidenceStatus: 'current' })
      if (slot === 1) expect(await read({ kind: 'first' })).toEqual(result)
    }
    expect(targets.map(target => target.slot)).toEqual([1, 2])
    await expect(read({ kind: 'target', targetRef: randomUUID() })).rejects.toThrow('YIDA_BINDING_UNAVAILABLE')
    await client.query(`UPDATE integration_yida_credential_materials SET status='revoked',material_encrypted=NULL
      WHERE credential_ref IN (SELECT credential_ref FROM integration_yida_target_registrations)`)
    await expect(read({ kind: 'target', targetRef: registered!.targetRef })).rejects.toThrow('YIDA_BINDING_UNAVAILABLE')
  })
  it('rejects a native target without its receipt, another admin, another tenant and lost authority', async () => {
    const producer = binding.createInitializationProducer(actor)
    await database.transaction(trx => producer.initializeInTransaction(trx, input(commandId, 'FORM-FIRST')))
    await expect(read({ kind: 'first' })).rejects.toThrow('YIDA_BINDING_UNAVAILABLE')
    for (const principal of [{ ...actor, actorId: 'second-admin' }, { ...actor, tenantId: 'other-tenant' }]) {
      await expect(read({ kind: 'anchor' }, principal)).rejects.toThrow('YIDA_BINDING_UNAVAILABLE')
    }
    await client.query("UPDATE users SET role='user' WHERE id=$1", [actor.actorId])
    await expect(read({ kind: 'anchor' })).rejects.toThrow('YIDA_BINDING_UNAVAILABLE')
  })
})
