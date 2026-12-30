'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const native = new Function('url', 'return import(url)')
const modulePath = path.resolve(__dirname, '../lib/yida-initialization-producer.mjs')
const modules = Promise.all([modulePath, path.resolve(__dirname, '../lib/yida-static-plan.mjs')].map(file => native(pathToFileURL(file).href)))
const actor = () => ({ actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null })
const material = () => ({ appKey: ' synthetic-key\t', appSecret: '\nsynthetic-secret ', systemToken: ' synthetic-system ', userId: 'synthetic-executor' })
const attestation = () => ({ kind: 'owner-reviewed-target', reviewRef: 'synthetic-review', organizationId: 'synthetic-organization', executionIdentity: 'synthetic-executor' })
const commandId = '11111111-1111-4111-8111-111111111111'
const REANCHORS = 'integration_yida_target_reanchors'
const MATERIALS = 'integration_yida_credential_materials'
async function input() {
  const [, planner] = await modules, example = planner.createYidaProtocolExample()
  return { commandId, material: material(), draft: { config: example.config, rowsText: example.text, allocation: { mode: 'original' } }, attestation: attestation() }
}
function fixed(code) { return error => { assert.equal(error.message, 'YIDA_INITIALIZATION_PRODUCER_' + code); assert.equal(error.code, error.message); assert.equal(Object.hasOwn(error, 'cause'), false); return true } }
async function mutatedProducer(anchor, replacement) {
  const source = fs.readFileSync(modulePath, 'utf8'), directory = path.dirname(modulePath)
  assert.equal(source.split(anchor).length, 2)
  const mutant = source.replace(anchor, replacement)
    .replace(/from '(\.\/[^']+)'/gu, (_all, relative) => 'from ' + JSON.stringify(pathToFileURL(path.resolve(directory, relative)).href))
  return native('data:text/javascript;base64,' + Buffer.from(mutant).toString('base64'))
}
function fixture() {
  const rows = new Map(), statements = [], fault = { table: null }
  const security = { async encrypt(value) { return 'enc:' + Buffer.from(value).toString('base64') }, async decrypt(value) { return Buffer.from(value.slice(4), 'base64').toString() } }
  // Synthetic SQL sink, not transaction/ACL evidence. The real shared stores and
  // actual db.cjs generate every statement; real PG proof is a separate suite.
  const raw = { async query(sql, params = []) {
    statements.push(sql)
    assert(!/^(BEGIN|SET|COMMIT|ROLLBACK)\b/u.test(sql))
    const table = /(?:FROM|INTO|UPDATE) "([a-z_]+)"/u.exec(sql)?.[1]
    assert(table && table.startsWith('integration_'))
    const current = rows.get(table) ?? []; rows.set(table, current)
    if (sql.startsWith('INSERT')) {
      if (fault.table === table) throw new Error('PRIVATE_DRIVER_CANARY')
      const names = [.../\(([^)]+)\) VALUES/u.exec(sql)[1].matchAll(/"([a-z_]+)"/gu)].map(match => match[1])
      const row = Object.fromEntries(names.map((name, index) => [name, params[index]]))
      if (table === REANCHORS) row.created_at = new Date(0)
      current.push(structuredClone(row)); return { rows: [structuredClone(row)], rowCount: 1 }
    }
    const update = sql.startsWith('UPDATE') && table === MATERIALS
    assert(sql.startsWith('SELECT') || update)
    const where = / WHERE (.*?)(?: ORDER BY| LIMIT| FOR UPDATE| RETURNING|$)/u.exec(sql)?.[1]
    let found = current.filter(row => !where || where.split(' AND ').every(part => {
      const equal = /"([a-z_]+)" = \$(\d+)/u.exec(part)
      const nil = /"([a-z_]+)" IS NULL/u.exec(part)
      assert(equal || nil)
      return equal ? row[equal[1]] === params[Number(equal[2]) - 1] : row[nil[1]] === null
    }))
    if (update) {
      assert(where && found.length <= 1)
      const set = / SET (.+) WHERE /u.exec(sql)[1]
      for (const [, column, index] of set.matchAll(/"([a-z_]+)" = \$(\d+)/gu)) {
        for (const row of found) row[column] = params[Number(index) - 1]
      }
    }
    const order = /ORDER BY "([a-z_]+)" ASC/u.exec(sql)?.[1]
    if (order) found.sort((a, b) => a[order] - b[order])
    const limit = / LIMIT (\d+)/u.exec(sql), offset = Number(/ OFFSET (\d+)/u.exec(sql)?.[1] ?? 0)
    if (limit) found = found.slice(offset, offset + Number(limit[1]))
    return { rows: structuredClone(found), rowCount: found.length }
  } }
  return { raw, rows, statements, fault, security }
}
test('private binding and producer are closed, actor-bound and inert at construction', async () => {
  const [{ createYidaInitializationBinding }] = await modules, f = fixture(), context = actor()
  const binding = createYidaInitializationBinding({ security: f.security }), producer = binding.createInitializationProducer(context)
  assert.deepEqual(Object.keys(binding), ['verifyBinding', 'createInitializationProducer'])
  // Y2 adds the two multi-target methods; the host gates them behind INTEGRATION_YIDA_MULTI_TARGET_ENABLED.
  assert.deepEqual(Object.keys(producer), ['initializeInTransaction', 'registerTargetInTransaction',
    'listTargetsInTransaction', 'inspectDraftInTransaction', 'readInitializedConnectionInTransaction',
    'verifyTargetConnectionInTransaction', 'readRotationTargetInTransaction', 'rotateCredentialsInTransaction'])
  assert(Object.isFrozen(binding) && Object.isFrozen(producer))
  assert.equal(f.statements.length, 0)
  assert.throws(() => createYidaInitializationBinding({ security: f.security, db: {} }), fixed('INPUT'))
  assert.throws(() => binding.createInitializationProducer({ ...actor(), ownerId: 'forged' }), fixed('INPUT'))
  assert.throws(() => binding.createInitializationProducer({ ...actor(), workspaceId: 'forged' }), fixed('INPUT'))
})
test('real three writers use only actual db.cjs CRUD and inspect real persisted replay', async () => {
  const [{ createYidaInitializationBinding }] = await modules, f = fixture(), context = actor(), request = await input()
  const producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(context)
  context.actorId = 'changed-owner'; context.tenantId = 'changed-tenant'
  const made = await producer.initializeInTransaction(f.raw, request)
  assert.deepEqual(Object.keys(made).sort(), ['credentialGeneration', 'credentialRef', 'draft', 'targetRef'])
  assert.equal(made.credentialGeneration, 1); assert.equal(made.draft.status, 'unverified')
  assert.equal(made.draft.canSend, false); assert.equal(made.draft.tokenIssued, false)
  assert.equal(made.draft.externalWriteAttempted, false)
  assert.equal(f.rows.get('integration_yida_credential_materials').length, 1)
  assert.equal(f.rows.get('integration_yida_approved_target').length, 1)
  const stored = f.rows.get('integration_yida_credential_materials')[0]
  assert.equal(stored.owner_id, 'synthetic-owner'); assert.equal(stored.tenant_id, 'synthetic-tenant')
  assert.deepEqual(JSON.parse(await f.security.decrypt(stored.material_encrypted)).material, request.material)
  const inspected = await producer.inspectDraftInTransaction(f.raw, { operationId: made.draft.operationId })
  assert.deepEqual(inspected, { ...made.draft, reused: true })
  const output = JSON.stringify([made, inspected])
  for (const secret of Object.values(request.material)) assert.equal(output.includes(secret), false)
  assert.equal(f.statements.some(sql => /integration_yida_(send_|delivery_|create_fence)/u.test(sql)), false)
})
test('first and additional registration examples retain the original v2 source and plan', async () => {
  const { compileYidaDraft } = await import('../lib/yida-draft-plan.mjs')
  const [{ createYidaInitializationBinding }] = await modules, f = fixture(), request = await input()
  const producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor())
  for (const method of ['initializeInTransaction', 'registerTargetInTransaction']) {
    const expected = compileYidaDraft(request.draft)
    const { draft } = await producer[method](f.raw, request)
    const row = f.rows.get('integration_yida_draft_operations').find(item => item.operation_id === draft.operationId)
    const snapshot = JSON.parse(await f.security.decrypt(row.snapshot_encrypted))
    assert.deepEqual(Object.keys(snapshot.source).sort(), ['allocation', 'config', 'rowsText'])
    assert.deepEqual(snapshot.source, expected.source)
    assert.equal(row.plan_digest, expected.planDigest)
    assert.deepEqual(snapshot.plan, expected.plan)
    request.draft.config.target.formUuid = 'FORM-SECOND'
  }
})

test('slot 1 rejects list or changed identity values before the first write, including unused selection entries', async () => {
  const [{ createYidaInitializationBinding }] = await modules
  for (const change of [
    { control: 'multiSelect' }, { control: 'checkbox' },
    { control: 'select', selection: { mode: 'fixed', values: ['MAT-1'] } },
    { control: 'radio', selection: { mode: 'map', entries: [
      { from: 'MAT-1', values: ['MAT-1'] }, { from: 'MAT-2', values: ['MAT-1'] },
    ] } },
  ]) {
    const f = fixture(), request = await input()
    Object.assign(request.draft.config.fieldCatalog[4], change, { options: ['MAT-1'] })
    const producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor())
    await assert.rejects(producer.initializeInTransaction(f.raw, request), fixed('IDENTITY_ALTERED'))
    request.draft.config.businessKey = request.draft.config.businessKey.filter(key => key !== 'material')
    await assert.rejects(producer.initializeInTransaction(f.raw, request), fixed('IDENTITY_ALTERED'))
    assert.equal(f.statements.length, 0)
  }
})

test('slot 1 accepts an unlisted scalar identity and a raw list on another field', async () => {
  const [{ createYidaInitializationBinding }] = await modules
  const { raw, security } = fixture(), request = await input()
  const catalog = request.draft.config.fieldCatalog
  Object.assign(catalog[4], { control: 'radio', selection: { mode: 'raw' } })
  catalog[8] = { id: catalog[8].id, control: 'multiSelect', required: false, selection: { mode: 'raw' } }
  const producer = createYidaInitializationBinding({ security }).createInitializationProducer(actor())
  assert.equal((await producer.initializeInTransaction(raw, request)).credentialGeneration, 1)
})

test('slot 1 keeps scalar identity and required parent through preview and verification, managed targets allow lists', async () => {
  const [{ createYidaInitializationBinding }] = await modules
  const { createYidaSendAuthorityPrimitives } = await native(pathToFileURL(path.resolve(__dirname, '../lib/yida-send-authority-primitives.mjs')).href)
  const { raw, security } = fixture(), owner = actor(), request = await input()
  const producer = createYidaInitializationBinding({ security }).createInitializationProducer(owner)
  const { config } = request.draft
  Object.assign(config.fieldCatalog[4], { control: 'select', options: ['MAT-1'],
    selection: { mode: 'map', entries: [{ from: 'MAT-1', values: ['MAT-1'] }] } })
  config.fieldCatalog[6].required = config.fieldMap[6].required = true
  config.emptyKeyFields = []
  config.fieldCatalog[8].control = 'checkbox'
  const rows = JSON.parse(request.draft.rowsText)
  rows[0].parentCode = 'PARENT-2'
  request.draft.rowsText = JSON.stringify(rows)
  const { targetRef, draft } = await producer.initializeInTransaction(raw, request)
  const port = createYidaSendAuthorityPrimitives({ security, context: {
    tenantId: owner.tenantId, workspaceId: null, ownerId: owner.actorId,
  } })
  await port.previewInTransaction(raw, { operationId: draft.operationId, rowKey: draft.rows[0].rowKey })
  assert.equal(await producer.verifyTargetConnectionInTransaction(raw, {
    targetRef, config, material: request.material, organizationId: request.attestation.organizationId,
  }), true)
  config.target.formUuid = 'FORM-SECOND'
  config.businessKey = ['idempotencyKey']
  config.fieldCatalog[4] = { id: 'material', control: 'multiSelect', required: true, options: ['MAT-1'] }
  request.draft.rowsText = JSON.stringify(rows.map((row, i) => ({ ...row, idempotencyKey: 'example-' + i })))
  assert.equal((await producer.registerTargetInTransaction(raw, request)).slot, 2)
})

test('private generation-one verifier returns only frozen metadata and locks material once before replay', async () => {
  const { createInternalYidaBindingVerifier } = await import('../lib/yida-approved-target-store.mjs')
  const [{ createYidaInitializationBinding }] = await modules, f = fixture(), request = await input()
  const context = { tenantId: actor().tenantId, workspaceId: null, ownerId: actor().actorId }
  const producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor())
  const first = await producer.initializeInTransaction(f.raw, request)
  request.draft.config.target.formUuid = 'FORM-SECOND'
  delete request.attestation.organizationId
  const second = await producer.registerTargetInTransaction(f.raw, request)
  const verify = createInternalYidaBindingVerifier({ security: f.security })
  for (const made of [first, second]) {
    f.statements.length = 0
    const verified = await verify(f.raw, context, made.targetRef)
    assert.ok(Object.isFrozen(verified))
    assert.deepEqual(verified, { ...context, slot: made.slot ?? 1, targetRef: made.targetRef,
      operationId: made.draft.operationId, draftTargetRef: made.draft.targetRef,
      credentialRef: made.credentialRef, credentialGeneration: 1, evidenceVersion: 1 })
    assert.ok(f.statements.every(sql => sql.startsWith('SELECT')))
    assert.deepEqual(f.statements.filter(sql => sql.endsWith('FOR UPDATE')).map(sql => /FROM "([^"]+)"/u.exec(sql)[1]),
      ['integration_yida_approved_target', 'integration_yida_credential_materials', 'integration_yida_draft_targets', 'integration_yida_draft_operations'])
  }
  for (const ref of [undefined, commandId, first.draft.targetRef]) await assert.rejects(verify(f.raw, context, ref))
  for (const patch of [{ tenantId: 'other' }, { ownerId: 'other' }]) {
    await assert.rejects(verify(f.raw, { ...context, ...patch }, first.targetRef))
  }
})

test('private binding refuses corrupt seals, changed executor, stale material and mismatched original draft evidence', async () => {
  const { createInternalYidaBindingVerifier } = await import('../lib/yida-approved-target-store.mjs')
  const [{ createYidaInitializationBinding }] = await modules
  const context = { tenantId: actor().tenantId, workspaceId: null, ownerId: actor().actorId }
  for (const cause of ['seal', 'scope', 'locator', 'key', 'executor', 'draft', 'material', 'revoked', 'stale', 'unsupported']) {
    const f = fixture(), producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor())
    const made = await producer.initializeInTransaction(f.raw, await input())
    const verify = createInternalYidaBindingVerifier({ security: f.security })
    const target = f.rows.get('integration_yida_approved_target')[0], stored = f.rows.get('integration_yida_credential_materials')[0]
    const seal = JSON.parse(await f.security.decrypt(target.evidence_encrypted))
    if (cause === 'scope') seal.ownerId = 'other-owner'
    if (cause === 'locator') seal.locator.formUuid = 'OTHER-FORM'
    if (cause === 'key') seal.keyDefinition = {}
    if (cause === 'executor') seal.attestation.executionIdentity = 'other-executor'
    if (cause === 'draft') f.rows.get('integration_yida_draft_rows').pop()
    if (cause === 'material') stored.material_encrypted = 'enc:invalid'
    if (cause === 'revoked') stored.status = 'revoked'
    if (cause === 'stale') stored.generation++
    if (cause === 'unsupported') {
      const bundle = JSON.parse(await f.security.decrypt(stored.material_encrypted))
      bundle.credentialGeneration = stored.generation = seal.credentialGeneration = target.credential_generation = 2
      stored.material_encrypted = await f.security.encrypt(JSON.stringify(bundle))
    }
    target.evidence_encrypted = cause === 'seal' ? 'enc:invalid' : await f.security.encrypt(JSON.stringify(seal))
    f.statements.length = 0
    await assert.rejects(verify(f.raw, context, made.targetRef), { code: 'YIDA_APPROVED_TARGET_UNAVAILABLE' }, cause)
    assert.ok(f.statements.every(sql => sql.startsWith('SELECT')))
    if (cause === 'unsupported') assert.equal(f.statements.some(sql => sql.includes('integration_yida_credential_materials')), false)
  }
})

async function rotationFixture(additional = false) {
  const { createInternalYidaBindingVerifier, createInternalYidaTargetReanchorWriter } = await import('../lib/yida-approved-target-store.mjs')
  const { createYidaSendAuthorityPrimitives } = await import('../lib/yida-send-authority-primitives.mjs')
  const [{ createYidaInitializationBinding }] = await modules, f = fixture(), original = await input()
  const context = { tenantId: actor().tenantId, workspaceId: null, ownerId: actor().actorId }
  const identity = { tenantId: context.tenantId, workspaceId: null, fixedOwnerId: context.ownerId, actingUserId: 'synthetic-actor' }
  const producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor())
  const first = await producer.initializeInTransaction(f.raw, original)
  if (additional) {
    original.draft.config.target.formUuid = 'FORM-ADDITIONAL'
    original.commandId = randomUUID()
    delete original.attestation.organizationId
  }
  const made = additional ? await producer.registerTargetInTransaction(f.raw, original) : first
  const { targetRef, credentialRef } = made
  const verify = createInternalYidaBindingVerifier({ security: f.security })
  const write = createInternalYidaTargetReanchorWriter({ security: f.security })
  const send = createYidaSendAuthorityPrimitives({ security: f.security, context })
  const organization = additional ? {} : { organizationId: original.attestation.organizationId }
  function change(expectedGeneration) {
    const userId = 'synthetic-next-executor-' + expectedGeneration
    return { targetRef, credentialRef, expectedGeneration, commandId: randomUUID(), ...organization, executionIdentity: userId,
      material: { appKey: 'synthetic-next-key-' + expectedGeneration, appSecret: 'synthetic-next-secret-' + expectedGeneration,
        systemToken: 'synthetic-next-system-' + expectedGeneration, userId } }
  }
  return { ...f, original, context, identity, made, producer, change, send,
    rotate: (request, trx = f.raw, principal = identity) => write(trx, principal, request),
    verify: () => verify(f.raw, context, targetRef),
    load: credentialGeneration => send.loadExecutionMaterialInTransaction(f.raw, { targetRef, credentialRef, credentialGeneration }),
    matches: material => producer.verifyTargetConnectionInTransaction(f.raw, {
      targetRef, config: original.draft.config, material, ...organization,
    }) }
}

function refusedBinding(error) {
  assert.equal(error.message, 'YIDA_APPROVED_TARGET_UNAVAILABLE')
  assert.equal(error.code, error.message)
  assert.deepEqual(Object.keys(error).sort(), ['code', 'name'])
  assert.equal(Object.hasOwn(error, 'cause'), false)
  return true
}

test('re-anchors 1 → 2 → 3 keep the approved form intact and only the new executor can be loaded', async () => {
  const f = await rotationFixture(), { targetRef, credentialRef, draft } = f.made
  const original = await f.verify(), approved = structuredClone(f.rows.get('integration_yida_approved_target'))
  const selection = () => f.send.resolveSelectionInTransaction(f.raw, { targetRef, operationId: draft.operationId, rowKey: draft.rows[0].rowKey })
  const initial = await selection()
  const previous = [f.original.material]
  for (const generation of [2, 3]) {
    const request = f.change(generation - 1)
    f.statements.length = 0
    const result = await f.rotate(request)
    assert.deepEqual(result, { targetRef, credentialRef, credentialGeneration: generation, commandId: request.commandId })
    assert.deepEqual(f.statements.filter(sql => sql.endsWith('FOR UPDATE')).map(sql => /FROM "([^"]+)"/u.exec(sql)[1]),
      ['integration_yida_approved_target', MATERIALS, 'integration_yida_draft_targets', 'integration_yida_draft_operations'])
    assert.deepEqual(f.rows.get('integration_yida_approved_target'), approved)
    const rows = f.rows.get(REANCHORS), row = rows.at(-1)
    assert.equal(rows.length, generation - 1)
    assert.equal(row.actor_id, f.identity.actingUserId)
    assert.equal(row.owner_id, f.identity.fixedOwnerId)
    assert.deepEqual([row.old_generation, row.new_generation], [generation - 1, generation])
    for (const value of Object.values(request.material)) assert.equal(JSON.stringify(row).includes(value), false)
    f.statements.length = 0
    const verified = await f.verify()
    assert.ok(Object.isFrozen(verified))
    assert.deepEqual(verified, { ...original, credentialGeneration: generation, reanchorCommandId: request.commandId })
    assert.deepEqual(await selection(), { ...initial, credentialGeneration: generation })
    const connection = await f.producer.readInitializedConnectionInTransaction(f.raw)
    assert.equal(connection.credentialGeneration, generation)
    assert.ok(isDeepStrictEqual(connection.material, request.material))
    assert.equal(await f.matches(request.material), true)
    assert.ok(isDeepStrictEqual(await f.load(generation), { ...f.context, credentialRef, credentialGeneration: generation, ...request.material }))
    for (const [index, old] of previous.entries()) {
      assert.equal(await f.matches(old), 'CREDENTIAL_MISMATCH')
      await assert.rejects(f.load(index + 1), { code: 'YIDA_SEND_AUTHORITY_CONFLICT' })
      await assert.rejects(f.send.loadExecutionMaterialInTransaction(f.raw, { credentialRef, credentialGeneration: index + 1 }),
        { code: 'YIDA_SEND_AUTHORITY_CONFLICT' })
    }
    assert.ok(f.statements.every(sql => sql.startsWith('SELECT')))
    previous.push(request.material)
  }
})

test('owner changes bind the whole replay request, even after another change, without exposing material', async () => {
  const f = await rotationFixture()
  const change = { ...f.change(1), connectionId: randomUUID() }
  const { commandId, targetRef, connectionId, executionIdentity: executor } = change
  const request = { commandId, targetRef, connectionId, expectedGeneration: 1, executor, confirm: true }
  const inspect = patch => f.producer.readRotationTargetInTransaction(f.raw, { ...request, ...patch })
  const apply = input => f.producer.rotateCredentialsInTransaction(f.raw, input)
  f.statements.length = 0
  assert.equal((await inspect()).command, 'new')
  assert.equal(await apply({ ...change, material: f.original.material, executionIdentity: f.original.material.userId }), false)
  assert.ok(f.statements.every(sql => sql.startsWith('SELECT')))
  assert.equal((await apply(change)).credentialGeneration, 2)
  assert.equal((await apply({ ...f.change(2), connectionId: randomUUID() })).credentialGeneration, 3)
  const replay = await inspect()
  assert.equal(replay.command, 'replay')
  for (const value of Object.values(change.material)) assert.equal(JSON.stringify(replay).includes(value), false)
  for (const patch of [{ connectionId: randomUUID() }, { executor: 'other' }, { expectedGeneration: 2 }]) {
    assert.equal((await inspect(patch)).command, 'conflict')
  }
  assert.equal(f.rows.get(REANCHORS).length, 2)
})

test('changing just one of the four credential values is a change', async () => {
  for (const key of Object.keys(material())) {
    const f = await rotationFixture(), change = f.change(1)
    const next = { ...f.original.material, [key]: change.material[key] }
    const result = await f.producer.rotateCredentialsInTransaction(f.raw, {
      ...change, material: next, executionIdentity: next.userId, connectionId: randomUUID(),
    })
    assert.equal(result.credentialGeneration, 2)
    assert.equal(await f.matches(next), true)
  }
})

test('re-anchor refuses stale or foreign input, organization changes and an unconfirmed executor', async () => {
  const f = await rotationFixture(), request = f.change(1)
  const caller = structuredClone(request), pending = f.rotate(caller)
  caller.commandId = randomUUID()
  caller.material.userId = caller.executionIdentity = 'changed-after-call'
  assert.equal((await pending).commandId, request.commandId)
  assert.equal(await f.matches(request.material), true)
  const next = f.change(2)
  f.statements.length = 0
  for (const patch of [{ expectedGeneration: 1 }, { credentialRef: randomUUID() }, { targetRef: randomUUID() },
    { commandId: 'invalid' }, { organizationId: 'other-organization' }, { executionIdentity: request.material.userId },
    { material: { ...next.material, userId: ' ' + next.material.userId } },
    { material: { ...next.material, appSecret: '\u0001'.repeat(4096) } }, { actorId: 'forged' }]) {
    await assert.rejects(f.rotate({ ...next, ...patch }), refusedBinding)
  }
  delete next.organizationId
  await assert.rejects(f.rotate(next), refusedBinding)
  assert.ok(f.statements.every(sql => sql.startsWith('SELECT')))
  f.fault.table = REANCHORS
  await assert.rejects(f.rotate(f.change(2)), refusedBinding)
})

test('re-anchor captures the transaction, actor and material before locking and never calls input getters', async () => {
  const f = await rotationFixture(), request = f.change(1), original = structuredClone(request)
  let calls = 0
  const trap = () => { calls++; throw new Error('PRIVATE_GETTER_CANARY') }
  const forged = Object.defineProperty({ ...request.material }, 'appSecret', { get: trap })
  f.statements.length = 0
  await assert.rejects(f.rotate({ ...request, material: forged }), refusedBinding)
  await assert.rejects(f.rotate(request, Object.defineProperty({}, 'query', { get: trap })), refusedBinding)
  await assert.rejects(f.rotate(request, f.raw, new Proxy(f.identity, { get: trap })), refusedBinding)
  assert.equal(calls, 0)
  assert.equal(f.statements.length, 0)
  const pending = f.rotate(request)
  f.raw.query = trap
  f.identity.actingUserId = 'other'
  request.material.appSecret = 'other'
  request.commandId = randomUUID()
  const result = await pending
  assert.equal(result.commandId, original.commandId)
  assert.equal(f.rows.get(REANCHORS)[0].actor_id, 'synthetic-actor')
  const stored = JSON.parse(await f.security.decrypt(f.rows.get(MATERIALS)[0].material_encrypted))
  assert.ok(isDeepStrictEqual(stored.material, original.material))
  assert.equal(calls, 0)
})

test('every link is authenticated and the chain must end exactly at the locked material', async () => {
  const f = await rotationFixture()
  const stored = f.rows.get(MATERIALS)[0], first = structuredClone(stored)
  await f.rotate(f.change(1))
  await f.rotate(f.change(2))
  const rows = f.rows.get(REANCHORS), saved = structuredClone(rows)
  const original = structuredClone(stored)
  const bundle = JSON.parse(await f.security.decrypt(stored.material_encrypted))
  const prior = JSON.parse(await f.security.decrypt(rows[0].evidence_encrypted))
  const changed = async patch => {
    stored.material_encrypted = await f.security.encrypt(JSON.stringify({ ...bundle, material: { ...bundle.material, ...patch } }))
  }
  for (const corrupt of [
    () => rows.shift(), () => rows.pop(), () => rows.push({ ...rows[1], old_generation: 3, new_generation: 4 }),
    () => Object.assign(stored, first), () => { rows[1].unexpected = true },
    async () => { rows[0].evidence_encrypted = await f.security.encrypt(JSON.stringify({ ...prior, executionIdentity: 'other' })) },
    () => { rows[0].evidence_encrypted = 'enc:invalid' }, () => { rows[1].evidence_encrypted = rows[0].evidence_encrypted },
    () => { rows[0].command_id = randomUUID() }, () => { rows[0].actor_id = 'synthetic-other' },
    () => { rows[1].old_generation = 1 }, () => { rows[0].tenant_id = 'synthetic-other' },
    () => { rows[0].credential_ref = randomUUID() }, () => { rows[1].target_ref = randomUUID() },
    () => changed({ userId: f.original.material.userId }), () => changed({ appSecret: f.original.material.appSecret }),
  ]) {
    await corrupt()
    await assert.rejects(f.verify(), refusedBinding)
    await assert.rejects(f.rotate(f.change(stored.generation)), refusedBinding)
    await assert.rejects(f.load(stored.generation))
    await assert.rejects(f.producer.readInitializedConnectionInTransaction(f.raw), fixed('UNAVAILABLE'))
    rows.splice(0, rows.length, ...structuredClone(saved))
    Object.assign(stored, original)
  }
  const envelope = JSON.parse(await f.security.decrypt(rows[1].evidence_encrypted))
  for (const patch of [{ organizationId: null }, { locator: { ...envelope.locator, formUuid: 'OTHER' } },
    { executionIdentity: f.original.material.userId }, { extra: 'unknown' }]) {
    rows[1].evidence_encrypted = await f.security.encrypt(JSON.stringify({ ...envelope, ...patch }))
    await assert.rejects(f.verify(), refusedBinding)
  }
})

test('a named second form uses its re-anchored connection for reconciliation without touching slot one', async () => {
  const { createYidaReconciliationPort } = await import('../lib/yida-reconciliation-port.mjs')
  const { createMemoryDb } = require('./support/yida-reconciliation-memory-db.cjs')
  const f = await rotationFixture(true), request = f.change(1)
  await assert.rejects(f.rotate({ ...request, organizationId: 'unexpected' }), refusedBinding)
  await f.rotate(request)
  assert.equal((await f.verify()).slot, 2)
  assert.equal(await f.matches(request.material), true)
  const first = await f.producer.readInitializedConnectionInTransaction(f.raw)
  assert.equal(first.credentialGeneration, 1)
  assert.ok(isDeepStrictEqual(first.material, material()))
  const memory = createMemoryDb(), calls = []
  for (const [table, rows] of f.rows) memory.tables.set(table, structuredClone(rows))
  const port = createYidaReconciliationPort({ db: memory.db, security: f.security,
    context: { ...f.context, actorId: f.context.ownerId }, readEnablement: () => 'true', readProjectSheetsEnablement: () => 'false',
    async fetch(_url, init) {
      calls.push(JSON.parse(init.body))
      return new Response(JSON.stringify(calls.length === 1
        ? { accessToken: 'synthetic-access', expireIn: 7200 } : { pageNumber: 1, totalCount: 0, data: [] }))
    } })
  const result = await port.step({ targetRef: f.made.targetRef, commandId: randomUUID(), mode: 'count', projectNo: 'DEMO-P1',
    projectKeyTarget: 'project', expectedKeyTargets: f.original.draft.config.fieldMap.slice(0, 7).map(field => field.target) })
  assert.equal(result.status, 'completed')
  assert.equal(calls.length, 2)
  assert.ok(isDeepStrictEqual(calls[0], { appKey: request.material.appKey, appSecret: request.material.appSecret }))
  assert.equal(calls[1].formUuid, f.original.draft.config.target.formUuid)
  assert.ok(calls[1].systemToken === request.material.systemToken)
  assert.ok(calls[1].userId === request.material.userId)
})

test('#7250 private reader authenticates slot 1 only and preserves its optional organization and executor', async () => {
  const [{ createYidaInitializationBinding }] = await modules
  for (const withOrganization of [true, false]) {
    const f = fixture(), request = await input()
    if (!withOrganization) delete request.attestation.organizationId
    const binding = createYidaInitializationBinding({ security: f.security })
    const producer = binding.createInitializationProducer(actor())
    await assert.rejects(producer.readInitializedConnectionInTransaction(f.raw), fixed('UNAVAILABLE'))
    const first = await producer.initializeInTransaction(f.raw, request)
    const second = structuredClone(request)
    second.draft.config.target.formUuid = 'FORM-SECOND'
    second.material.appSecret = 'synthetic-second'
    await producer.registerTargetInTransaction(f.raw, second)
    f.statements.length = 0
    const source = await producer.readInitializedConnectionInTransaction(f.raw)
    assert.deepEqual(source, { ...first, draft: { ...first.draft, reused: true },
      appType: request.draft.config.target.appType, material: request.material,
      ...(withOrganization ? { organizationId: request.attestation.organizationId } : {}) })
    assert.ok(Object.isFrozen(source) && Object.isFrozen(source.material))
    assert.ok(f.statements.every(sql => sql.startsWith('SELECT')))
    assert.ok(f.statements.some(sql => sql.includes('integration_yida_approved_target') && sql.includes('FOR UPDATE')))
    for (const override of [{ actorId: 'other-owner' }, { tenantId: 'other-tenant' }]) {
      const other = binding.createInitializationProducer({ ...actor(), ...override })
      await assert.rejects(other.readInitializedConnectionInTransaction(f.raw), fixed('UNAVAILABLE'))
    }
  }
})

test('#7251: saving checks the approved locator, key rules, organization and all four current material fields, read-only', async () => {
  const [{ createYidaInitializationBinding }] = await modules, f = fixture()
  const binding = createYidaInitializationBinding({ security: f.security })
  const producer = binding.createInitializationProducer(actor())
  const a = await input(), first = await producer.initializeInTransaction(f.raw, a)
  const b = await input()
  delete b.attestation.organizationId
  b.draft.config.target.formUuid = 'FORM-SECOND'
  b.draft.config.businessKey = ['idempotencyKey']
  b.draft.config.emptyKeyFields = []
  b.draft.config.fieldMap = b.draft.config.fieldMap.slice(0, 5)
  b.draft.config.fieldCatalog = b.draft.config.fieldCatalog.slice(0, 5)
  b.draft.rowsText = JSON.stringify(JSON.parse(b.draft.rowsText).map((row, i) => ({ ...row, idempotencyKey: 'example-' + i })))
  const second = await producer.registerTargetInTransaction(f.raw, b)
  f.statements.length = 0
  const verify = proposal => producer.verifyTargetConnectionInTransaction(f.raw, proposal)
  const original = { targetRef: first.targetRef, config: a.draft.config, material: a.material, organizationId: a.attestation.organizationId }
  const source = { targetRef: second.targetRef, config: b.draft.config, material: b.material }
  assert.equal(await verify(original), true)
  assert.equal(await verify(source), true)
  assert.equal(await verify({ ...source, organizationId: original.organizationId }), 'ORGANIZATION_MISMATCH')
  assert.equal(await verify({ ...original, organizationId: 'other-org' }), 'ORGANIZATION_MISMATCH')
  assert.equal(await verify({ ...source, targetRef: first.targetRef, config: original.config }), 'ORGANIZATION_MISMATCH')
  for (const key of Object.keys(original.material)) {
    const material = { ...original.material, [key]: original.material[key] + '-different' }
    assert.equal(await verify({ ...original, material }), 'CREDENTIAL_MISMATCH')
    assert.equal(await verify({ ...original, material, organizationId: 'other-org' }), 'ORGANIZATION_MISMATCH')
    assert.equal(await verify({ ...original, material, config: { ...original.config, emptyKeyFields: [] } }), 'KEY_MISMATCH')
  }
  const appOrForm = key => ({ ...original.config, target: { ...original.config.target, [key]: 'OTHER' } })
  for (const config of [appOrForm('formUuid'), appOrForm('appType')]) {
    assert.equal(await verify({ ...original, config }), 'APP_MISMATCH')
  }
  for (const config of [{ ...original.config, emptyKeyFields: [] }, { ...original.config, businessKey: ['projectNo'], emptyKeyFields: [] },
    { ...source.config, target: original.config.target }]) {
    assert.equal(await verify({ ...original, config }), 'KEY_MISMATCH')
  }
  for (const config of [{ ...original.config, intent: 'update', instanceIdField: 'instance' }, { ...original.config, fieldMap: [] }]) {
    assert.equal(await verify({ ...original, config }), 'INPUT')
  }
  // A previous direct v2 slot keeps its seven-part key. Optional controls can be
  // dropped, and aliases can change while still naming the same target key controls.
  const eight = structuredClone(original.config)
  eight.fieldMap.pop()
  eight.fieldMap[1].source = eight.businessKey[1] = 'newSourceCode'
  assert.equal(await verify({ ...original, config: eight }), true)
  // Written as is, a key must be one that is known not to be the project number, whatever it is called.
  Object.assign(eight.fieldCatalog[1], { control: 'select', selection: { mode: 'raw' } })
  assert.equal(await verify({ ...original, config: eight }), 'INPUT')
  eight.fieldMap[1].source = eight.businessKey[1] = 'componentCode'
  assert.equal(await verify({ ...original, config: eight }), true)
  // The same key digest with swapped sources still targets the registered project search field.
  delete eight.fieldCatalog[1].selection
  eight.fieldCatalog[1].control = 'text'
  eight.fieldMap[0].source = eight.businessKey[0] = 'componentCode'
  eight.fieldMap[1].source = eight.businessKey[1] = 'projectNo'
  Object.assign(eight.fieldCatalog[0], { control: 'radio', selection: { mode: 'raw' } })
  assert.equal(await verify({ ...original, config: eight }), 'KEY_MISMATCH')
  const renamed = structuredClone(source.config)
  renamed.fieldMap[0].target = renamed.fieldCatalog[0].id = 'column1'
  assert.equal(await verify({ ...source, config: renamed }), true)
  for (const patch of [{ actorId: 'another-owner' }, { tenantId: 'another-tenant' }]) {
    const other = binding.createInitializationProducer({ ...actor(), ...patch })
    await assert.rejects(other.verifyTargetConnectionInTransaction(f.raw, source), fixed('UNAVAILABLE'))
  }
  assert.ok(f.statements.every(sql => sql.startsWith('SELECT')))
  assert.ok(f.statements.some(sql => sql.includes('integration_yida_approved_target') && sql.includes('FOR UPDATE')))
  assert.ok(f.statements.some(sql => sql.includes('integration_yida_credential_materials') && sql.includes('FOR UPDATE')))
})

test('#7250 private reader refuses stale material, forged evidence and a mismatched executor', async () => {
  const [{ createYidaInitializationBinding }] = await modules
  for (const cause of ['generation', 'revoked', 'evidence', 'app', 'executor', 'credential']) {
    const f = fixture(), request = await input()
    const producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor())
    await producer.initializeInTransaction(f.raw, request)
    const stored = f.rows.get('integration_yida_credential_materials')[0]
    const target = f.rows.get('integration_yida_approved_target')[0]
    const seal = JSON.parse(await f.security.decrypt(target.evidence_encrypted))
    if (cause === 'generation') stored.generation++
    if (cause === 'revoked') stored.status = 'revoked'
    if (cause === 'evidence') seal.ownerId = 'different-owner'
    if (cause === 'app') seal.locator.appType = 'DIFFERENT_APP'
    if (cause === 'executor') seal.attestation.executionIdentity = 'different-executor'
    if (cause === 'credential') stored.material_encrypted = 'enc:invalid'
    target.evidence_encrypted = await f.security.encrypt(JSON.stringify(seal))
    f.statements.length = 0
    await assert.rejects(producer.readInitializedConnectionInTransaction(f.raw), fixed('UNAVAILABLE'))
    const comparison = producer.verifyTargetConnectionInTransaction(f.raw, {
      targetRef: target.target_ref, config: request.draft.config, material: request.material,
      organizationId: request.attestation.organizationId,
    })
    if (cause === 'credential' || cause === 'revoked') assert.equal(await comparison, 'TARGET_UNAVAILABLE')
    else await assert.rejects(comparison, fixed('UNAVAILABLE'))
    assert.ok(f.statements.every(sql => sql.startsWith('SELECT')))
  }
})

test('closed input rejects forged scope, recovery extras and invalid material before SQL', async () => {
  const [{ createYidaInitializationBinding }] = await modules, f = fixture()
  const producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor())
  const request = await input()
  for (const bad of [{ ...request, ownerId: 'forged' }, { ...request, material: { ...request.material, token: 'forged' } },
    { ...request, attestation: { ...request.attestation, organizationId: null } },
    { ...request, material: { ...request.material, appKey: ' ' } }, { ...request, commandId: 'not-uuid' }]) {
    await assert.rejects(producer.initializeInTransaction(f.raw, bad), fixed('INPUT'))
  }
  await assert.rejects(producer.inspectDraftInTransaction(f.raw, { operationId: commandId, ownerId: 'forged' }), fixed('INPUT'))
  assert.equal(f.statements.length, 0)
})
test('accessor/proxy context and foreign driver errors cannot project private bytes', async () => {
  const [{ createYidaInitializationBinding }] = await modules, f = fixture(), binding = createYidaInitializationBinding({ security: f.security })
  let reads = 0
  const context = actor(); Object.defineProperty(context, 'actorId', { enumerable: true, get() { reads++; return 'PRIVATE_GETTER_CANARY' } })
  assert.throws(() => binding.createInitializationProducer(context), fixed('INPUT')); assert.equal(reads, 0)
  const proxy = new Proxy(actor(), { ownKeys() { reads++; throw new Error('PRIVATE_PROXY_CANARY') } })
  assert.throws(() => binding.createInitializationProducer(proxy), fixed('INPUT')); assert.equal(reads, 0)
  const producer = binding.createInitializationProducer(actor()), request = await input()
  await assert.rejects(producer.initializeInTransaction({ async query() { throw new Error('PRIVATE_DRIVER_CANARY') } }, request), fixed('UNAVAILABLE'))
})
test('real material guard removal lets the same forbidden extra field reach the writer (red mutant)', async () => {
  const [{ createYidaInitializationBinding: original }] = await modules
  const { createYidaInitializationBinding } = await mutatedProducer("['appKey', 'appSecret', 'systemToken', 'userId']",
    "['appKey', 'appSecret', 'systemToken', 'userId', 'forged']")
  const f = fixture(), request = await input(); request.material.forged = 'PRIVATE_EXTRA_CANARY'
  await assert.rejects(original({ security: f.security }).createInitializationProducer(actor()).initializeInTransaction(f.raw, request), fixed('INPUT'))
  assert.equal(f.statements.length, 0)
  await assert.rejects(createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor()).initializeInTransaction(f.raw, request), fixed('UNAVAILABLE'))
  // The original rejects INPUT before any writer; this mutant reaches the real
  // 090 guard instead, so the original INPUT/no-writer assurance fails.
})
test('identity is exact raw material userId before 090; removing this guard initializes the forbidden mismatch', async () => {
  const [{ createYidaInitializationBinding }] = await modules, request = await input(), f = fixture()
  const producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor())
  const wrong = { ...request, attestation: { ...request.attestation, executionIdentity: 'synthetic-other-executor' } }
  await assert.rejects(producer.initializeInTransaction(f.raw, wrong), fixed('INPUT'))
  const padded = { ...request, material: { ...request.material, userId: ' ' + request.material.userId + ' ' } }
  await assert.rejects(producer.initializeInTransaction(f.raw, padded), fixed('INPUT'))
  assert.equal(f.statements.length, 0)
  // Legal compiler input and scope stay identical; only the actual identity
  // guard is removed. The old shared 090/092 contracts remain unchanged.
  const mutant = await mutatedProducer('  if (attestation.executionIdentity !== material.userId) fail()', '')
  const made = await mutant.createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor()).initializeInTransaction(f.raw, wrong)
  assert.equal(made.credentialGeneration, 1)
  assert.equal(f.rows.get('integration_yida_approved_target').length, 1)
  assert.throws(() => assert.equal(f.statements.length, 0), assert.AssertionError)
})
function pluginContext(services, config) {
  const namespaces = new Map(), routes = [], calls = []
  return { namespaces, routes, calls, context: {
    api: { http: { addRoute(method, path, handler) { routes.push({ method, path, handler }) } },
      database: { async query(sql) { calls.push(sql); return [] } } },
    communication: { register(name, api) { namespaces.set(name, api) }, call: async () => {}, on() {}, emit() {} },
    storage: { async get() { return null }, async set() {} },
    logger: { info() {}, warn() {}, error() {} }, config: { b2aTrialRegistry: { registryId: 'synthetic-registry', registryVersion: 1, registrations: [] }, ...config },
    services: { security: fixture().security, ...services },
  } }
}
async function bounded(promise, phase) {
  let timer
  try { return await Promise.race([promise, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('SYNTHETIC_LIFECYCLE_' + phase)), 2000) })]) }
  finally { clearTimeout(timer) }
}
test('actual plugin lifecycle keeps initialization private and latches stop before owner drain', async () => {
  const plugin = require('../index.cjs'), flag = require('../lib/sealed-export/stock-preparation-runtime-config.cjs').FEATURE_FLAG, previous = process.env[flag]
  process.env[flag] = 'false'
  let release, binding
  const drain = new Promise(resolve => { release = resolve }), events = []
  const f = pluginContext({
    yidaInitializationRuntime: { async activate(value) { binding = value; return { stop() { events.push('init-stop'); return drain } } } },
    yidaOwnerRuntime: { async activate() { return { async stop() { events.push('owner-stop') } } } },
  })
  try {
    await bounded(plugin.activate(f.context), 'ACTIVATE')
    assert.deepEqual(Object.keys(binding), ['verifyBinding', 'createInitializationProducer'])
    assert.equal(f.namespaces.size, 1)
    assert.equal(Object.keys(f.namespaces.get('integration-core')).some(key => /initialization/iu.test(key)), false)
    assert.equal(f.routes.some(route => /initialization/iu.test(route.path)), false)
    const stopped = plugin.deactivate()
    assert.deepEqual(events, ['init-stop', 'owner-stop'])
    let done = false; stopped.then(() => { done = true })
    await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false)
    release(); await bounded(stopped, 'DRAIN')
  } finally { release?.(); await bounded(plugin.deactivate(), 'CLEANUP'); if (previous === undefined) delete process.env[flag]; else process.env[flag] = previous }
})
test('actual plugin initialization activation refusal remains fixed and owner capability drains on deactivation', async () => {
  const plugin = require('../index.cjs'), flag = require('../lib/sealed-export/stock-preparation-runtime-config.cjs').FEATURE_FLAG, previous = process.env[flag]
  process.env[flag] = 'false'
  let stopped = 0
  const f = pluginContext({
    yidaOwnerRuntime: { async activate() { return { async stop() { stopped++ } } } },
    yidaInitializationRuntime: { async activate() { throw new Error('SYNTHETIC_PRIVATE_DETAIL') } },
  })
  try {
    await assert.rejects(bounded(plugin.activate(f.context), 'ACTIVATE'), { message: 'YIDA_INITIALIZATION_RUNTIME_UNAVAILABLE' })
    assert.equal(stopped, 0)
    await plugin.deactivate(); assert.equal(stopped, 1)
  } finally { await plugin.deactivate(); if (previous === undefined) delete process.env[flag]; else process.env[flag] = previous }
})
test('Y2 additional target: own slot, material and sealed locator; lister names app/form per slot; one target per form', async () => {
  const [{ createYidaInitializationBinding }] = await modules, f = fixture(), request = await input()
  delete request.attestation.organizationId
  const producer = createYidaInitializationBinding({ security: f.security }).createInitializationProducer(actor())
  // No slot 1 yet: an additional target cannot exist before the initialized first target.
  const early = structuredClone(request); early.draft.config.target.formUuid = 'FORM-SYNTHETIC-Y2-EARLY'
  await assert.rejects(producer.registerTargetInTransaction(f.raw, early), fixed('UNAVAILABLE'))
  assert.equal((f.rows.get('integration_yida_approved_target') ?? []).length, 0)
  const first = await producer.initializeInTransaction(f.raw, request)
  const second = structuredClone(request)
  second.commandId = '22222222-2222-4222-8222-222222222222'
  second.draft.config.target.formUuid = 'FORM-SYNTHETIC-Y2-SECOND'
  second.attestation.reviewRef = 'synthetic-review-second'
  const made = await producer.registerTargetInTransaction(f.raw, second)
  assert.deepEqual(Object.keys(made).sort(), ['credentialGeneration', 'credentialRef', 'draft', 'slot', 'targetRef'])
  assert.equal(made.slot, 2); assert.equal(made.credentialGeneration, 1)
  assert.notEqual(made.targetRef, first.targetRef); assert.notEqual(made.credentialRef, first.credentialRef)
  assert.notEqual(made.draft.targetRef, first.draft.targetRef)
  const targets = f.rows.get('integration_yida_approved_target'), audits = f.rows.get('integration_yida_approved_target_audit')
  assert.deepEqual(targets.map(row => row.slot), [1, 2]); assert.deepEqual(audits.map(row => row.slot), [1, 2])
  // Its own attestation and locator are sealed in its own envelope; nothing plain in the row.
  const envelope = JSON.parse(await f.security.decrypt(targets[1].evidence_encrypted))
  assert.deepEqual(JSON.parse(await f.security.decrypt(targets[0].evidence_encrypted)).attestation, request.attestation)
  assert.deepEqual(envelope.attestation, second.attestation)
  assert.equal(envelope.slot, 2); assert.equal(envelope.targetRef, made.targetRef)
  assert.equal(envelope.attestation.reviewRef, 'synthetic-review-second')
  assert.equal(envelope.locator.formUuid, 'FORM-SYNTHETIC-Y2-SECOND')
  assert.equal(JSON.stringify(targets).includes('FORM-SYNTHETIC-Y2-SECOND'), false)
  const listed = await producer.listTargetsInTransaction(f.raw)
  assert.deepEqual(listed.map(row => [row.slot, row.targetRef, row.formUuid]),
    [[1, first.targetRef, request.draft.config.target.formUuid], [2, made.targetRef, 'FORM-SYNTHETIC-Y2-SECOND']])
  assert.equal(JSON.stringify(listed).includes(request.material.appSecret), false)
  // The same form again (another command, another material) is refused: one approved target per locator.
  const again = structuredClone(second); again.commandId = '33333333-3333-4333-8333-333333333333'
  await assert.rejects(producer.registerTargetInTransaction(f.raw, again), fixed('UNAVAILABLE'))
  // The first target's form cannot become a second slot either.
  const firstForm = structuredClone(request); firstForm.commandId = '44444444-4444-4444-8444-444444444444'
  await assert.rejects(producer.registerTargetInTransaction(f.raw, firstForm), fixed('UNAVAILABLE'))
  assert.deepEqual(f.rows.get('integration_yida_approved_target').map(row => row.slot), [1, 2])
  assert.equal(f.statements.some(sql => /integration_yida_(send_|delivery_|create_fence)/u.test(sql)), false)
})
test('Y2 another owner context cannot add a slot to, or list, the first owner targets', async () => {
  const [{ createYidaInitializationBinding }] = await modules, f = fixture(), request = await input()
  const binding = createYidaInitializationBinding({ security: f.security })
  await binding.createInitializationProducer(actor()).initializeInTransaction(f.raw, request)
  const other = binding.createInitializationProducer({ ...actor(), actorId: 'synthetic-other-owner' })
  const second = structuredClone(request); second.draft.config.target.formUuid = 'FORM-SYNTHETIC-Y2-OTHER'
  await assert.rejects(other.registerTargetInTransaction(f.raw, second), fixed('UNAVAILABLE'))
  const listed = await other.listTargetsInTransaction(f.raw)
  assert.deepEqual(listed, [])
  assert.equal(f.rows.get('integration_yida_approved_target').length, 1)
})
