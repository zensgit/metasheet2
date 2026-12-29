import { createHash, randomUUID } from 'node:crypto'
import { types } from 'node:util'
import canonical from './gip-canonical-json.cjs'
import credentials from './credential-store.cjs'
import database from './db.cjs'
import credentialMaterials from './yida-credential-material-store.cjs'
import { createInternalYidaDraftTransactionReader } from './yida-draft-plan-store.mjs'

// Unregistered internal persistence, not an authorization boundary. A future
// host entry must establish live integration-admin AND this exact owner before
// calling it. Context and human attestation alone never prove that authority.
// No token, grant, delivery preparation, transport, or automatic verification.
const TARGET = 'integration_yida_approved_target'
const AUDIT = 'integration_yida_approved_target_audit'
const MATERIALS = 'integration_yida_credential_materials'
const REANCHORS = 'integration_yida_target_reanchors'
const CHAIN_PAGE = 128
const CONTEXT = ['tenantId', 'workspaceId', 'ownerId']
const MAX_BYTES = 262144
// Y2 multi-target: slots 2..MAX_SLOT are additional targets of the slot-1 owner (migration
// zzzz20261103130000). Only an explicit targetRef read or the additional writer accepts them;
// every legacy (no targetRef) path still selects and requires slot 1 exactly.
const MAX_SLOT = 16
const TARGET_REF = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ERROR_CODES = new Set(['INPUT', 'UNAVAILABLE', 'NOT_FOUND', 'CONFLICT'])
const ownErrors = new WeakMap()
// Only the settings verifier needs to distinguish failure to open the already
// scoped, locked material. The public error stays the same, with no extra fields.
const unreadableMaterial = new WeakSet()
export function isYidaTargetMaterialUnavailable(error) { return unreadableMaterial.has(error) }
const { stableCanonicalStringify, deepCloneFrozenCanonical } = canonical

export class YidaApprovedTargetError extends Error {
  constructor(code) {
    const fixed = ERROR_CODES.has(code) ? code : 'UNAVAILABLE'
    super(`YIDA_APPROVED_TARGET_${fixed}`)
    this.name = 'YidaApprovedTargetError'
    this.code = this.message
    ownErrors.set(this, fixed)
  }
}
function fail(code) { throw new YidaApprovedTargetError(code) }
const SLOT_RACE = new YidaApprovedTargetError('CONFLICT')
function slotRace(error) {
  if (!error || typeof error !== 'object' || types.isProxy(error)) return false
  // PG's own data fields identify this one retryable INSERT constraint. Do not
  // inspect foreign getters/prototypes while closing an unknown rejection.
  return Object.getOwnPropertyDescriptor(error, 'code')?.value === '23505'
    && Object.getOwnPropertyDescriptor(error, 'constraint')?.value === 'integration_yida_approved_target_pkey'
}
function record(value, keys, ...optional) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) fail('INPUT')
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail('INPUT')
  const descriptors = Object.getOwnPropertyDescriptors(value)
  keys = keys.filter(key => !optional.includes(key) || Object.hasOwn(descriptors, key))
  if (Reflect.ownKeys(descriptors).length !== keys.length || keys.some(key => !Object.hasOwn(descriptors, key))) fail('INPUT')
  const result = {}
  for (const key of keys) {
    const property = descriptors[key]
    if (!property.enumerable || !Object.hasOwn(property, 'value')) fail('INPUT')
    Object.defineProperty(result, key, { value: property.value, enumerable: true })
  }
  return result
}
function opaque(value) {
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value
    || /[\u0000-\u001f\u007f]/u.test(value)) fail('INPUT')
  return value
}
function generation(value) {
  if (!Number.isInteger(value) || value < 1 || value > 2147483647) fail('INPUT')
  return value
}
function attestation(value) {
  const result = record(value, ['kind', 'reviewRef', 'organizationId', 'executionIdentity'], 'organizationId')
  if (result.kind !== 'owner-reviewed-target') fail('INPUT')
  opaque(result.reviewRef)
  if (Object.hasOwn(result, 'organizationId')) opaque(result.organizationId)
  opaque(result.executionIdentity)
  return Object.freeze(result)
}
function cipher(value) {
  if (typeof value !== 'string' || !value.startsWith('enc:') || value.length <= 4
    || Buffer.byteLength(value, 'utf8') > MAX_BYTES) fail('UNAVAILABLE')
  return value
}
function encode(value) {
  const text = stableCanonicalStringify(value)
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) fail('UNAVAILABLE')
  return text
}
const first = result => (Array.isArray(result) ? result : result?.rows)?.[0] ?? null
const digest = encrypted => createHash('sha256').update(cipher(encrypted)).digest('hex')
// Earlier private writes predate the owner command. They authenticate but cannot replay it.
function connectionBinding(value) {
  if (!Object.hasOwn(value, 'connectionId')) return {}
  if (typeof value.connectionId !== 'string' || !TARGET_REF.test(value.connectionId)) fail('INPUT')
  return { connectionId: value.connectionId }
}

// Keep the original attestation intact. Only the authenticated head can name
// the executor of a later generation, even if the old executor still matches.
export function effectiveYidaExecutionIdentity(approved) {
  return approved.target.credential_generation === 1
    ? approved.envelope.attestation.executionIdentity
    : opaque(approved.reanchor?.executionIdentity)
}

function createApprovedTargetInternals({ db, security, context } = {}) {
  const fixed = record(context, CONTEXT)
  opaque(fixed.tenantId); opaque(fixed.ownerId)
  if (fixed.workspaceId !== null) fail('INPUT')
  Object.freeze(fixed)
  if (!security
    || typeof security.encrypt !== 'function' || typeof security.decrypt !== 'function') fail('UNAVAILABLE')
  const vault = credentials.createCredentialStore({ security })
  const replay = createInternalYidaDraftTransactionReader({ security, context: fixed })
  const openLockedMaterial = credentialMaterials.createInternalYidaLockedTargetMaterial({ security, context: fixed })
  const scope = { tenant_id: fixed.tenantId, workspace_id: null, owner_id: fixed.ownerId }

  async function transaction(callback) {
    try {
      if (!db || typeof db.transaction !== 'function') fail('UNAVAILABLE')
      return await db.transaction(async trx => {
        if (!trx || ['setTransactionIsolationLevel', 'select', 'selectOne', 'selectOneForUpdate', 'insertOne']
          .some(key => typeof trx[key] !== 'function')) fail('UNAVAILABLE')
        await trx.setTransactionIsolationLevel('read committed')
        return callback(trx)
      })
    } catch (error) {
      // Identity/WeakMap operations do not consult foreign prototypes, getters,
      // code or message. Even our exported errors may have been mutated by a
      // caller; rebuild them from the closed, private constructor record.
      if (error === SLOT_RACE) throw SLOT_RACE
      // A COMMIT reply failure is unknown. Never retry it or claim rollback.
      fail(ownErrors.get(error) || 'UNAVAILABLE')
    }
  }
  function owned(row, code, anySlot = false) {
    if (!row || row.tenant_id !== fixed.tenantId || row.workspace_id !== null
      || row.owner_id !== fixed.ownerId) fail(code)
    const slotValid = anySlot ? Number.isInteger(row.slot) && row.slot >= 1 && row.slot <= MAX_SLOT : row.slot === 1
    if (!slotValid || typeof row.target_ref !== 'string' || !/^[0-9a-f-]{36}$/.test(row.target_ref) || row.evidence_version !== 1
      || row.status !== 'manually_confirmed') fail('UNAVAILABLE')
  }
  async function material(trx, credentialRef, missing = 'CONFLICT') {
    // Lock the scoped material before replay. Registration needs only its metadata.
    const row = await trx.selectOneForUpdate(MATERIALS, { credential_ref: credentialRef, ...scope })
    if (!row || row.credential_ref !== credentialRef || row.tenant_id !== fixed.tenantId
      || row.workspace_id !== null || row.owner_id !== fixed.ownerId) fail(missing)
    if (!Number.isInteger(row.generation) || row.generation < 1 || row.generation > 2147483647
      || !['current', 'revoked'].includes(row.status)) fail('UNAVAILABLE')
    return row
  }
  function binding(row) {
    return { purpose: 'yida-approved-target', schemaVersion: 1, ...fixed, slot: row.slot, targetRef: row.target_ref,
      evidenceVersion: 1, operationId: row.operation_id, draftTargetRef: row.draft_target_ref,
      planDigest: row.plan_digest, locatorDigest: row.locator_digest, keyDefinitionDigest: row.key_definition_digest,
      credentialRef: row.credential_ref, credentialGeneration: row.credential_generation }
  }
  async function unseal(row) {
    try {
      const text = await vault.decrypt(cipher(row.evidence_encrypted))
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_BYTES) fail('UNAVAILABLE')
      const expected = binding(row)
      const envelope = record(JSON.parse(text), [...Object.keys(expected), 'locator', 'keyDefinition', 'attestation'])
      if (!Object.entries(expected).every(([key, value]) => envelope[key] === value)) fail('UNAVAILABLE')
      attestation(envelope.attestation)
      return envelope
    } catch { fail('UNAVAILABLE') }
  }
  function matchesPlan(row, envelope, checked) {
    if (row.locator_digest !== checked.compiled.locatorDigest
      || row.key_definition_digest !== checked.compiled.keyDefinitionDigest
      || encode(envelope.locator) !== encode(checked.compiled.locator)
      || encode(envelope.keyDefinition) !== encode(checked.compiled.keyDefinition)) fail('CONFLICT')
  }
  function view(row, current) {
    return deepCloneFrozenCanonical({ targetRef: row.target_ref, evidenceVersion: row.evidence_version,
      status: 'manually_confirmed', identityKind: 'owner-attested-single-target',
      evidenceStatus: current.status === 'current' && current.generation === row.credential_generation ? 'current' : 'invalidated',
      canSend: false, canApply: false, tokenIssued: false, externalWriteAttempted: false })
  }
  async function encryptEvidence(value) {
    return cipher(await vault.encrypt(encode(value)))
  }
  function seal(row, checked, reviewed) {
    return encryptEvidence({ ...binding(row), locator: checked.compiled.locator,
      keyDefinition: checked.compiled.keyDefinition, attestation: reviewed })
  }
  function reanchorBinding(target, envelope, row, previousEvidence) {
    return { purpose: 'yida-target-reanchor', schemaVersion: 1, tenantId: fixed.tenantId, workspaceId: null,
      fixedOwnerId: fixed.ownerId, actingUserId: opaque(row.actor_id), targetRef: target.target_ref,
      credentialRef: target.credential_ref, oldGeneration: row.old_generation, newGeneration: row.new_generation,
      commandId: row.command_id, locator: envelope.locator, organizationId: envelope.attestation.organizationId ?? null,
      previousEvidenceDigest: digest(previousEvidence) }
  }
  async function openReanchor(target, envelope, row, previousEvidence, expectedGeneration) {
    try {
      const link = record(row, ['target_ref', 'credential_ref', 'tenant_id', 'workspace_id', 'owner_id', 'actor_id',
        'old_generation', 'new_generation', 'command_id', 'evidence_encrypted', 'created_at'])
      if (link.target_ref !== target.target_ref || link.credential_ref !== target.credential_ref
        || link.tenant_id !== fixed.tenantId || link.workspace_id !== null || link.owner_id !== fixed.ownerId
        || link.old_generation !== expectedGeneration - 1 || link.new_generation !== expectedGeneration
        || typeof link.command_id !== 'string' || !TARGET_REF.test(link.command_id)) fail('UNAVAILABLE')
      const text = await vault.decrypt(cipher(link.evidence_encrypted))
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_BYTES) fail('UNAVAILABLE')
      const expected = reanchorBinding(target, envelope, link, previousEvidence)
      const opened = record(JSON.parse(text), [...Object.keys(expected), 'executionIdentity', 'materialDigest', 'connectionId'], 'connectionId')
      const connection = connectionBinding(opened)
      const executionIdentity = opaque(opened.executionIdentity), materialDigest = opened.materialDigest
      if (typeof materialDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(materialDigest)
        || text !== encode({ ...expected, executionIdentity, materialDigest, ...connection })) fail('UNAVAILABLE')
      return { commandId: link.command_id, executionIdentity, materialDigest, evidence: link.evidence_encrypted, ...connection }
    } catch { fail('UNAVAILABLE') }
  }
  async function readChain(trx, target, envelope, locked) {
    // Select by target alone, including when generation is one. Filtering by
    // owner, credential or generation would hide foreign or surplus evidence.
    let head = null, next = 2
    const commands = new Set()
    for (;;) {
      const result = await trx.select(REANCHORS, { where: { target_ref: target.target_ref },
        orderBy: ['new_generation', 'ASC'], limit: CHAIN_PAGE, offset: next - 2 })
      const rows = Array.isArray(result) ? result : result?.rows
      if (!Array.isArray(rows) || rows.length > CHAIN_PAGE) fail('UNAVAILABLE')
      for (const link of rows) {
        if (next > locked.generation) fail('UNAVAILABLE')
        head = await openReanchor(target, envelope, link, head?.evidence ?? target.evidence_encrypted, next)
        if (commands.has(head.commandId)) fail('UNAVAILABLE')
        commands.add(head.commandId)
        next++
      }
      if (rows.length < CHAIN_PAGE) break
    }
    if (next - 1 !== locked.generation || (head && head.materialDigest !== digest(locked.material_encrypted))) fail('UNAVAILABLE')
    return head
  }
  function registration(input) {
    const parsed = record(input, ['operationId', 'credentialRef', 'credentialGeneration', 'attestation'])
    opaque(parsed.operationId); opaque(parsed.credentialRef); generation(parsed.credentialGeneration)
    const reviewed = attestation(parsed.attestation)
    return { parsed, reviewed }
  }
  async function registerInTransaction(trx, input, { parsed, reviewed } = registration(input)) {
    // Match the actual host CRUD transaction. Never call transaction/SET or
    // retry here: a failed statement belongs to this transaction's owner.
    if (!trx || typeof trx !== 'object' || types.isProxy(trx) || Array.isArray(trx)
      || ['select', 'selectOne', 'selectOneForUpdate', 'insertOne'].some(key => {
        const property = Object.getOwnPropertyDescriptor(trx, key)
        return !property || !Object.hasOwn(property, 'value') || typeof property.value !== 'function'
      })) fail('UNAVAILABLE')
    const existing = await trx.selectOneForUpdate(TARGET, { slot: 1 })
    if (existing) owned(existing, 'CONFLICT')
    const current = await material(trx, parsed.credentialRef)
    if (current.status !== 'current' || current.generation !== parsed.credentialGeneration) fail('CONFLICT')
    const checked = await replay(trx, { operationId: parsed.operationId })
    if (checked.compiled.source.config.intent !== 'create') fail('CONFLICT')
    if (existing) {
      const envelope = await unseal(existing)
      matchesPlan(existing, envelope, checked)
      if (existing.credential_ref !== parsed.credentialRef || existing.credential_generation !== parsed.credentialGeneration
        || encode(envelope.attestation) !== encode(reviewed)) fail('CONFLICT')
      return Object.freeze({ ...view(existing, current), reused: true })
    }
    const row = { slot: 1, target_ref: randomUUID(), ...scope, evidence_version: 1, status: 'manually_confirmed',
      operation_id: checked.operation.operation_id, draft_target_ref: checked.target.target_ref,
      plan_digest: checked.compiled.planDigest, locator_digest: checked.compiled.locatorDigest,
      key_definition_digest: checked.compiled.keyDefinitionDigest,
      credential_ref: parsed.credentialRef, credential_generation: parsed.credentialGeneration }
    const encrypted = await seal(row, checked, reviewed)
    let inserted
    try { inserted = first(await trx.insertOne(TARGET, { ...row, evidence_encrypted: encrypted })) }
    catch (error) {
      if (slotRace(error)) throw SLOT_RACE
      throw error
    }
    owned(inserted, 'UNAVAILABLE')
    if (!Object.entries(row).every(([key, value]) => inserted[key] === value)
      || inserted.evidence_encrypted !== encrypted) fail('UNAVAILABLE')
    const audit = first(await trx.insertOne(AUDIT, { id: randomUUID(), slot: 1, target_ref: row.target_ref,
      actor_id: fixed.ownerId, evidence_version: 1, event: 'register_target' }))
    if (!audit || audit.slot !== 1 || audit.target_ref !== row.target_ref || audit.actor_id !== fixed.ownerId
      || audit.evidence_version !== 1 || audit.event !== 'register_target') fail('UNAVAILABLE')
    matchesPlan(inserted, await unseal(inserted), checked)
    return Object.freeze({ ...view(inserted, current), reused: false })
  }
  async function register(input) {
    const checkedInput = registration(input)
    // Only the precise first-slot INSERT race can retry. Every loser replays
    // and compares with the committed permanent binding before returning it.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await transaction(trx => registerInTransaction(trx, input, checkedInput))
      } catch (error) {
        if (error !== SLOT_RACE) throw error
        if (attempt === 1) fail('CONFLICT')
      }
    }
    fail('CONFLICT')
  }
  async function readVerifiedInTransaction(trx, targetRef, inspectOnly = false) {
    try {
      if (!trx || ['select', 'selectOne', 'selectOneForUpdate'].some(key => typeof trx[key] !== 'function')) fail('UNAVAILABLE')
      // Only the legacy unnamed read selects slot one. Explicit references never fall back.
      if (targetRef !== undefined && (typeof targetRef !== 'string' || !TARGET_REF.test(targetRef))) fail('INPUT')
      const row = targetRef === undefined
        ? await trx.selectOneForUpdate(TARGET, { slot: 1 })
        : await trx.selectOneForUpdate(TARGET, { target_ref: targetRef })
      owned(row, 'NOT_FOUND', targetRef !== undefined)
      if (targetRef !== undefined && row.target_ref !== targetRef) fail('NOT_FOUND')
      const envelope = await unseal(row)
      if (!inspectOnly && row.credential_generation !== 1) fail('UNAVAILABLE')
      const locked = await material(trx, row.credential_ref, inspectOnly ? 'CONFLICT' : 'UNAVAILABLE')
      // Public inspection can report invalidated legacy registrations and revoked
      // material. Neither can produce a binding for use or replacement.
      const invalidated = inspectOnly && (row.credential_generation !== 1 || locked.status !== 'current')
      const head = invalidated ? null : await readChain(trx, row, envelope, locked)
      const opened = inspectOnly && !head ? null : await openLockedMaterial(trx, locked).catch(() => {
        const failure = new YidaApprovedTargetError('UNAVAILABLE')
        unreadableMaterial.add(failure)
        throw failure
      })
      if (head && head.executionIdentity !== opened.executionIdentity) fail('UNAVAILABLE')
      const checked = await replay(trx, { operationId: row.operation_id })
      if (checked.operation.plan_digest !== row.plan_digest || checked.target.target_ref !== row.draft_target_ref
        || checked.compiled.source.config.intent !== 'create') fail('UNAVAILABLE')
      matchesPlan(row, envelope, checked)
      const target = head ? { ...row, credential_generation: locked.generation } : row
      if (inspectOnly) return view(target, invalidated ? { status: 'invalidated' } : locked)
      const approved = { target, envelope, current: opened.current, checked,
        ...(head ? { reanchor: { commandId: head.commandId, executionIdentity: head.executionIdentity } } : {}) }
      return { approved, opened, previousEvidence: head?.evidence ?? row.evidence_encrypted }
    } catch (error) {
      if (unreadableMaterial.has(error)) throw error
      fail(ownErrors.get(error) || 'UNAVAILABLE')
    }
  }
  async function inspect(input = {}) {
    record(input, [])
    return transaction(trx => readVerifiedInTransaction(trx, undefined, true))
  }
  async function verifiedBinding(trx, targetRef) {
    if (targetRef === undefined) fail('INPUT')
    const result = await readVerifiedInTransaction(trx, targetRef)
    if (result.opened.executionIdentity !== effectiveYidaExecutionIdentity(result.approved)) fail('UNAVAILABLE')
    return result
  }
  async function reanchorInTransaction(trx, actingUserId, input) {
    const parsed = record(input, ['targetRef', 'credentialRef', 'expectedGeneration', 'commandId', 'material',
      'executionIdentity', 'organizationId', 'connectionId'], 'organizationId', 'connectionId')
    const connection = connectionBinding(parsed)
    const { targetRef, credentialRef, expectedGeneration, commandId, executionIdentity } = parsed
    const bundle = record(parsed.material, ['appKey', 'appSecret', 'systemToken', 'userId'])
    if (![targetRef, credentialRef, commandId].every(id => typeof id === 'string' && TARGET_REF.test(id))
      || generation(expectedGeneration) === 2147483647 || opaque(executionIdentity) !== bundle.userId) fail('INPUT')
    if (Object.hasOwn(parsed, 'organizationId')) opaque(parsed.organizationId)
    const { approved, opened, previousEvidence } = await verifiedBinding(trx, targetRef)
    const { target, envelope } = approved
    if (credentialRef !== target.credential_ref || expectedGeneration !== target.credential_generation
      || Object.hasOwn(parsed, 'organizationId') !== Object.hasOwn(envelope.attestation, 'organizationId')
      || parsed.organizationId !== envelope.attestation.organizationId) fail('CONFLICT')

    const credentialGeneration = expectedGeneration + 1
    const row = { ...scope, target_ref: targetRef, credential_ref: credentialRef, old_generation: expectedGeneration,
      new_generation: credentialGeneration, command_id: commandId, actor_id: actingUserId }
    const materialDigest = digest(await opened.replace(bundle, actingUserId))
    const encrypted = await encryptEvidence({ ...reanchorBinding(target, envelope, row, previousEvidence),
      materialDigest, executionIdentity, ...connection })
    const result = await trx.insertOne(REANCHORS, { ...row, evidence_encrypted: encrypted })
    const rows = Array.isArray(result) ? result : result?.rows
    if (!Array.isArray(rows) || rows.length !== 1) fail('UNAVAILABLE')
    const inserted = rows[0]
    if (!inserted || inserted.evidence_encrypted !== encrypted
      || !Object.entries(row).every(([key, value]) => inserted[key] === value)) fail('UNAVAILABLE')
    const link = await openReanchor(target, envelope, inserted, previousEvidence, credentialGeneration)
    if (link.executionIdentity !== executionIdentity || link.materialDigest !== materialDigest
      || link.connectionId !== parsed.connectionId) fail('UNAVAILABLE')
    return Object.freeze({ targetRef, credentialRef, credentialGeneration, commandId })
  }
  // Same closed host-handle rule as registerInTransaction: own data methods only, no Proxy/inheritance.
  function structured(trx) {
    if (!trx || typeof trx !== 'object' || types.isProxy(trx) || Array.isArray(trx)) fail('UNAVAILABLE')
    for (const method of ['select', 'selectOne', 'selectOneForUpdate', 'insertOne']) {
      const own = Object.getOwnPropertyDescriptor(trx, method)
      if (!own || !Object.hasOwn(own, 'value') || typeof own.value !== 'function') fail('UNAVAILABLE')
    }
  }
  function listed(result) {
    const rows = Array.isArray(result) ? result : result?.rows
    if (!Array.isArray(rows) || rows.length > MAX_SLOT) fail('UNAVAILABLE')
    return rows
  }
  async function ownerTargets(trx) {
    const rows = listed(await trx.select(TARGET, { where: { tenant_id: fixed.tenantId, owner_id: fixed.ownerId },
      orderBy: ['slot', 'ASC'], limit: MAX_SLOT + 1 }))
    for (const row of rows) owned(row, 'UNAVAILABLE', true)
    return rows
  }
  // Y2: an additional target (slot 2..16) of the SAME slot-1 owner/tenant, with its own attestation,
  // its own sealed locator (app/form) and its own current credential material. Caller owns the
  // transaction; the slot-1 row is locked first, so concurrent registrations serialize on it.
  async function registerAdditionalInTransaction(trx, input) {
    const { parsed, reviewed } = registration(input)
    structured(trx)
    const firstTarget = await trx.selectOneForUpdate(TARGET, { slot: 1 })
    owned(firstTarget, 'CONFLICT')
    const existing = await ownerTargets(trx)
    const slot = Math.max(...existing.map(row => row.slot)) + 1
    if (!existing.some(row => row.slot === 1 && row.target_ref === firstTarget.target_ref) || slot > MAX_SLOT) fail('CONFLICT')
    const current = await material(trx, parsed.credentialRef)
    if (current.status !== 'current' || current.generation !== parsed.credentialGeneration) fail('CONFLICT')
    const checked = await replay(trx, { operationId: parsed.operationId })
    if (checked.compiled.source.config.intent !== 'create') fail('CONFLICT')
    // One approved target per app/form locator and per credential material.
    if (existing.some(row => row.draft_target_ref === checked.target.target_ref
      || row.locator_digest === checked.compiled.locatorDigest || row.credential_ref === parsed.credentialRef)) fail('CONFLICT')
    const row = { slot, target_ref: randomUUID(), ...scope, evidence_version: 1, status: 'manually_confirmed',
      operation_id: checked.operation.operation_id, draft_target_ref: checked.target.target_ref,
      plan_digest: checked.compiled.planDigest, locator_digest: checked.compiled.locatorDigest,
      key_definition_digest: checked.compiled.keyDefinitionDigest,
      credential_ref: parsed.credentialRef, credential_generation: parsed.credentialGeneration }
    const encrypted = await seal(row, checked, reviewed)
    const inserted = first(await trx.insertOne(TARGET, { ...row, evidence_encrypted: encrypted }))
    owned(inserted, 'UNAVAILABLE', true)
    if (!Object.entries(row).every(([key, value]) => inserted[key] === value)
      || inserted.evidence_encrypted !== encrypted) fail('UNAVAILABLE')
    const audit = first(await trx.insertOne(AUDIT, { id: randomUUID(), slot, target_ref: row.target_ref,
      actor_id: fixed.ownerId, evidence_version: 1, event: 'register_target' }))
    if (!audit || audit.slot !== slot || audit.target_ref !== row.target_ref || audit.actor_id !== fixed.ownerId
      || audit.evidence_version !== 1 || audit.event !== 'register_target') fail('UNAVAILABLE')
    matchesPlan(inserted, await unseal(inserted), checked)
    return Object.freeze({ ...view(inserted, current), slot, reused: false })
  }
  // Y2: the owner's targets with their sealed app/form identifiers, for the owner-authorized,
  // no-store target picker only. Never logged; no material, digest or attestation value leaves.
  async function listInTransaction(trx) {
    structured(trx)
    const targets = []
    for (const row of await ownerTargets(trx)) {
      const envelope = await unseal(row)
      targets.push({ slot: row.slot, targetRef: row.target_ref,
        appType: opaque(envelope.locator?.appType), formUuid: opaque(envelope.locator?.formUuid) })
    }
    return deepCloneFrozenCanonical(targets)
  }
  return { publicStore: Object.freeze({ register, inspect }),
    reanchorInTransaction,
    readVerifiedInTransaction: async (trx, targetRef) => (await readVerifiedInTransaction(trx, targetRef)).approved,
    async verifyBindingInTransaction(trx, targetRef) {
      const { approved: { target, reanchor } } = await verifiedBinding(trx, targetRef)
      return Object.freeze({ ...fixed, slot: target.slot, targetRef: target.target_ref, draftTargetRef: target.draft_target_ref,
        operationId: target.operation_id, credentialRef: target.credential_ref, credentialGeneration: target.credential_generation,
        evidenceVersion: target.evidence_version, ...(reanchor ? { reanchorCommandId: reanchor.commandId } : {}) })
    },
    async registerAdditionalInTransaction(trx, input) {
      try { return await registerAdditionalInTransaction(trx, input) } catch (error) { fail(ownErrors.get(error) || 'UNAVAILABLE') }
    },
    async listInTransaction(trx) {
      try { return await listInTransaction(trx) } catch (error) { fail(ownErrors.get(error) || 'UNAVAILABLE') }
    },
    async registerInTransaction(trx, input) {
      try { return await registerInTransaction(trx, input) }
      // SLOT_RACE stays private. Composition gets a fresh closed CONFLICT and
      // must abort its outer transaction, without our public retry loop.
      catch (error) { fail(ownErrors.get(error) || 'UNAVAILABLE') }
    } }
}

export function createYidaApprovedTargetStore(options = {}) {
  // Preserve input validation ahead of the public transaction capability check;
  // private composition deliberately does not provide its own transaction.
  const internals = createApprovedTargetInternals(options)
  if (!options.db || typeof options.db.transaction !== 'function') fail('UNAVAILABLE')
  return internals.publicStore
}

// Private host composition, never the public plugin API. Caller already owns
// its transaction and isolation. Lock order: permanent slot, 090, original 091.
// Unlike public inspect (which can report stale evidence), this reader requires
// current material and authenticates its full envelope without returning it.
export function createInternalYidaApprovedTargetTransactionReader({ security, context } = {}) {
  return createApprovedTargetInternals({ security, context }).readVerifiedInTransaction
}

// Private host composition only. Even slot one must be named by its receipt.
export function createInternalYidaBindingVerifier(options) {
  const { security } = record(options, ['security'])
  return async (trx, context, targetRef) => {
    try {
      if (targetRef === undefined) fail('INPUT')
      const { verifyBindingInTransaction } = createApprovedTargetInternals({ security, context })
      return await verifyBindingInTransaction(database.createDb({ database: trx }), targetRef)
    } catch { fail('UNAVAILABLE') }
  }
}

// Private persistence only. A future host must authorize the actor and supply
// an open transaction, rolling it back on ANY rejection. No automatic retries.
export function createInternalYidaTargetReanchorWriter(options) {
  const { security } = record(options, ['security'])
  return async (trx, identity, input) => {
    try {
      const { query } = record(trx, ['query'])
      if (typeof query !== 'function' || types.isProxy(query)) fail('UNAVAILABLE')
      const db = database.createDb({ database: { async query(sql, params) {
        const result = await Reflect.apply(query, trx, [sql, params])
        if (!result || types.isProxy(result) || !Array.isArray(result.rows)) fail('UNAVAILABLE')
        return result.rows
      } } })
      const { tenantId, workspaceId, fixedOwnerId, actingUserId } = record(identity,
        ['tenantId', 'workspaceId', 'fixedOwnerId', 'actingUserId'])
      const context = { tenantId, workspaceId, ownerId: fixedOwnerId }
      const { reanchorInTransaction } = createApprovedTargetInternals({ security, context })
      return await reanchorInTransaction(db, opaque(actingUserId), input)
    } catch { fail('UNAVAILABLE') }
  }
}

// Internal persistence capability only. Actual host ACL and a server-owned
// tenant/owner anchor must precede any future online use of this writer.
export function createInternalYidaApprovedTargetTransactionWriter(options = {}) {
  try {
    const parsed = record(options, ['security', 'context'])
    return createApprovedTargetInternals(parsed).registerInTransaction
  } catch (error) { fail(ownErrors.get(error) || 'UNAVAILABLE') }
}

// Y2 private host composition (multi-target switch ON only): the additional-target writer and the
// owner's target lister. Same transaction ownership and ACL preconditions as the slot-1 writer.
export function createInternalYidaAdditionalTargetTransactionWriter(options = {}) {
  try {
    const parsed = record(options, ['security', 'context'])
    return createApprovedTargetInternals(parsed).registerAdditionalInTransaction
  } catch (error) { fail(ownErrors.get(error) || 'UNAVAILABLE') }
}
export function createInternalYidaApprovedTargetTransactionLister(options = {}) {
  try {
    const parsed = record(options, ['security', 'context'])
    return createApprovedTargetInternals(parsed).listInTransaction
  } catch (error) { fail(ownErrors.get(error) || 'UNAVAILABLE') }
}
