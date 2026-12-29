import { types } from 'node:util'
import database from './db.cjs'
import credentialMaterials from './yida-credential-material-store.cjs'
import reconciliation from './yida-reconciliation-store.cjs'
import { compileYidaDraft } from './yida-draft-plan.mjs'
import { compileYidaTargetDefinition, yidaRawProjectConflict } from './yida-draft-compiler.mjs'
import { createInternalYidaDraftTransactionReader, createInternalYidaDraftTransactionWriter } from './yida-draft-plan-store.mjs'
import {
  createInternalYidaAdditionalTargetTransactionWriter, createInternalYidaApprovedTargetTransactionLister,
  createInternalYidaApprovedTargetTransactionReader, createInternalYidaApprovedTargetTransactionWriter,
  createInternalYidaBindingVerifier, createInternalYidaTargetReanchorWriter, effectiveYidaExecutionIdentity,
  isYidaTargetMaterialUnavailable,
} from './yida-approved-target-store.mjs'

// Private persistence composition only. The host must first establish actual
// live ACL, its permanent deployment anchor and command inside this transaction.
// Nothing here grants first-admin authority, starts a transaction or performs external IO.
const ownErrors = new WeakMap()
const productKey = ['projectNo', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode']
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
class YidaInitializationProducerError extends Error {
  constructor(code) {
    const fixed = code === 'INPUT' || code === 'IDENTITY_ALTERED' ? code : 'UNAVAILABLE'
    super(`YIDA_INITIALIZATION_PRODUCER_${fixed}`)
    this.name = 'YidaInitializationProducerError'
    this.code = this.message
    ownErrors.set(this, fixed)
  }
}
function fail(code = 'INPUT') { throw new YidaInitializationProducerError(code) }
function closed(error) { fail(ownErrors.get(error) || 'UNAVAILABLE') }
function record(value, keys, optionalKey) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) fail()
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) fail()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (optionalKey && !Object.hasOwn(descriptors, optionalKey)) keys = keys.filter(key => key !== optionalKey)
  if (Reflect.ownKeys(descriptors).length !== keys.length || keys.some(key => !Object.hasOwn(descriptors, key))) fail()
  const result = Object.create(null)
  for (const key of keys) {
    const property = descriptors[key]
    if (!property.enumerable || !Object.hasOwn(property, 'value')) fail()
    result[key] = property.value
  }
  return result
}
function id(value) {
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value
    || /[\u0000-\u001f\u007f]/u.test(value)) fail()
  return value
}
function securityCapability(value) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) fail()
  const result = Object.create(null)
  for (const name of ['encrypt', 'decrypt']) {
    const property = Object.getOwnPropertyDescriptor(value, name)
    if (!property || !Object.hasOwn(property, 'value') || typeof property.value !== 'function' || types.isProxy(property.value)) fail()
    const method = property.value
    result[name] = (...args) => Reflect.apply(method, value, args)
  }
  return Object.freeze(result)
}
function crud(rawTrx) {
  const parsed = record(rawTrx, ['query'])
  if (typeof parsed.query !== 'function' || types.isProxy(parsed.query)) fail()
  const query = parsed.query
  return database.createDb({ database: { async query(sql, params) {
    const result = await Reflect.apply(query, rawTrx, [sql, params])
    if (!result || types.isProxy(result) || !Array.isArray(result.rows)) fail('UNAVAILABLE')
    return result.rows
  } } })
}
function captureMaterial(input) {
  const material = record(input, ['appKey', 'appSecret', 'systemToken', 'userId'])
  for (const name of Object.keys(material)) {
    if (typeof material[name] !== 'string' || !material[name].trim() || material[name].length > (name === 'userId' ? 128 : 4096)) fail()
  }
  // Check, never trim or normalize, the four original material fields.
  if (Buffer.byteLength(JSON.stringify(material), 'utf8') > 16 * 1024) fail()
  return Object.freeze(material)
}
function capturedInput(input) {
  const parsed = record(input, ['commandId', 'material', 'draft', 'attestation'])
  if (typeof parsed.commandId !== 'string' || !UUID.test(parsed.commandId)) fail()
  const material = captureMaterial(parsed.material)
  const draft = record(parsed.draft, ['config', 'rowsText', 'allocation'])
  if (typeof draft.rowsText !== 'string' || Buffer.byteLength(draft.rowsText, 'utf8') > 128 * 1024) fail()
  const compiled = compileYidaDraft({ config: draft.config, rowsText: draft.rowsText, allocation: draft.allocation })
  if (compiled.source.config.intent !== 'create') fail()
  const attestation = record(parsed.attestation, ['kind', 'reviewRef', 'organizationId', 'executionIdentity'], 'organizationId')
  if (attestation.kind !== 'owner-reviewed-target') fail()
  id(attestation.reviewRef)
  if (Object.hasOwn(attestation, 'organizationId')) id(attestation.organizationId)
  id(attestation.executionIdentity)
  if (attestation.executionIdentity !== material.userId) fail()
  return Object.freeze({ commandId: parsed.commandId, material,
    draft: compiled.source, attestation: Object.freeze(attestation) })
}
function draftView(checked, reused) {
  return Object.freeze({ targetRef: checked.target.target_ref, operationId: checked.operation.operation_id,
    status: 'unverified', identityKind: 'local-unverified', canSend: false, canApply: false,
    tokenIssued: false, externalWriteAttempted: false, rowCount: checked.members.length,
    rows: Object.freeze(checked.members.map(row => Object.freeze({ rowKey: row.row_key, index: row.ordinal }))), reused })
}
export function createYidaInitializationBinding(options) {
  try {
    const parsed = record(options, ['security']), security = securityCapability(parsed.security)
    return Object.freeze({ verifyBinding: createInternalYidaBindingVerifier({ security }), createInitializationProducer(inputContext) {
      try {
        const actor = record(inputContext, ['actorId', 'tenantId', 'workspaceId'])
        if (actor.workspaceId !== null) fail()
        const context = Object.freeze({ ownerId: id(actor.actorId), tenantId: id(actor.tenantId), workspaceId: null })
        const options = { security, context }
        const writeMaterial = credentialMaterials.createInternalYidaCredentialTransactionWriter(options)
        const writeDraft = createInternalYidaDraftTransactionWriter(options)
        const writeTarget = createInternalYidaApprovedTargetTransactionWriter(options)
        const readDraft = createInternalYidaDraftTransactionReader(options)
        const readTarget = createInternalYidaApprovedTargetTransactionReader(options)
        const readMaterial = credentialMaterials.createInternalYidaCredentialExecutionReader(options)
        async function currentTarget(trx, targetRef) {
          const approved = await readTarget(trx, targetRef)
          const { target, envelope, checked } = approved
          const current = await readMaterial(trx, { credentialRef: target.credential_ref,
            credentialGeneration: target.credential_generation })
          const reviewed = envelope.attestation
          if (current.tenantId !== context.tenantId || current.workspaceId !== null || current.ownerId !== context.ownerId
            || current.credentialRef !== target.credential_ref || current.credentialGeneration !== target.credential_generation
            || current.userId !== effectiveYidaExecutionIdentity(approved)) fail('UNAVAILABLE')
          return { target, checked, current, reviewed, locator: envelope.locator }
        }
        // Y2 (host multi-target switch ON only): additional targets of the anchor owner.
        const writeAdditionalTarget = createInternalYidaAdditionalTargetTransactionWriter(options)
        const listTargets = createInternalYidaApprovedTargetTransactionLister(options)
        return Object.freeze({
          async initializeInTransaction(rawTrx, input) {
            try {
              const captured = capturedInput(input), trx = crud(rawTrx)
              // Check every rule in the compiled configuration, including options absent from the sample.
              // Only the initial form uses these mapped values to identify an existing product.
              const { businessKey, fieldMap, fieldCatalog } = captured.draft.config
              for (const { source, target } of fieldMap) {
                if (!productKey.includes(source) && !businessKey.includes(source)) continue
                const { control, selection } = fieldCatalog.find(field => field.id === target)
                if (control === 'multiSelect' || control === 'checkbox' || selection?.mode === 'fixed'
                  || (selection?.mode === 'map' && selection.entries.some(entry => entry.values.length !== 1 || entry.values[0] !== entry.from))) fail('IDENTITY_ALTERED')
              }
              const material = await writeMaterial(trx, { material: captured.material })
              const draft = await writeDraft(trx, captured.draft, 'registration')
              const target = await writeTarget(trx, { operationId: draft.operationId,
                credentialRef: material.credentialRef, credentialGeneration: material.credentialGeneration,
                attestation: captured.attestation })
              return Object.freeze({ draft, credentialRef: material.credentialRef,
                credentialGeneration: material.credentialGeneration, targetRef: target.targetRef })
            } catch (error) { closed(error) }
          },
          // Same captured input as slot 1 (its own material, draft and attestation), sealed as
          // the next free slot 2..16. Generation 1 only, like initialization.
          async registerTargetInTransaction(rawTrx, input) {
            try {
              const captured = capturedInput(input), trx = crud(rawTrx)
              const material = await writeMaterial(trx, { material: captured.material })
              const draft = await writeDraft(trx, captured.draft, 'registration')
              const target = await writeAdditionalTarget(trx, { operationId: draft.operationId,
                credentialRef: material.credentialRef, credentialGeneration: material.credentialGeneration,
                attestation: captured.attestation })
              return Object.freeze({ draft, credentialRef: material.credentialRef,
                credentialGeneration: material.credentialGeneration, targetRef: target.targetRef, slot: target.slot })
            } catch (error) { closed(error) }
          },
          async listTargetsInTransaction(rawTrx) {
            try { return await listTargets(crud(rawTrx)) } catch (error) { closed(error) }
          },
          async inspectDraftInTransaction(rawTrx, input) {
            try {
              const requested = record(input, ['operationId'])
              const operationId = id(requested.operationId)
              return draftView(await readDraft(crud(rawTrx), { operationId }), true)
            } catch (error) { closed(error) }
          },
          // #7250. Host only, under the initialization lock. Never accepts a caller-selected
          // locator or executor. The target reader authenticates the original draft and seal.
          async readInitializedConnectionInTransaction(rawTrx) {
            try {
              const { target, checked, current, reviewed, locator } = await currentTarget(crud(rawTrx))
              if (target.slot !== 1) fail('UNAVAILABLE')
              return Object.freeze({
                draft: draftView(checked, true), targetRef: target.target_ref, credentialRef: current.credentialRef,
                credentialGeneration: current.credentialGeneration, appType: id(locator.appType),
                ...(Object.hasOwn(reviewed, 'organizationId') ? { organizationId: id(reviewed.organizationId) } : {}),
                material: Object.freeze({ appKey: current.appKey, appSecret: current.appSecret,
                  systemToken: current.systemToken, userId: current.userId }),
              })
            } catch (error) { closed(error) }
          },
          // #7251. The saved connection is supplied only by the host's tenant-scoped
          // resolver. The host can distinguish blockers from an advisory difference.
          // Never identify a particular credential field (including the executor).
          async verifyTargetConnectionInTransaction(rawTrx, input) {
            try {
              const proposed = record(input, ['targetRef', 'config', 'material', 'organizationId'], 'organizationId')
              if (typeof proposed.targetRef !== 'string' || !UUID.test(proposed.targetRef)) fail()
              if (Object.hasOwn(proposed, 'organizationId')) id(proposed.organizationId)
              const material = captureMaterial(proposed.material)
              let definition
              try { definition = compileYidaTargetDefinition(proposed.config) } catch { return 'INPUT' }
              const { target, current, reviewed, checked } = await currentTarget(crud(rawTrx), proposed.targetRef)
              if (target.target_ref !== proposed.targetRef) fail('UNAVAILABLE')
              if (target.locator_digest !== definition.locatorDigest) return 'APP_MISMATCH'
              if (target.key_definition_digest !== definition.keyDefinitionDigest
                || yidaRawProjectConflict(checked.compiled.source, definition.rawFields)) return 'KEY_MISMATCH'
              if (Object.hasOwn(reviewed, 'organizationId') !== Object.hasOwn(proposed, 'organizationId')
                || reviewed.organizationId !== proposed.organizationId) return 'ORGANIZATION_MISMATCH'
              return Object.keys(material).every(key => current[key] === material[key]) ? true : 'CREDENTIAL_MISMATCH'
            } catch (error) {
              if (isYidaTargetMaterialUnavailable(error)) return 'TARGET_UNAVAILABLE'
              closed(error)
            }
          },
          // currentTarget authenticates every immutable link, including a replayed command
          // that is no longer the head. Never require the saved connection to still exist on replay.
          async readRotationTargetInTransaction(rawTrx, input) {
            try {
              const request = record(input, ['commandId', 'targetRef', 'connectionId', 'expectedGeneration', 'executor', 'confirm'])
              if (request.confirm !== true || ![request.commandId, request.targetRef, request.connectionId]
                .every(value => typeof value === 'string' && UUID.test(value))) fail()
              const trx = crud(rawTrx)
              const { target, reviewed, locator } = await currentTarget(trx, request.targetRef)
              const prior = await trx.selectOne('integration_yida_target_reanchors', { command_id: request.commandId })
              let command = 'new'
              if (prior) {
                command = 'conflict'
                if (prior.target_ref === request.targetRef && prior.actor_id === context.ownerId
                  && prior.old_generation === request.expectedGeneration) {
                  const sealed = JSON.parse(await security.decrypt(prior.evidence_encrypted))
                  if (sealed.connectionId === request.connectionId && sealed.executionIdentity === request.executor) command = 'replay'
                }
              }
              return Object.freeze({ slot: target.slot, targetRef: target.target_ref, operationId: target.operation_id,
                credentialRef: target.credential_ref, credentialGeneration: target.credential_generation, command,
                appType: id(locator.appType), formUuid: id(locator.formUuid),
                ...(Object.hasOwn(reviewed, 'organizationId') ? { organizationId: id(reviewed.organizationId) } : {}) })
            } catch (error) { closed(error) }
          },
          async rotateCredentialsInTransaction(rawTrx, input) {
            try {
              const change = record(input, ['commandId', 'targetRef', 'credentialRef', 'connectionId', 'expectedGeneration',
                'executionIdentity', 'organizationId', 'material'], 'organizationId')
              const material = captureMaterial(change.material), trx = crud(rawTrx)
              const { credentialRef, targetRef, expectedGeneration: credentialGeneration } = change
              const current = await readMaterial(trx, { credentialRef, credentialGeneration })
              if (Object.keys(material).every(key => current[key] === material[key])) return false
              const store = reconciliation.createYidaReconciliationStore({ db: trx, context })
              try { await store.abandonRunningInTransaction(trx, { targetRef, credentialGeneration }) }
              catch (error) { if (reconciliation.yidaReconciliationStoreErrorKind(error) !== 'NOT_FOUND') throw error }
              const write = createInternalYidaTargetReanchorWriter({ security })
              return await write(rawTrx, { tenantId: context.tenantId, workspaceId: null,
                fixedOwnerId: context.ownerId, actingUserId: context.ownerId }, { ...change, material })
            } catch (error) { closed(error) }
          },
        })
      } catch (error) { closed(error) }
    } })
  } catch (error) { closed(error) }
}
