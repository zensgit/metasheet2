import { createHash } from 'node:crypto'
import { types } from 'node:util'
import canonical from './gip-canonical-json.cjs'
import database from './db.cjs'
import credentialMaterials from './yida-credential-material-store.cjs'
import delivery from './yida-delivery-store.cjs'
import executionDigest from './yida-execution-digest.cjs'
import sendBudgetModule from './yida-send-budget.cjs'
import { createInternalYidaApprovedTargetTransactionReader, effectiveYidaExecutionIdentity } from './yida-approved-target-store.mjs'
import { yidaRawProjectConflict } from './yida-draft-compiler.mjs'
import { createInternalYidaDraftTransactionReader, createInternalYidaDraftTransactionWriter } from './yida-draft-plan-store.mjs'
import { compileYidaSendDraft, yidaDraftPlanErrorKind } from './yida-draft-plan.mjs'
import { buildYidaStaticPlan, parseYidaStaticRows, yidaGeneratedLayout, yidaTransformSourceColumns,
  yidaUsesSelectionMapping, yidaUsesSourceIdentity } from './yida-static-plan.mjs'
import { expandYidaProjectAllocationRows } from './stock-preparation-yida-allocation.mjs'

// Host-private composition, never a plugin API/route/authority callback. The
// host establishes its real actor permission, owns one transaction/isolation,
// persists the grant/attempt and commits it. None of these functions can send,
// exchange tokens, start a transaction, or claim that owner equality is ACL.
const CONTEXT = ['tenantId', 'workspaceId', 'ownerId']
const PREPARE = [...CONTEXT, 'operationId', 'rowKey', 'targetRef', 'targetRevision', 'planRevision',
  'payloadDigest', 'businessKeyDigest', 'credentialRef', 'credentialGeneration', 'intent']
// Source binding (design baseline v2.3 §7.2): a bound selection names its two digests and its per-row
// binding; the host hands all three to the admission together. Absent = the original unbound shape.
const BINDING = ['sourceRecordDigest', 'creationIdentityDigest', 'sourceBinding']
const ROW_BINDING = ['sheetId', 'recordId', 'keyFieldId', 'keyValue', 'projectNo', 'fieldBindings', 'fieldDependencies']
const DRAFT_INPUT = ['config', 'rowsText', 'allocation']
// The project-sheet registry (migration 087): one active row per (tenant, project number) names the sheet.
const PROJECT_REGISTRY = 'integration_stock_prep_project_target'
// P1 (external review 2026-11-08; migration zzzz20261108120000): one sealed generated layout per approved target.
const GENERATED_LAYOUT = 'integration_yida_generated_layout'
const GENERATED_LAYOUT_EVENTS = new Set(['approve', 'admit'])
const GENERATED_LAYOUT_PKEY = 'integration_yida_generated_layout_pkey'
const LAYOUT_CONFLICT = Object.freeze({ admissible: false, code: 'GENERATED_LAYOUT_CONFLICT' })
const layoutAdmissible = sealed => Object.freeze({ admissible: true, sealed })
// Slice YE (external review recommendation 2, 2026-11-08): the compiler's deterministic source-validation kinds
// (since the #7366 follow-up also a cell value without an option in its choice field, and an empty required field).
// validateDraftSource answers exactly these as a verdict; every other compile failure keeps its closed UNAVAILABLE.
const SOURCE_PROBLEMS = new Set(['SOURCE_UNBOUND', 'SOURCE_PROJECT_MISMATCH', 'SOURCE_KEY_MISMATCH', 'SOURCE_KEY_FIELD_MISMATCH',
  'SOURCE_OPTION_UNMAPPED', 'SOURCE_REQUIRED_EMPTY'])
const SOURCE_VALID = Object.freeze({ valid: true })
const DIGEST_RE = /^[0-9a-f]{64}$/
const ERROR_CODES = new Set(['INPUT', 'UNAVAILABLE', 'NOT_FOUND', 'CONFLICT'])
const ownErrors = new WeakMap()
const { stableCanonicalStringify, deepCloneFrozenCanonical } = canonical

export class YidaSendAuthorityError extends Error {
  constructor(code) {
    const fixed = ERROR_CODES.has(code) ? code : 'UNAVAILABLE'
    super(`YIDA_SEND_AUTHORITY_${fixed}`)
    this.name = 'YidaSendAuthorityError'
    this.code = this.message
    ownErrors.set(this, fixed)
  }
}
function fail(code) { throw new YidaSendAuthorityError(code) }
function closed(error) { fail(ownErrors.get(error) || 'UNAVAILABLE') }
function record(value, keys) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) fail('INPUT')
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail('INPUT')
  const descriptors = Object.getOwnPropertyDescriptors(value)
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
function rows(result) {
  if (Array.isArray(result)) return result
  if (!result || types.isProxy(result) || !Array.isArray(result.rows)) fail('UNAVAILABLE')
  return result.rows
}
function crud(trx) {
  if (!trx || types.isProxy(trx) || typeof trx.query !== 'function') fail('UNAVAILABLE')
  // This actual db.cjs instance has no database.transaction at all. Only CRUD
  // SQL is routed to the host's already-open raw queryable transaction.
  return database.createDb({ database: { query: async (sql, params) => rows(await trx.query(sql, params)) } })
}
const same = (left, right) => stableCanonicalStringify(left) === stableCanonicalStringify(right)
// The seal's digest: sha256 of the planner's canonical generated layout (null without a generated entry).
function generatedLayoutDigest(config) {
  const layout = yidaGeneratedLayout(config)
  return layout === null ? null : createHash('sha256').update(stableCanonicalStringify(layout), 'utf8').digest('hex')
}
function layoutRace(error) {
  if (!error || typeof error !== 'object' || types.isProxy(error)) return false
  // PG's own data fields identify the one INSERT race on the seal's primary key (two first uses without the
  // approved-target row lock the host transaction always holds); nothing else of the rejection is inspected.
  return Object.getOwnPropertyDescriptor(error, 'code')?.value === '23505'
    && Object.getOwnPropertyDescriptor(error, 'constraint')?.value === GENERATED_LAYOUT_PKEY
}
// Y2 multi-target: the host passes `targetRef` ONLY while its multi-target switch reads exact 'true'.
// Absent, every primitive keeps the original closed input and the permanent slot-1 read unchanged.
const hasTarget = input => Boolean(input) && typeof input === 'object' && !types.isProxy(input)
  && Object.hasOwn(input, 'targetRef')
const hasKey = (input, key) => Boolean(input) && typeof input === 'object' && !types.isProxy(input) && Object.hasOwn(input, key)
// A draft input is the closed triple, plus the host's optional sourceBinding (never a request-body field).
const draftKeys = input => (hasKey(input, 'sourceBinding') ? [...DRAFT_INPUT, 'sourceBinding'] : DRAFT_INPUT)
function digest(value) {
  if (typeof value !== 'string' || !DIGEST_RE.test(value)) fail('INPUT')
  return value
}
function targeted(input, keys) {
  if (hasTarget(input)) {
    const parsed = record(input, [...keys, 'targetRef'])
    const targetRef = opaque(parsed.targetRef)
    const rest = {}
    for (const key of keys) Object.defineProperty(rest, key, { value: parsed[key], enumerable: true })
    return { parsed: rest, targetRef }
  }
  return { parsed: record(input, keys), targetRef: undefined }
}

function checkManualRequiredFields(approved, compiled, payload) {
  if (approved.target.slot !== 1 || compiled.source.sourceBinding?.profileDigest) return
  const { fieldCatalog, fieldMap } = compiled.source.config
  for (const field of approved.checked.compiled.source.config.fieldCatalog) {
    if (!field.required) continue
    // Reused operations can predate the corrected mapping. The replayed row omits blank values.
    if (payload) {
      if (!Object.hasOwn(payload, field.id)) fail('CONFLICT')
    } else if (!fieldCatalog.some(item => item.id === field.id && item.required)
      || !fieldMap.some(entry => entry.target === field.id && entry.required)) fail('CONFLICT')
  }
}

function reconstructRows(compiled) {
  const config = compiled.source.config
  if (config.intent !== 'create') fail('CONFLICT')
  if (config.version === 3) return projectTransformRows(compiled)
  if (config.version !== 2) fail('UNAVAILABLE')
  // Allocation is already performed by the real full draft compiler. Recover
  // source field names from its executed payloads, never rowsText[ordinal] and
  // never a second implementation of equal_integer/equal_decimal_exact.
  // #7366: a selection or a multi-choice field can send another value than its column held (a mapped
  // option, a list), so such a payload cannot be read back as its row: planned again it finds no
  // option for the mapped value, and a list is not a row value at all. The rows of a config with one
  // are therefore taken from the persisted source, as for v3, and projected onto the columns the
  // field map reads; a v2 entry reads exactly its own source column. Every other v2 config keeps the
  // reversal below unchanged. Either way the rows must reproduce the compiled plan, row by row.
  const persisted = yidaUsesSelectionMapping(config)
  const sourceRows = persisted
    ? persistedSourceRows(compiled, config.fieldMap.map(field => field.source))
    : compiled.plan.rows.map(planned => Object.fromEntries(config.fieldMap
      .filter(field => Object.hasOwn(planned.payload, field.target))
      .map(field => [field.source, planned.payload[field.target]])))
  // One row per planned row, before any per-row spec is read.
  if (sourceRows.length !== compiled.plan.rows.length) fail('UNAVAILABLE')
  if (yidaUsesSourceIdentity(config)) {
    // The original registration example can be replayed by the target reader, but it
    // cannot be selected for preview, approval or admission, even on a test slot.
    for (const [index, row] of sourceRows.entries()) {
      const spec = compiled.rowSpecs[index], binding = spec.sourceBinding
      if (!binding || binding.fieldBindings.idempotencyKey !== binding.keyFieldId
        || !spec.sourceRecordDigest || !spec.creationIdentityDigest) fail('CONFLICT')
      row.idempotencyKey = digest(spec.creationIdentityDigest)
    }
  }
  const verified = buildYidaStaticPlan({ config, rows: sourceRows })
  if (verified.rows.length !== compiled.plan.rows.length || verified.evidence.invalid !== 0
    || verified.evidence.duplicateKeyCount !== 0 || verified.canApply !== false
    || verified.tokenIssued !== false || verified.lookupExecuted !== false || verified.externalWriteAttempted !== false) fail('UNAVAILABLE')
  for (let index = 0; index < verified.rows.length; index++) {
    const row = verified.rows[index], original = compiled.plan.rows[index]
    if (row.status !== 'planned_create' || row.issues.length !== 0
      || row.localBusinessKey !== original.localBusinessKey || !same(row.payload, original.payload)
      || !same(row.protocolPreview, original.protocolPreview)) fail('UNAVAILABLE')
  }
  // The reversal also proves, through the key it computes from the payload, that every business-key
  // field reaches the form unchanged. The create fence depends on it: the key of a record that is
  // already in the form is derived from the values in the form (yida-reconciliation-plan.mjs), while
  // this planner derives a row's key from its columns. Persisted rows do not prove it, so it is
  // checked here: a selection that changes a key field, or sends it as a list, stays refused.
  if (persisted) {
    const keyFields = config.fieldMap.filter(field => config.businessKey.includes(field.source))
    for (const [index, planned] of verified.rows.entries()) {
      if (keyFields.some(field => Object.hasOwn(planned.payload, field.target)
        && planned.payload[field.target] !== sourceRows[index][field.source])) fail('UNAVAILABLE')
      // The form transport refuses these characters in a list (yida-form-transport.cjs), but only after the
      // row's one create has been claimed. Refused here, nothing is approved and nothing is claimed.
      if (Object.values(planned.payload).some(value => Array.isArray(value)
        && value.some(option => /[\p{Cf}\p{Cs}]/u.test(option)))) fail('UNAVAILABLE')
    }
  }
  return { sourceRows, verified }
}

// R-71 ⑦.3: a v3 payload cannot be reversed into its row (copy / constant / concat entries have no
// single source column, and a concat-only column never reaches the payload). The selected rows are
// re-derived from the persisted source instead: the original rows, or the ONE shared allocation
// expansion (never a second equal_integer / equal_decimal_exact implementation). Each row is then
// projected onto the columns the mapping reads, so unmapped source columns never enter a grant, an
// execution snapshot or a budget input; an absent column stays absent and null stays null. The
// projected rows are planned again and must reproduce the compiled plan exactly, row by row.
function projectTransformRows(compiled) {
  const { config } = compiled.source
  const sourceRows = persistedSourceRows(compiled, yidaTransformSourceColumns(config))
  const verified = buildYidaStaticPlan({ config, rows: sourceRows })
  if (verified.rows.length !== compiled.plan.rows.length || verified.evidence.invalid !== 0
    || verified.evidence.duplicateKeyCount !== 0 || verified.canApply !== false
    || verified.tokenIssued !== false || verified.lookupExecuted !== false || verified.externalWriteAttempted !== false) fail('UNAVAILABLE')
  for (let index = 0; index < verified.rows.length; index++) {
    const row = verified.rows[index], original = compiled.plan.rows[index]
    if (row.status !== 'planned_create' || row.issues.length !== 0
      || row.localBusinessKey !== original.localBusinessKey || !same(row.payload, original.payload)
      || !same(row.protocolPreview, original.protocolPreview)) fail('UNAVAILABLE')
  }
  return { sourceRows, verified }
}

// The rows the compiler planned, taken from the persisted source and projected onto `columns` (the
// v3 rule above, shared with a v2 selection config since #7366). The caller plans them again.
function persistedSourceRows(compiled, columns) {
  const { config, rowsText, allocation } = compiled.source
  const expanded = allocation.mode === 'original'
    ? parseYidaStaticRows(rowsText, config)
    : expandYidaProjectAllocationRows({ config, rowsText, allocation })
  return expanded.map(row => Object.fromEntries(columns
    .filter(column => Object.hasOwn(row, column)).map(column => [column, row[column]])))
}

// R-71 ⑦.3 decision C1 worst-case placeholders for the draft-time budget. Every opaque id the
// draft does not know yet (operation, row, grant, target, credential) is at most 128 UTF-16 units;
// a control character costs the most bytes a unit can cost once serialized (6), and serialized
// bytes bound raw bytes. expiresAt and the generation take their largest accepted values.
const WORST_OPAQUE = '\u0001'.repeat(128)
const WORST_EXPIRES_AT = Number.MAX_SAFE_INTEGER
const WORST_GENERATION = 2147483647
const WORST_DIGEST = 'f'.repeat(64)

function createPrimitives(options) {
  const parsed = record(options, ['security', 'context'])
  const fixed = record(parsed.context, CONTEXT)
  opaque(fixed.tenantId); opaque(fixed.ownerId)
  if (fixed.workspaceId !== null) fail('INPUT')
  Object.freeze(fixed)
  const readTarget = createInternalYidaApprovedTargetTransactionReader({ security: parsed.security, context: fixed })
  const readDraft = createInternalYidaDraftTransactionReader({ security: parsed.security, context: fixed })
  const writeDraft = createInternalYidaDraftTransactionWriter({ security: parsed.security, context: fixed })
  const readExecutionMaterial = credentialMaterials.createInternalYidaCredentialExecutionReader({ security: parsed.security, context: fixed })
  const selections = new WeakMap()

  async function prepareDraftInTransaction(trx, input) {
    try {
      const db = crud(trx)
      const { parsed: source, targetRef } = hasTarget(input)
        ? targeted(input, draftKeys(input)) : { parsed: input, targetRef: undefined }
      // The permanent slot (or, multi-target ON, the named owned target), current
      // authenticated 090, and original 091 all pass before a candidate may reach
      // the existing local draft writer.
      const approved = await readTarget(db, targetRef)
      const compiled = compileYidaSendDraft(source)
      if (compiled.source.config.intent !== 'create') fail('CONFLICT')
      if (approved.target.locator_digest !== compiled.locatorDigest
        || approved.target.key_definition_digest !== compiled.keyDefinitionDigest
        || !same(approved.envelope.locator, compiled.locator)
        || !same(approved.envelope.keyDefinition, compiled.keyDefinition)) fail('CONFLICT')
      if (yidaRawProjectConflict(approved.checked.compiled.source, compiled.source.config.fieldCatalog)) fail('CONFLICT')
      checkManualRequiredFields(approved, compiled)
      return await writeDraft(db, compiled.source)
    } catch (error) { closed(error) }
  }

  async function resolveSelectionInTransaction(trx, input) {
    try {
      const { parsed: requested, targetRef } = targeted(input, ['operationId', 'rowKey'])
      opaque(requested.operationId); opaque(requested.rowKey)
      const db = crud(trx)
      // This reader owns actual slot -> 090 -> original 091 locks and full
      // target/material authentication; then lock/replay the selected 091.
      // An operation compiled for another target's locator fails CONFLICT below.
      const approved = await readTarget(db, targetRef)
      const selected = await readDraft(db, { operationId: requested.operationId })
      const compiled = selected.compiled
      if (approved.target.locator_digest !== compiled.locatorDigest
        || approved.target.key_definition_digest !== compiled.keyDefinitionDigest
        || !same(approved.envelope.locator, compiled.locator)
        || !same(approved.envelope.keyDefinition, compiled.keyDefinition)) fail('CONFLICT')
      if (yidaRawProjectConflict(approved.checked.compiled.source, compiled.source.config.fieldCatalog)) fail('CONFLICT')
      const member = selected.members.find(row => row.row_key === requested.rowKey)
      if (!member) fail('NOT_FOUND')
      const { sourceRows, verified } = reconstructRows(compiled)
      const planned = verified.rows[member.ordinal]
      if (!planned || createHash('sha256').update(planned.localBusinessKey).digest('hex') !== member.business_key_digest) fail('UNAVAILABLE')
      checkManualRequiredFields(approved, compiled, planned.payload)
      // The draft reader already compared the durable binding digests with the recompiled row spec; the
      // selection carries the recompiled values (null for an unbound row) and the per-row binding.
      const spec = compiled.rowSpecs[member.ordinal]
      const data = deepCloneFrozenCanonical({ ...planned.protocolPreview.data,
        formDataJson: stableCanonicalStringify(planned.payload) })
      const selection = deepCloneFrozenCanonical({ ...fixed, operationId: selected.operation.operation_id,
        rowKey: member.row_key, targetRef: approved.target.target_ref, targetRevision: 'evidence-1',
        planRevision: compiled.planDigest, credentialRef: approved.target.credential_ref,
        credentialGeneration: approved.target.credential_generation, businessKeyDigest: member.business_key_digest,
        rowPayloadDigest: member.payload_digest, planDigest: compiled.planDigest,
        sourceRecordDigest: spec.sourceRecordDigest ?? null, creationIdentityDigest: spec.creationIdentityDigest ?? null,
        sourceBinding: spec.sourceBinding ?? null,
        config: compiled.source.config, selectedRow: sourceRows[member.ordinal], source: compiled.source, plan: compiled.plan })
      selections.set(selection, data)
      return selection
    } catch (error) { closed(error) }
  }
  function executionPayloadDigest(selection, input) {
    try {
      const data = selections.get(selection)
      if (!data) fail('INPUT')
      const grant = record(input, ['grantRef', 'expiresAt', 'actorId'])
      opaque(grant.grantRef); opaque(grant.actorId)
      if (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt < 1) fail('INPUT')
      if (grant.actorId !== fixed.ownerId) fail('CONFLICT')
      return executionDigest.buildYidaExecutionPayloadDigest({ snapshot: { ...selection, ...grant }, intent: 'create', data })
    } catch (error) { closed(error) }
  }
  // Gate 4 (R-71 ⑦.2): would the runner snapshot bound and the form transport request-body bound
  // accept this selection once a grant names it? Same branded selection, same grant fields and
  // owner rule as executionPayloadDigest; the snapshot has the exact shape the host execution
  // handle resolves (resolveExecutionSnapshot), with the two credential fields left to the
  // shared worst-case placeholders. No material is read or decrypted. One boolean, values-free.
  function sendBudget(selection, input) {
    try {
      const data = selections.get(selection)
      if (!data) fail('INPUT')
      const grant = record(input, ['grantRef', 'expiresAt', 'actorId'])
      opaque(grant.grantRef); opaque(grant.actorId)
      if (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt < 1) fail('INPUT')
      if (grant.actorId !== fixed.ownerId) fail('CONFLICT')
      const snapshot = { tenantId: selection.tenantId, workspaceId: selection.workspaceId, ownerId: selection.ownerId,
        actorId: grant.actorId, operationId: selection.operationId, rowKey: selection.rowKey, grantRef: grant.grantRef,
        expiresAt: grant.expiresAt, targetRef: selection.targetRef, targetRevision: selection.targetRevision,
        planRevision: selection.planRevision, credentialRef: selection.credentialRef,
        credentialGeneration: selection.credentialGeneration, config: selection.config, row: selection.selectedRow,
        sourceRecordDigest: selection.sourceRecordDigest, creationIdentityDigest: selection.creationIdentityDigest }
      const verdict = sendBudgetModule.assessYidaSendBudget({ snapshot, data })
      return Object.freeze({ withinBudget: verdict.withinBudget === true })
    } catch (error) { closed(error) }
  }
  // R-71 ⑦.3 decision C1: a v3 mapping's constants and copies are not bounded by the 128 KiB row
  // text, so a v3 draft must pass the gate-4 send budget when it is created, not first at approval.
  // Pure: no transaction, no target, no material. Every row of the draft is assessed with the exact
  // snapshot shape sendBudget builds, the unknown fields taken at their worst case (which dominates
  // every real value), so a draft that passes here passes sendBudget at approval and admission.
  // Legacy v2 is unchanged. The source-only projection adds its fixed digest to the snapshot.
  function draftSendBudget(input) {
    try {
      const source = record(input, draftKeys(input))
      const compiled = compileYidaSendDraft(source)
      if (compiled.source.config.version !== 3 && !yidaUsesSourceIdentity(compiled.source.config)) {
        return Object.freeze({ withinBudget: true })
      }
      // create only: reconstructRows refuses any other intent (CONFLICT), as prepareDraft does.
      const { sourceRows, verified } = reconstructRows(compiled)
      const within = verified.rows.every((planned, index) => {
        // The two binding digests at their worst case (a 64-hex string dominates null).
        const snapshot = { tenantId: fixed.tenantId, workspaceId: fixed.workspaceId, ownerId: fixed.ownerId,
          actorId: fixed.ownerId, operationId: WORST_OPAQUE, rowKey: WORST_OPAQUE, grantRef: WORST_OPAQUE,
          expiresAt: WORST_EXPIRES_AT, targetRef: WORST_OPAQUE, targetRevision: 'evidence-1',
          planRevision: compiled.planDigest, credentialRef: WORST_OPAQUE,
          credentialGeneration: WORST_GENERATION, config: compiled.source.config, row: sourceRows[index],
          sourceRecordDigest: WORST_DIGEST, creationIdentityDigest: WORST_DIGEST }
        const data = { ...planned.protocolPreview.data, formDataJson: stableCanonicalStringify(planned.payload) }
        return sendBudgetModule.assessYidaSendBudget({ snapshot, data }).withinBudget === true
      })
      return Object.freeze({ withinBudget: within })
    } catch (error) { closed(error) }
  }
  // Slice YE (external review recommendation 2, 2026-11-08): the deterministic source-validation refusals of the persisted
  // compile, answered BEFORE draftSendBudget (which compiles too and would close them to UNAVAILABLE). Pure and synchronous,
  // like draftSendBudget: one frozen verdict, { valid: true } or { valid: false, code } with code one of the compiler's
  // SOURCE_* kinds (read through its own WeakMap reader, never a message or code property). Any other compile failure, and
  // any malformed input, stays the closed UNAVAILABLE / INPUT it was; the host maps the verdict to its own fixed codes.
  function validateDraftSource(input) {
    try {
      const source = record(input, draftKeys(input))
      try { compileYidaSendDraft(source) } catch (error) {
        const kind = yidaDraftPlanErrorKind(error)
        if (SOURCE_PROBLEMS.has(kind)) return Object.freeze({ valid: false, code: kind })
        throw error
      }
      return SOURCE_VALID
    } catch (error) { closed(error) }
  }
  // Slice YE (coordinator, Y6 P1 addendum): a draft whose generated layout signature differs from its target's SEALED
  // layout is refused already at draft creation, not first at approval. Read-only: the same signature rule as
  // sealGeneratedLayoutInTransaction (a selection without a generated entry has the null signature, which never matches a
  // seal), but no FOR UPDATE and no INSERT: an unsealed target stays unsealed until the first approval / admission seals it.
  // The host's draft transaction already holds the approved-target row FOR UPDATE (the same slot lock the sealer's
  // transaction holds), so a concurrent first seal is serialized there and this read sees it committed. The draft must
  // first be one this target can take (create intent, its locator and key definition), exactly as prepareDraftInTransaction
  // checks: otherwise the closed CONFLICT it always was. Answers { admissible: true, sealed: false } or
  // { admissible: false, code: 'GENERATED_LAYOUT_CONFLICT' }, the sealer's verdict shape (sealed is always false here).
  async function checkGeneratedLayoutInTransaction(trx, input) {
    try {
      const db = crud(trx)
      const { parsed: source, targetRef } = targeted(input, draftKeys(input))
      const approved = await readTarget(db, targetRef)
      const compiled = compileYidaSendDraft(source)
      if (compiled.source.config.intent !== 'create') fail('CONFLICT')
      if (approved.target.locator_digest !== compiled.locatorDigest
        || approved.target.key_definition_digest !== compiled.keyDefinitionDigest
        || !same(approved.envelope.locator, compiled.locator)
        || !same(approved.envelope.keyDefinition, compiled.keyDefinition)) fail('CONFLICT')
      if (yidaRawProjectConflict(approved.checked.compiled.source, compiled.source.config.fieldCatalog)) fail('CONFLICT')
      checkManualRequiredFields(approved, compiled)
      const target = approved.target.target_ref
      const existing = await db.selectOne(GENERATED_LAYOUT, { target_ref: target })
      if (!existing) return layoutAdmissible(false)
      if (existing.target_ref !== target || existing.tenant_id !== fixed.tenantId || existing.workspace_id !== null
        || existing.owner_id !== fixed.ownerId || typeof existing.layout_digest !== 'string' || !DIGEST_RE.test(existing.layout_digest)) fail('UNAVAILABLE')
      const layoutDigest = generatedLayoutDigest(compiled.source.config)
      return layoutDigest !== null && existing.layout_digest === layoutDigest ? layoutAdmissible(false) : LAYOUT_CONFLICT
    } catch (error) { closed(error) }
  }
  // Admission of a bound row (design baseline v2.3 §7.2): the project-sheet registry must still name the
  // bound sheet for the row's project, active, inside the SAME admission transaction; the two digests then
  // enter the ledger row, where the identity fence (D16) is the final guarantee. The three binding keys come
  // together or not at all; absent, the admission is the original unbound shape.
  async function prepareInTransaction(trx, input) {
    try {
      const bound = BINDING.some(key => hasKey(input, key))
      const requested = record(input, bound ? [...PREPARE, ...BINDING] : PREPARE)
      if (!CONTEXT.every(key => requested[key] === fixed[key]) || requested.intent !== 'create') fail('CONFLICT')
      const db = crud(trx)
      const prepareInput = {}
      for (const key of PREPARE) Object.defineProperty(prepareInput, key, { value: requested[key], enumerable: true })
      if (bound) {
        const unbound = requested.sourceRecordDigest === null && requested.creationIdentityDigest === null && requested.sourceBinding === null
        if (!unbound) {
          digest(requested.sourceRecordDigest); digest(requested.creationIdentityDigest)
          const binding = record(requested.sourceBinding, ROW_BINDING)
          opaque(binding.sheetId); opaque(binding.projectNo)
          const registered = await db.selectOne(PROJECT_REGISTRY, { tenant_id: fixed.tenantId, project_no: binding.projectNo })
          if (!registered || registered.status !== 'active' || registered.sheet_id !== binding.sheetId) fail('CONFLICT')
          Object.defineProperty(prepareInput, 'sourceRecordDigest', { value: requested.sourceRecordDigest, enumerable: true })
          Object.defineProperty(prepareInput, 'creationIdentityDigest', { value: requested.creationIdentityDigest, enumerable: true })
        }
      }
      const prepared = await delivery.prepareYidaDeliveryInTransaction(db, prepareInput)
      return Object.freeze({ record: Object.freeze(prepared.record), reused: prepared.reused })
    } catch (error) { closed(error) }
  }
  // P1 (external review 2026-11-08): seal-or-match the target's GENERATED LAYOUT inside the host's approval or admission
  // transaction, after its own checks and before its first write. Rule G1 holds per template, so two legal templates of
  // one target ([identity, field] with the field cell P_B and [field, identity] with the field cell P_A) give two
  // identities one code P_A + P_B, and neither ledger fence compares a code. The first selection with a generated entry
  // therefore seals the target's canonical layout signature (yidaGeneratedLayout: targets, part kinds and order,
  // literals, field / hash member targets, hash form, preset id and options) in integration_yida_generated_layout;
  // every later selection of that target with another signature is refused. Under one sealed layout the identity part
  // sits at one fixed offset for every code of the target, so equal codes carry equal identity parts, which the two
  // fences refuse. Race-safe: the host transaction already holds the approved-target row FOR UPDATE (the slot lock), so
  // two concurrent first uses serialize there and the second sees the committed seal; the seal row's primary key is the
  // belt behind it. A selection WITHOUT a generated entry (a v2 layout, or a v3 config with none: its signature is null)
  // reads the seal row too (verifier r1 of the P1 fix, 2026-11-08): on a SEALED target it is refused — null is another
  // signature, and a cell mapped directly onto the sealed code target could otherwise carry another identity's generated
  // code (same code, two identities, one target; the guarantee would hold for generated codes only) — while on an
  // unsealed target it is admissible and writes nothing: a target is sealed by generated entries only, so sends before
  // the first generated approval stay invisible to the seal (the guarantee holds from that approval onward). Every
  // selection here is intent 'create' (reconstructRows refuses any other intent). Answers a frozen verdict the host maps
  // to its own code: { admissible: true, sealed } or { admissible: false, code: 'GENERATED_LAYOUT_CONFLICT' }. The host's
  // transaction rolls back a refused verdict, so a seal written here never outlives a refused approval or admission.
  async function sealGeneratedLayoutInTransaction(trx, selection, input) {
    try {
      if (!selections.has(selection)) fail('INPUT')
      const { event } = record(input, ['event'])
      if (!GENERATED_LAYOUT_EVENTS.has(event)) fail('INPUT')
      const layoutDigest = generatedLayoutDigest(selection.config)
      const db = crud(trx)
      const existing = await db.selectOneForUpdate(GENERATED_LAYOUT, { target_ref: selection.targetRef })
      if (existing) {
        if (existing.target_ref !== selection.targetRef || existing.tenant_id !== fixed.tenantId || existing.workspace_id !== null
          || existing.owner_id !== fixed.ownerId || typeof existing.layout_digest !== 'string' || !DIGEST_RE.test(existing.layout_digest)) fail('UNAVAILABLE')
        // The null signature never matches a seal: a selection without a generated entry is refused on a sealed target.
        return layoutDigest !== null && existing.layout_digest === layoutDigest ? layoutAdmissible(false) : LAYOUT_CONFLICT
      }
      // Unsealed target, no generated entry: admissible, nothing written (the seal is for generated layouts only).
      if (layoutDigest === null) return layoutAdmissible(false)
      const row = { target_ref: selection.targetRef, tenant_id: fixed.tenantId, workspace_id: null, owner_id: fixed.ownerId,
        layout_digest: layoutDigest, operation_id: selection.operationId, event, actor_id: fixed.ownerId }
      let inserted
      try { inserted = rows(await db.insertOne(GENERATED_LAYOUT, row))[0] ?? null }
      catch (error) {
        if (layoutRace(error)) return LAYOUT_CONFLICT
        throw error
      }
      if (!inserted || Object.entries(row).some(([key, value]) => inserted[key] !== value)) fail('UNAVAILABLE')
      return layoutAdmissible(true)
    } catch (error) { closed(error) }
  }
  async function loadExecutionMaterialInTransaction(trx, input) {
    try {
      const { parsed: requested, targetRef } = targeted(input, ['credentialRef', 'credentialGeneration'])
      opaque(requested.credentialRef)
      if (!Number.isInteger(requested.credentialGeneration) || requested.credentialGeneration < 1
        || requested.credentialGeneration > 2147483647) fail('INPUT')
      const db = crud(trx)
      // Preserve slot -> 090 -> original 091 lock order. These are reentrant
      // reads inside the host's existing authority transaction, never new ones.
      const approved = await readTarget(db, targetRef)
      if (approved.target.credential_ref !== requested.credentialRef
        || approved.target.credential_generation !== requested.credentialGeneration) fail('CONFLICT')
      const material = await readExecutionMaterial(db, requested)
      if (!CONTEXT.every(key => material[key] === fixed[key])
        || material.credentialRef !== requested.credentialRef
        || material.credentialGeneration !== requested.credentialGeneration
        || material.userId !== effectiveYidaExecutionIdentity(approved)) fail('CONFLICT')
      return material
    } catch (error) { closed(error) }
  }
  async function previewInTransaction(trx, input) {
    try {
      const { targetRef } = targeted(input, ['operationId', 'rowKey'])
      const selection = await resolveSelectionInTransaction(trx, input)
      const approved = await readTarget(crud(trx), targetRef)
      const { projectionVersion: _projectionVersion, ...source } = selection.source
      const compiled = compileYidaSendDraft(source)
      if (approved.target.target_ref !== selection.targetRef
        || approved.target.credential_ref !== selection.credentialRef
        || approved.target.credential_generation !== selection.credentialGeneration
        || approved.target.locator_digest !== compiled.locatorDigest
        || approved.target.key_definition_digest !== compiled.keyDefinitionDigest
        || !same(approved.envelope.locator, compiled.locator)
        || !same(approved.envelope.keyDefinition, compiled.keyDefinition)) fail('CONFLICT')
      // Full material validation also compares userId with the authenticated
      // attestation through the existing loader. Discard its private result.
      // Legacy statement kept verbatim (its mutation probe); Y2 names the same locked target.
      if (targetRef === undefined) {
      await loadExecutionMaterialInTransaction(trx, { credentialRef: selection.credentialRef,
        credentialGeneration: selection.credentialGeneration })
      } else {
        await loadExecutionMaterialInTransaction(trx, { credentialRef: selection.credentialRef,
          credentialGeneration: selection.credentialGeneration, targetRef })
      }
      const payload = JSON.parse(selections.get(selection).formDataJson)
      return deepCloneFrozenCanonical({ operationId: selection.operationId, rowKey: selection.rowKey,
        planDigest: selection.planDigest, rowPayloadDigest: selection.rowPayloadDigest,
        target: { targetRef: approved.target.target_ref, identityKind: 'owner-attested-single-target', evidenceVersion: 1,
          reviewRef: approved.envelope.attestation.reviewRef,
          ...(Object.hasOwn(approved.envelope.attestation, 'organizationId') ? { organizationId: approved.envelope.attestation.organizationId } : {}),
          appType: approved.envelope.locator.appType, formUuid: approved.envelope.locator.formUuid },
        payload, policy: { intent: 'create', maxAttempts: 1, maxTtlMs: 900000,
          requiresExplicitConfirmation: true, unknownMustNotRetry: true }, canSend: false, externalWriteAttempted: false })
    } catch (error) { closed(error) }
  }
  return Object.freeze({ prepareDraftInTransaction, previewInTransaction, resolveSelectionInTransaction,
    executionPayloadDigest, sendBudget, draftSendBudget, validateDraftSource, checkGeneratedLayoutInTransaction,
    sealGeneratedLayoutInTransaction, prepareInTransaction,
    loadExecutionMaterialInTransaction })
}

export function createYidaSendAuthorityPrimitives(options) {
  try { return createPrimitives(options) } catch (error) { closed(error) }
}
