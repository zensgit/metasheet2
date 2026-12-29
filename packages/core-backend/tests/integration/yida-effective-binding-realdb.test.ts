import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { YIDA_SUBJECT_ENSURE } from '../utils/yida-subject-version'
import { YIDA_MULTI_TARGET_UP_SQL } from '../../src/db/migrations/zzzz20261103130000_add_integration_yida_multi_target_slots'
import { YIDA_SOURCE_BINDING_UP_SQL } from '../../src/db/migrations/zzzz20261106110300_add_integration_yida_source_binding'
import { YIDA_SAVED_CONNECTIONS_UP_SQL } from '../../src/db/migrations/zzzz20261204100000_create_integration_yida_saved_connections'
import { YIDA_TARGET_REANCHORS_DOWN_SQL, YIDA_TARGET_REANCHORS_UP_SQL } from '../../src/db/migrations/zzzz20261227210000_create_integration_yida_target_reanchors'
import { YIDA_CONFIG_ACTIONS_UP_SQL } from '../../src/db/migrations/zzzz20261228100000_create_integration_yida_config_actions'
import { createYidaBindingResolver, type YidaBindingVerifier } from '../../src/integration/yida-effective-binding'
import { provisionYidaInitializationAnchor } from '../../src/integration/yida-initialization-bootstrap'
import { createYidaInitializationRuntime, type YidaInitializationActor, type YidaInitializationRuntimeBinding } from '../../src/integration/yida-initialization-runtime'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { PluginRuntimeSecurityService } from '../../src/security/plugin-runtime-security-service'

const importNative = createRequire(import.meta.url)('../utils/yida-native-module-import.cjs') as (url: string) => Promise<Record<string, unknown>>
const load = (name: string) => importNative(pathToFileURL(path.resolve(__dirname, '../../../../plugins/plugin-integration-core/lib', name)).href)
const actor: YidaInitializationActor = { actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null }
const identity = { tenantId: actor.tenantId, workspaceId: null, fixedOwnerId: actor.actorId, actingUserId: 'second-admin' }
const organizationId = 'synthetic-organization'
type Target = { targetRef: string; credentialRef: string }
function change({ targetRef, credentialRef }: Target, expectedGeneration = 1) {
  const executionIdentity = `synthetic-executor-${expectedGeneration + 1}`
  const material = { appKey: 'synthetic-next-key', appSecret: randomUUID(), systemToken: randomUUID(), userId: executionIdentity }
  return { commandId: randomUUID(), targetRef, credentialRef, expectedGeneration, material, executionIdentity, organizationId }
}
type Reanchor = (trx: Queryable, principal: typeof identity, request: ReturnType<typeof change>) =>
  Promise<Target & { credentialGeneration: number; commandId: string }>

it('sentinel: real binding proof requires EXPECT_DB=1 and dedicated DATABASE_URL', () => {
  expect(process.env.EXPECT_DB).toBe('1')
  expect(Boolean(process.env.DATABASE_URL)).toBe(true)
})
const realdb = process.env.EXPECT_DB === '1' && process.env.DATABASE_URL ? describe : describe.skip
realdb('YiDa effective binding with live ACL and native stores', () => {
  let client: Client, schema: string, commandId: string
  let runtime: ReturnType<typeof createYidaInitializationRuntime>, resolve: ReturnType<typeof createYidaBindingResolver>
  let binding: YidaInitializationRuntimeBinding
  let reanchor: Reanchor
  let example: () => { config: { target: { formUuid: string } }; text: string }
  const reads: string[] = []
  async function transaction<T>(work: (trx: Queryable) => Promise<T>, connection = client) {
    await connection.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    try {
      const result = await work({ query: (sql, params) => connection.query(sql, params) })
      await connection.query('COMMIT')
      return result
    } catch (error) { await connection.query('ROLLBACK'); throw error }
  }
  const database = { transaction }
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
  async function registerPair() {
    const first = input(commandId, 'FORM-FIRST'), original = input(randomUUID(), 'FORM-SECOND')
    await runtime.initialize(actor, { ...first, attestation: { ...first.attestation, organizationId } })
    const { registered } = await runtime.registerTarget(actor, {
      ...original, attestation: { ...original.attestation, organizationId },
    })
    const selector = { kind: 'target' as const, targetRef: registered!.targetRef }
    const target = await read(selector)
    if (target.kind !== 'target' || target.slot !== 2) throw new Error('SYNTHETIC_TARGET_REQUIRED')
    return { target, selector, original }
  }
  function append(request: ReturnType<typeof change>, seal: string) {
    return client.query(`INSERT INTO integration_yida_target_reanchors
      (command_id,target_ref,credential_ref,tenant_id,owner_id,actor_id,old_generation,new_generation,evidence_encrypted,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'2000-01-01') RETURNING created_at > '2000-01-02' AS stamped`,
    [request.commandId, request.targetRef, request.credentialRef, identity.tenantId, identity.fixedOwnerId, identity.actingUserId,
      request.expectedGeneration, request.expectedGeneration + 1, seal])
  }
  async function snapshot(credentialRef: string) {
    const { rows } = await client.query<{ generation: number; material_encrypted: string; changes: number; records: number }>(
      `SELECT generation,material_encrypted,
      (SELECT count(*)::int FROM integration_yida_credential_audit WHERE credential_ref=$1 AND event='rotate') AS changes,
      (SELECT count(*)::int FROM integration_yida_target_reanchors WHERE credential_ref=$1) AS records
      FROM integration_yida_credential_materials WHERE credential_ref=$1`, [credentialRef])
    const { material_encrypted: encrypted, ...counts } = rows[0]
    return { ...counts, digest: createHash('sha256').update(encrypted).digest('hex') }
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
      CREATE TABLE subject_authorization_versions(subject_id text PRIMARY KEY,version bigint NOT NULL DEFAULT 1);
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
    await client.query(YIDA_TARGET_REANCHORS_UP_SQL)
    await client.query(YIDA_SAVED_CONNECTIONS_UP_SQL)
    await client.query(YIDA_CONFIG_ACTIONS_UP_SQL)
    for (const id of [actor.actorId, 'second-admin']) {
      await client.query("INSERT INTO users VALUES($1,'admin',true,'activated','[]')", [id])
      await client.query("INSERT INTO user_orgs VALUES($1,$2,true),($1,'other-tenant',true)", [id, actor.tenantId])
    }
    const service = new PluginRuntimeSecurityService()
    const security = Object.freeze({ encrypt: service.encrypt.bind(service), decrypt: service.decrypt.bind(service) })
    const createBinding = (await load('yida-initialization-producer.mjs')).createYidaInitializationBinding as
      (options: { security: typeof security }) => YidaInitializationRuntimeBinding
    const targets = await load('yida-approved-target-store.mjs')
    const createVerifier = targets.createInternalYidaBindingVerifier as (options: { security: typeof security }) => YidaBindingVerifier
    const createWriter = targets.createInternalYidaTargetReanchorWriter as (options: { security: typeof security }) => Reanchor
    example = (await load('yida-static-plan.mjs')).createYidaProtocolExample as typeof example
    binding = createBinding({ security })
    resolve = createYidaBindingResolver(createVerifier({ security }))
    reanchor = createWriter({ security })
    runtime = createYidaInitializationRuntime({ database, security, readMultiTargetEnablement: () => 'true', readFormFieldsEnablement: () => 'false' })
    await runtime.createPluginCapability().activate(binding)
    commandId = (await provisionYidaInitializationAnchor({ database }, { tenantId: actor.tenantId, ownerId: actor.actorId })).commandId
  })
  afterEach(async () => {
    try {
      await runtime?.stop()
      if (schema) await client.query(`DROP SCHEMA "${schema}" CASCADE`)
      expect(globalThis.fetch).not.toHaveBeenCalled()
      expect(reads.filter(sql => sql !== YIDA_SUBJECT_ENSURE && !/^\s*SELECT\b/iu.test(sql))).toEqual([])
    } finally { await client.end(); vi.restoreAllMocks(); vi.unstubAllEnvs() }
  })

  it('logs the first seal and the next appointed operator’s registration once, against permanent targets', async () => {
    await runtime.initialize(actor, input(commandId, 'FORM-FIRST'))
    const operator = { ...actor, actorId: 'second-admin' }
    await client.query("INSERT INTO user_roles VALUES($1,'yida_members')", [operator.actorId])
    await client.query("INSERT INTO role_permissions VALUES('yida_members','admin:yida-operate')")
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    const second = input(randomUUID(), 'FORM-SECOND')
    const { targets } = await runtime.registerTarget(operator, second)
    await expect(runtime.registerTarget(operator, second)).rejects.toThrow('YIDA_INITIALIZATION_CONFLICT')
    const { rows } = await client.query(`SELECT action,tenant_id,owner_id,operator_id,target_ref,connection_id,
      command_id,result_version,outcome FROM integration_yida_config_actions ORDER BY action`)
    const scope = { tenant_id: actor.tenantId, owner_id: actor.actorId, result_version: 1, connection_id: null, outcome: 'committed' }
    expect(rows).toEqual([
      { ...scope, action: 'initialize', operator_id: actor.actorId, target_ref: targets[0].targetRef, command_id: commandId },
      { ...scope, action: 'register_target', operator_id: operator.actorId, target_ref: targets[1].targetRef, command_id: second.commandId },
    ])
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
    const listed = [targets[0], { ...targets[1], credentialUnavailable: true }]
    expect((await runtime.targets(actor)).targets).toEqual(listed)
    const added = await runtime.registerTarget(actor, input(randomUUID(), 'FORM-THIRD'))
    expect(added.targets).toEqual([...listed, { slot: 3, targetRef: added.registered!.targetRef,
      appType: targets[0].appType, formUuid: 'FORM-THIRD' }])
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

  it('keeps the original receipt and slot, admitting only the current material across 1 → 2 → 3', async () => {
    const { target, selector, original } = await registerPair()
    const first = await read({ kind: 'first' })
    const producer = binding.createInitializationProducer(actor)
    const matches = (material: typeof original.material) => transaction(trx => producer.verifyTargetConnectionInTransaction!(trx, {
      targetRef: target.targetRef, config: original.draft.config, organizationId, material,
    }))
    const old = [original.material]
    expect(await matches(original.material)).toBe(true)
    for (const generation of [2, 3]) {
      const request = change(target, generation - 1)
      const result = await transaction(trx => reanchor(trx, identity, request))
      expect(result).toEqual({ targetRef: target.targetRef, credentialRef: target.credentialRef,
        credentialGeneration: generation, commandId: request.commandId })
      expect(await read(selector)).toEqual({ ...target, credentialGeneration: generation })
      expect((await runtime.targets(actor)).targets.map(item => item.credentialGeneration)).toEqual([undefined, generation])
      expect(await matches(request.material)).toBe(true)
      for (const prior of old) expect(await matches(prior)).toBe('CREDENTIAL_MISMATCH')
      old.push(request.material)
    }
    expect(await read({ kind: 'first' })).toEqual(first)
    const { rows } = await client.query(`SELECT r.old_generation,r.new_generation,r.owner_id,r.actor_id,a.actor_id AS audit_actor
      FROM integration_yida_target_reanchors r JOIN integration_yida_credential_audit a
      ON a.credential_ref=r.credential_ref AND a.generation=r.new_generation AND a.event='rotate'
      WHERE r.target_ref=$1 ORDER BY r.new_generation`, [target.targetRef])
    expect(rows).toEqual([2, 3].map(generation => ({ old_generation: generation - 1, new_generation: generation,
      owner_id: identity.fixedOwnerId, actor_id: identity.actingUserId, audit_actor: identity.actingUserId })))
  })

  it.each(['gap', 'foreign seal', 'damaged seal', 'ahead'])('refuses a chain with %s even with a valid last seal', async fault => {
    const { target, selector } = await registerPair()
    const first = await read({ kind: 'first' })
    if (first.kind !== 'target') throw new Error('SYNTHETIC_TARGET_REQUIRED')
    const second = change(target), third = change(target, 2)
    // Generate authentic synthetic ciphertext, then roll back and replay incomplete evidence.
    // No trigger is disabled, and no permanent record is edited to simulate a bad history.
    await transaction(async trx => {
      async function capture(request: ReturnType<typeof change>) {
        await reanchor(trx, identity, request)
        const { rows } = await client.query(`SELECT material_encrypted,evidence_encrypted
          FROM integration_yida_credential_materials JOIN integration_yida_target_reanchors USING (credential_ref)
          WHERE command_id=$1`, [request.commandId])
        return rows[0] as { material_encrypted: string; evidence_encrypted: string }
      }
      await client.query('SAVEPOINT original')
      let foreign = ''
      if (fault === 'foreign seal') {
        foreign = (await capture({ ...second, targetRef: first.targetRef, credentialRef: first.credentialRef })).evidence_encrypted
        await client.query('ROLLBACK TO original')
      }
      const two = await capture(second), three = await capture(third)
      await client.query('ROLLBACK TO original')
      if (fault !== 'ahead') {
        for (const [generation, sealed] of [[2, two], [3, three]] as const) {
          await client.query(`UPDATE integration_yida_credential_materials SET generation=$1,material_encrypted=$2
            WHERE credential_ref=$3`, [generation, sealed.material_encrypted, target.credentialRef])
          await client.query(`INSERT INTO integration_yida_credential_audit (id,credential_ref,generation,event,status,actor_id)
            VALUES ($1,$2,$3,'rotate','current',$4)`, [randomUUID(), target.credentialRef, generation, identity.actingUserId])
        }
      }
      if (fault !== 'gap') await append(second, foreign || (fault === 'damaged seal' ? 'enc:damaged' : two.evidence_encrypted))
      await append(third, three.evidence_encrypted)
    })
    await expect(read(selector)).rejects.toThrow('YIDA_BINDING_UNAVAILABLE')
    const { targets } = await runtime.targets(actor)
    expect(targets).toMatchObject([{ slot: 1, targetRef: first.targetRef }, { slot: 2, targetRef: target.targetRef, credentialUnavailable: true }])
    expect(targets[0]).not.toHaveProperty('credentialUnavailable')
    expect(targets[1]).not.toHaveProperty('credentialGeneration')
    expect(targets[1]).not.toHaveProperty('credentialChangedAt')
    const next = change(target, fault === 'ahead' ? 1 : 3)
    await expect(transaction(trx => reanchor(trx, identity, next))).rejects.toThrow('YIDA_APPROVED_TARGET_UNAVAILABLE')
    expect(await read({ kind: 'first' })).toEqual(first)
  })

  it('rolls back the material, audit and re-anchor together, including on a duplicate command', async () => {
    const { target, selector } = await registerPair()
    const request = change(target), before = await snapshot(target.credentialRef)
    await expect(transaction(async trx => {
      await reanchor(trx, identity, request)
      expect(await snapshot(target.credentialRef)).toMatchObject({ generation: 2, changes: 1, records: 1 })
      throw new Error('SYNTHETIC_ABORT')
    })).rejects.toThrow('SYNTHETIC_ABORT')
    expect(await snapshot(target.credentialRef)).toEqual(before)
    expect(await read(selector)).toEqual(target)
    await transaction(trx => reanchor(trx, identity, request))
    const committed = await snapshot(target.credentialRef)
    const duplicate = { ...change(target, 2), commandId: request.commandId }
    await expect(transaction(trx => reanchor(trx, identity, duplicate))).rejects.toThrow('YIDA_APPROVED_TARGET_UNAVAILABLE')
    expect(await snapshot(target.credentialRef)).toEqual(committed)
  })

  it('blocks a concurrent writer on the same target and commits exactly one next generation', async () => {
    const { target, selector } = await registerPair()
    const peer = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 })
    await peer.connect()
    try {
      await peer.query(`SET search_path TO "${schema}"; SET statement_timeout = '10s'`)
      const pid = (await peer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      let contender!: Promise<string>
      await transaction(async trx => {
        await reanchor(trx, identity, change(target))
        contender = transaction(other => reanchor(other, identity, change(target)), peer)
          .then(() => 'ACCEPTED', (error: Error) => error.message)
        const deadline = Date.now() + 5000
        while (Date.now() < deadline) {
          const { rows } = await client.query('SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [pid])
          if (rows[0].blocked) return
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        throw new Error('SYNTHETIC_LOCK_NOT_OBSERVED')
      })
      expect(await contender).toBe('YIDA_APPROVED_TARGET_UNAVAILABLE')
      expect(await snapshot(target.credentialRef)).toMatchObject({ generation: 2, changes: 1, records: 1 })
      expect(await read(selector)).toEqual({ ...target, credentialGeneration: 2 })
    } finally { await peer.end() }
  })

  it('recreates the empty table, stamps the time and protects permanent records and constraints', async () => {
    const { target } = await registerPair()
    await client.query(YIDA_TARGET_REANCHORS_DOWN_SQL)
    expect((await client.query("SELECT to_regclass('integration_yida_target_reanchors') IS NULL AS gone")).rows[0].gone).toBe(true)
    await client.query(YIDA_TARGET_REANCHORS_UP_SQL)
    const { fields } = await client.query('SELECT * FROM integration_yida_target_reanchors LIMIT 0')
    expect(fields.map(field => field.name).sort()).toEqual(['actor_id', 'command_id', 'created_at', 'credential_ref',
      'evidence_encrypted', 'new_generation', 'old_generation', 'owner_id', 'target_ref', 'tenant_id', 'workspace_id'])
    const request = change(target), seal = 'enc:synthetic'
    await expect(append({ ...request, expectedGeneration: 0 }, seal)).rejects.toMatchObject({ code: '23514' })
    await expect(append({ ...request, targetRef: randomUUID() }, seal)).rejects.toMatchObject({ code: '23503' })
    expect((await append(request, seal)).rows[0].stamped).toBe(true)
    await expect(append(change(target), seal)).rejects.toMatchObject({ code: '23505' })
    await expect(append({ ...request, expectedGeneration: 2 }, seal)).rejects.toMatchObject({ code: '23505' })
    for (const statement of ['UPDATE integration_yida_target_reanchors SET actor_id=owner_id',
      'DELETE FROM integration_yida_target_reanchors', 'TRUNCATE integration_yida_target_reanchors']) {
      await expect(client.query(statement)).rejects.toThrow('YIDA_APPROVED_TARGET_IMMUTABLE')
    }
    await expect(client.query(YIDA_TARGET_REANCHORS_DOWN_SQL)).rejects.toThrow('YIDA_TARGET_REANCHORS_PRESENT')
    expect((await snapshot(target.credentialRef)).records).toBe(1)
  })
})
