import { types } from 'node:util'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { getRequestContextStorage } from '../context/request-context'
import { Logger, runWithLogContext, runWithRootTraceContext } from '../core/logger'
import { DEFAULT_ENCRYPTION_KEY, DEFAULT_ENCRYPTION_SALT, getEncryptionMaterialIssues } from '../security/encrypted-secrets'
import { AutomationActorAuthorityError } from './automation-live-authority'
import { pendingYidaRegistration } from './yida-target-edit-draft-runtime'
import { appendYidaConfigAction } from './yida-config-actions'
import { lockYidaOperator, resolveYidaIdentity, yidaFixedActor, type YidaMembership } from './yida-owner-identity'
import { readYidaCredentialGeneration, type YidaBindingVerifier, type YidaCredentialGeneration } from './yida-effective-binding'
import { rotateYidaCredentials, type YidaRotationFormCheck, type YidaRotationInput,
  type YidaRotationProducer, type YidaRotationResult } from './yida-credential-rotation-runtime'
import {
  YidaInitializationError, YidaInitializationMappingError, closeYidaInitializationError, lockYidaInitializationSlot, yidaInitializationRecord as record,
  type YidaInitializationDatabase, yidaInitializationErrorCode,
} from './yida-initialization-bootstrap'

import type { YidaInitializedConnectionWriter, YidaSavedConnectionMaterial, YidaSavedConnectionResolver,
  YidaSavedConnectionSummary } from './yida-saved-connection-runtime'

export { YidaInitializationError, yidaInitializationErrorCode, yidaInitializationFieldIndex } from './yida-initialization-bootstrap'
export const YIDA_FIELD_INDEX_HEADER = 'X-Yida-Field-Index'
const YIDA_PRODUCT_KEY = Object.freeze(['projectNo', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode'])
export type YidaInitializationActor = Readonly<{ actorId: string; tenantId: string; workspaceId: null }>
export type YidaInitializationInput = Readonly<{ commandId: string; material: unknown; draft: unknown; attestation: unknown }>
/** Issue #7066: the same request naming a saved connection instead of carrying material. The attestation keeps
 * the owner's review reference only; organizationId and executionIdentity come from the connection. */
export type YidaInitializationConnectionInput = Readonly<{ commandId: string; connectionId: string; draft: unknown; attestation: unknown }>
export type YidaCreateConnectionFromInitializedInput = Readonly<{ commandId: string; name: string; confirm: true }>
export type YidaVerifyTargetConnectionInput = Readonly<{ targetRef: string; connectionId: string; config: unknown }>
type TargetDifference = 'KEY_MISMATCH' | 'ORGANIZATION_MISMATCH' | 'CREDENTIAL_MISMATCH'
export type VerifiedConnection = Readonly<{
  connectionVersion: number; credentialGeneration: number; difference?: TargetDifference
}>
type Row = Record<string, unknown>
export type YidaInitializationDraft = Readonly<{
  targetRef: string; operationId: string; status: 'unverified'; identityKind: 'local-unverified';
  canSend: false; canApply: false; tokenIssued: false; externalWriteAttempted: false;
  rowCount: number; rows: readonly Readonly<{ rowKey: string; index: number }>[]; reused: boolean
}>
export type YidaInitializationView = Readonly<{
  commandId: string; status: 'ready' | 'initialized'; draft: YidaInitializationDraft | null;
  credentialGeneration?: number; credentialChangedAt?: string; credentialUnavailable?: true
  canSend: false; tokenIssued: false; externalWriteAttempted: false
}>
export type YidaInitializationProducer = Readonly<Partial<YidaRotationProducer> & {
  initializeInTransaction(trx: Queryable, input: YidaInitializationInput): Promise<{
    draft: unknown; credentialRef: string; credentialGeneration: number; targetRef: string
  }>
  inspectDraftInTransaction(trx: Queryable, input: { operationId: string }): Promise<unknown>
  readInitializedConnectionInTransaction?(trx: Queryable): Promise<unknown>
  verifyTargetConnectionInTransaction?(trx: Queryable, input: Readonly<{
    targetRef: string; config: unknown; material: YidaSavedConnectionMaterial; organizationId?: string
  }>): Promise<boolean | TargetDifference | 'INPUT' | 'APP_MISMATCH' | 'TARGET_UNAVAILABLE'>
  // Y2 (multi-target switch ON only): additional targets of the anchor owner.
  registerTargetInTransaction?(trx: Queryable, input: YidaInitializationInput): Promise<unknown>
  listTargetsInTransaction?(trx: Queryable): Promise<unknown>
}>
type TargetLocator = Readonly<{ slot: number; targetRef: string; appType: string; formUuid: string }>
export type YidaTargetSummary = TargetLocator & Partial<YidaCredentialGeneration> & Readonly<{ credentialUnavailable?: true }>
export type YidaTargetsView = Readonly<{
  targets: readonly YidaTargetSummary[]
  registered: Readonly<{ commandId: string; slot: number; targetRef: string; draft: YidaInitializationDraft }> | null
  canSend: false; tokenIssued: false; externalWriteAttempted: false
}>
export type YidaInitializationRuntimeBinding = Readonly<{
  verifyBinding?: YidaBindingVerifier
  createInitializationProducer(context: YidaInitializationActor): YidaInitializationProducer
}>
export type YidaInitializationRuntimeDependencies = {
  database: YidaInitializationDatabase
  security: { encrypt(value: string): Promise<string>; decrypt(value: string): Promise<string> }
  // Y2: INTEGRATION_YIDA_MULTI_TARGET_ENABLED (exact 'true'); absent = OFF. Gates only the two
  // multi-target entries below; status/initialize never read it.
  readMultiTargetEnablement?: () => unknown
  readSetupDraftsEnablement?: () => unknown
  readFormFieldsEnablement?: () => unknown
  hasVerifiedFormRead?: (operator: YidaInitializationActor, input: YidaInitializationInput, onMissingRequired: (index: number) => void) => boolean
  // Issues #7066 and #7250: exact 'true' gates both use and creation from an initialized target.
  readSavedConnectionsEnablement?: () => unknown
  readRotationEnablement?: () => unknown
  hasVerifiedRotationForm?: YidaRotationFormCheck
  resolveSavedConnection?: YidaSavedConnectionResolver
  saveFromInitialized?: YidaInitializedConnectionWriter
}
type Mode = 'status' | 'targetStatus' | 'initialize' | 'targets' | 'register' | 'saveConnection' | 'verifyTarget' | 'rotate'
type Result = YidaInitializationView | YidaTargetsView | YidaSavedConnectionSummary | VerifiedConnection | YidaRotationResult
const MAX_TARGET_SLOT = 16
const abortGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!
const addListener = EventTarget.prototype.addEventListener, removeListener = EventTarget.prototype.removeEventListener
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
function fail(code: ConstructorParameters<typeof YidaInitializationError>[0]): never { throw new YidaInitializationError(code) }
function id(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value
    || /[\u0000-\u001f\u007f]/u.test(value)) fail('INPUT')
  return value
}
function command(value: unknown): string { if (typeof value !== 'string' || !UUID.test(value)) fail('INPUT'); return value }
function captureActor(value: unknown): YidaInitializationActor {
  const row = record(value, ['actorId', 'tenantId', 'workspaceId'])
  if (row.workspaceId !== null) fail('INPUT')
  return Object.freeze({ actorId: id(row.actorId), tenantId: id(row.tenantId), workspaceId: null })
}
function snapshot(value: unknown): unknown {
  const ancestors = new Set<object>(); let nodes = 0
  function copy(item: unknown, depth: number): unknown {
    if (++nodes > 100000 || depth > 32) fail('INPUT')
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item
    if (typeof item === 'number') { if (!Number.isFinite(item) || Object.is(item, -0)) fail('INPUT'); return item }
    if (!item || typeof item !== 'object' || types.isProxy(item) || ancestors.has(item)) fail('INPUT')
    const array = Array.isArray(item), proto = Object.getPrototypeOf(item)
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) fail('INPUT')
    const properties = Object.getOwnPropertyDescriptors(item), keys = Reflect.ownKeys(properties)
    if (keys.some(key => typeof key !== 'string')) fail('INPUT')
    ancestors.add(item)
    let copied: unknown
    if (array) {
      if (keys.length !== item.length + 1 || item.length > 100000) fail('INPUT')
      copied = Object.freeze(Array.from({ length: item.length }, (_, index) => {
        const property = properties[String(index)]
        if (!property?.enumerable || !Object.hasOwn(property, 'value')) fail('INPUT')
        return copy(property.value, depth + 1)
      }))
    } else {
      const result: Row = {}
      for (const key of keys as string[]) {
        const property = properties[key]
        if (!property.enumerable || !Object.hasOwn(property, 'value')) fail('INPUT')
        Object.defineProperty(result, key, { value: copy(property.value, depth + 1), enumerable: true })
      }
      copied = Object.freeze(result)
    }
    ancestors.delete(item); return copied
  }
  const copied = copy(value, 0)
  if (Buffer.byteLength(JSON.stringify(copied), 'utf8') > 192 * 1024) fail('INPUT')
  return copied
}
function captureConnectionInput(value: unknown): YidaInitializationConnectionInput {
  const row = record(value, ['commandId', 'connectionId', 'draft', 'attestation'])
  const draft = record(row.draft, ['config', 'rowsText', 'allocation'])
  if (typeof draft.rowsText !== 'string' || Buffer.byteLength(draft.rowsText, 'utf8') > 128 * 1024) fail('INPUT')
  const attestation = record(row.attestation, ['kind', 'reviewRef'])
  if (attestation.kind !== 'owner-reviewed-target') fail('INPUT')
  id(attestation.reviewRef)
  return snapshot({ commandId: command(row.commandId), connectionId: command(row.connectionId), draft, attestation }) as YidaInitializationConnectionInput
}
function captureVerification(value: unknown): YidaVerifyTargetConnectionInput {
  const row = record(value, ['targetRef', 'connectionId', 'config'])
  return Object.freeze({ targetRef: command(row.targetRef), connectionId: command(row.connectionId), config: snapshot(row.config) })
}
function captureRotation(value: unknown): YidaRotationInput {
  const row = record(value, ['commandId', 'targetRef', 'connectionId', 'expectedGeneration', 'executor', 'confirm'])
  const executor = id(row.executor), expectedGeneration = row.expectedGeneration
  if (row.confirm !== true || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(executor) || typeof expectedGeneration !== 'number'
    || !Number.isInteger(expectedGeneration) || expectedGeneration < 1 || expectedGeneration >= 2147483647) fail('INPUT')
  return Object.freeze({ commandId: command(row.commandId), targetRef: command(row.targetRef),
    connectionId: command(row.connectionId), expectedGeneration, executor, confirm: true })
}
function captureImport(value: unknown): YidaCreateConnectionFromInitializedInput {
  const row = record(value, ['commandId', 'name', 'confirm'])
  if (row.confirm !== true || typeof row.name !== 'string' || !row.name || row.name.trim() !== row.name
    || Array.from(row.name).length > 64 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(row.name)) fail('INPUT')
  return Object.freeze({ commandId: command(row.commandId), name: row.name, confirm: true })
}

// The plugin's private reader has authenticated the target and draft, and checked the execution identity
// against the current generation. Bind its answer back to the host's own initialization row.
function importedSource(value: unknown, result: Row, name: string) {
  try {
    const required = ['draft', 'targetRef', 'credentialRef', 'credentialGeneration', 'appType', 'material']
    const source = record(value, [...required, 'organizationId'], required)
    if (source.targetRef !== result.target_ref || source.credentialRef !== result.credential_ref) fail('UNAVAILABLE')
    const material = record(source.material, ['appKey', 'appSecret', 'systemToken', 'userId'])
    if (Object.values(material).some(field => typeof field !== 'string')) fail('UNAVAILABLE')
    return {
      draft: draftView(source.draft), credentialGeneration: source.credentialGeneration,
      connection: Object.freeze({ name, targetRef: command(source.targetRef), appType: id(source.appType),
        ...(Object.hasOwn(source, 'organizationId') ? { organizationId: id(source.organizationId) } : {}),
        material: Object.freeze(material) as YidaSavedConnectionMaterial }),
    }
  } catch { fail('UNAVAILABLE') }
}
function namesConnection(value: unknown): boolean {
  return !!value && typeof value === 'object' && !types.isProxy(value) && Object.getOwnPropertyDescriptor(value, 'connectionId') !== undefined
}
function draftAppType(draft: unknown): unknown {
  try { return ((draft as { config?: { target?: { appType?: unknown } } }).config?.target?.appType) } catch { return undefined }
}
// Slot 1 identifies an existing record by its original scalar values. Check the entire mapping
// on new writes only, never when loading a stored definition. The compiler validates the full shape.
function alteredYidaIdentityIndex(input: unknown): number {
  const config = input as {
    businessKey?: string[]
    fieldMap?: { source: string; target: string }[]
    fieldCatalog?: { id: string; control: string; selection?: { mode: string; entries?: { from: string; values: string[] }[] } }[]
  }
  if (!Array.isArray(config?.fieldMap) || !Array.isArray(config.fieldCatalog)) return -1
  const identities = new Set<string>(YIDA_PRODUCT_KEY)
  if (Array.isArray(config.businessKey)) {
    for (const key of config.businessKey) identities.add(key)
  }
  const catalog = new Map(config.fieldCatalog.map(field => [field?.id, field] as const))
  return config.fieldMap.findIndex(mapping => {
    if (!mapping || !identities.has(mapping.source)) return false
    const field = catalog.get(mapping.target)
    const selection = field?.selection
    return field?.control === 'multiSelect' || field?.control === 'checkbox' || selection?.mode === 'fixed'
      || (selection?.mode === 'map' && (!Array.isArray(selection.entries)
        || selection.entries.some(entry => entry?.values?.length !== 1 || entry.values[0] !== entry.from)))
  })
}
function captureInput(value: unknown): YidaInitializationInput {
  const row = record(value, ['commandId', 'material', 'draft', 'attestation'])
  const material = record(row.material, ['appKey', 'appSecret', 'systemToken', 'userId'])
  // Initial credentials are never trimmed, and refused before any transaction,
  // producer, crypto or write when a value has surrounding whitespace or holds, anywhere, a control (Cc),
  // invisible format (Cf: zero-width, bidi, BOM) or lone surrogate (Cs) character.
  for (const key of Object.keys(material)) {
    const field = material[key]
    if (typeof field !== 'string' || !field || field.length > (key === 'userId' ? 128 : 4096) || field.trim() !== field
      || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(field)) fail('INPUT')
  }
  const draft = record(row.draft, ['config', 'rowsText', 'allocation'])
  if (typeof draft.rowsText !== 'string' || Buffer.byteLength(draft.rowsText, 'utf8') > 128 * 1024) fail('INPUT')
  const requiredAttestationKeys = ['kind', 'reviewRef', 'executionIdentity']
  const attestation = record(row.attestation, [...requiredAttestationKeys, 'organizationId'], requiredAttestationKeys)
  if (attestation.kind !== 'owner-reviewed-target' || attestation.executionIdentity !== material.userId) fail('INPUT')
  for (const key of ['reviewRef', 'executionIdentity']) id(attestation[key])
  if (Object.hasOwn(attestation, 'organizationId')) id(attestation.organizationId)
  return snapshot({ commandId: command(row.commandId), material, draft, attestation }) as YidaInitializationInput
}
function signal(parsed: Row): AbortSignal | undefined {
  if (parsed.signal === undefined) return undefined
  if (!parsed.signal || typeof parsed.signal !== 'object' || types.isProxy(parsed.signal)
    || Object.getPrototypeOf(parsed.signal) !== AbortSignal.prototype) fail('INPUT')
  try { abortGetter.call(parsed.signal) } catch { fail('INPUT') }
  return parsed.signal as AbortSignal
}
function draftView(value: unknown): YidaInitializationDraft {
  try {
    const row = record(value, ['targetRef', 'operationId', 'status', 'identityKind', 'canSend', 'canApply',
      'tokenIssued', 'externalWriteAttempted', 'rowCount', 'rows', 'reused'])
    if (row.status !== 'unverified' || row.identityKind !== 'local-unverified' || row.canSend !== false
      || row.canApply !== false || row.tokenIssued !== false || row.externalWriteAttempted !== false
      || typeof row.reused !== 'boolean' || !Array.isArray(row.rows) || row.rows.length < 1 || row.rows.length > 100
      || row.rowCount !== row.rows.length) fail('UNAVAILABLE')
    const members = row.rows.map((value, index) => {
      const member = record(value, ['rowKey', 'index'])
      if (member.index !== index) fail('UNAVAILABLE')
      return Object.freeze({ rowKey: command(member.rowKey), index })
    })
    if (new Set(members.map(member => member.rowKey)).size !== members.length) fail('UNAVAILABLE')
    return Object.freeze({ ...row, targetRef: command(row.targetRef), operationId: command(row.operationId), rows: Object.freeze(members) }) as YidaInitializationDraft
  } catch { fail('UNAVAILABLE') }
}
function credentialView(current: YidaCredentialGeneration | null) {
  if (!current) return { credentialUnavailable: true as const }
  return current.credentialGeneration > 1 ? current : {}
}
function view(commandId: string, initialized?: { draft: YidaInitializationDraft; current: YidaCredentialGeneration | null }): YidaInitializationView {
  return Object.freeze({ commandId, status: initialized ? 'initialized' : 'ready', draft: initialized?.draft ?? null,
    ...(initialized ? credentialView(initialized.current) : {}),
    canSend: false, tokenIssued: false, externalWriteAttempted: false })
}
function targetList(value: unknown): readonly TargetLocator[] {
  try {
    if (!Array.isArray(value) || types.isProxy(value) || value.length < 1 || value.length > MAX_TARGET_SLOT) fail('UNAVAILABLE')
    let previous = 0
    return Object.freeze(value.map(item => {
      const row = record(item, ['slot', 'targetRef', 'appType', 'formUuid'])
      if (!Number.isInteger(row.slot) || Number(row.slot) <= previous || Number(row.slot) > MAX_TARGET_SLOT
        || (previous === 0 && row.slot !== 1)) fail('UNAVAILABLE')
      previous = Number(row.slot)
      return Object.freeze({ slot: previous, targetRef: command(row.targetRef), appType: id(row.appType), formUuid: id(row.formUuid) })
    }))
  } catch { fail('UNAVAILABLE') }
}
type Run = { controller: AbortController; pending: Promise<unknown>; dependencies: Set<Promise<unknown>> }
type Registration = { closed: boolean; createProducer: YidaInitializationRuntimeBinding['createInitializationProducer'];
  verifyBinding?: YidaBindingVerifier; runs: Set<Run>; draining?: Promise<void> }

// The sample values the docs print for ENCRYPTION_KEY / ENCRYPTION_SALT (the docker/*.template and *.env.example
// files ship both lines empty): docs/deployment/multitable-windows-onprem-easy-start-20260319.md,
// docs/CONFIG_SECRET_MANAGEMENT_REPORT.md and the 32-hex pair in
// docs/development/ops-encryption-material-preflight-{design,verification}-20260914.md. Listed in lower case and
// compared ignoring case. Any other value wrapped in <...> is an unfilled placeholder too.
const SAMPLE_ENCRYPTION_VALUES: readonly string[] = Object.freeze(['<openssl rand -hex 32>',
  '<openssl rand -hex 32, generated separately>', 'your-32-byte-key-here', 'your-salt-here',
  'abcdef0123456789abcdef0123456789', '0123456789abcdef0123456789abcdef'])
const sealValue = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const placeholder = (value: string) => /^<[\s\S]*>$/u.test(value) || SAMPLE_ENCRYPTION_VALUES.includes(value.toLowerCase())
/**
 * L4 only; pure and values-free. getEncryptionMaterialIssues (shared with every other feature, unchanged) compares
 * each variable only with its own default. The original evidence remains sealed, so L4 also refuses material
 * that passes those checks but is public or obviously invalid: a documented placeholder, the two built-in defaults
 * swapped, or KEY equal to SALT. Empty = no extra issue; unset/blank/default values are left to the shared checks.
 */
export function getYidaSealMaterialIssues(env: Readonly<Record<string, string | undefined>>): string[] {
  const key = sealValue(env.ENCRYPTION_KEY), salt = sealValue(env.ENCRYPTION_SALT), issues: string[] = []
  if (key && placeholder(key)) issues.push('ENCRYPTION_KEY is a placeholder or documented sample value')
  if (salt && placeholder(salt)) issues.push('ENCRYPTION_SALT is a placeholder or documented sample value')
  if (key === DEFAULT_ENCRYPTION_SALT) issues.push('ENCRYPTION_KEY is the built-in default salt')
  if (salt === DEFAULT_ENCRYPTION_KEY) issues.push('ENCRYPTION_SALT is the built-in default key')
  if (key && key === salt) issues.push('ENCRYPTION_KEY equals ENCRYPTION_SALT')
  return issues
}
/** Short material is sealed (an existing short key may already protect other stores) but warned about once sealed. */
export function isYidaSealMaterialShort(env: Readonly<Record<string, string | undefined>>): boolean {
  return Array.from(sealValue(env.ENCRYPTION_KEY)).length < 32
    || Array.from(sealValue(env.ENCRYPTION_SALT)).length < 32
}
// The seal has no re-key path (ConfigService.rotateKey re-encrypts system_configs only): after a
// change of ENCRYPTION_KEY / ENCRYPTION_SALT the sealed slot no longer opens. So the advice is to keep the material.
export const YIDA_SHORT_SEAL_MATERIAL_WARNING = 'YiDa initialization sealed credentials under an encryption key or salt shorter than 32 characters. '
  + 'This seal cannot be re-keyed. Securely back up the effective ENCRYPTION_KEY and ENCRYPTION_SALT from the configuration '
  + 'sources used by the running service. Keep those exact values for the life of the deployment.'
let sealLogger: Logger | undefined
function warnShortSealMaterial(): void {
  // Advisory, after COMMIT: it never turns a committed seal into a failure. In the owner HTTP request context the
  // private observation surface (core/logger.ts) rewrites every message to YIDA_OWNER_HTTP_WARN, which would drop
  // the advice. Write only the fixed server text outside the request, log and OpenTelemetry contexts.
  try {
    const writeWarning = () => (sealLogger ??= new Logger('YidaInitialization')).warn(YIDA_SHORT_SEAL_MATERIAL_WARNING)
    getRequestContextStorage().exit(() => runWithLogContext({}, () => runWithRootTraceContext(writeWarning)))
  } catch { /* advisory only */ }
}

/** Local configuration authority. No enablement read, send authority, grant, token or fetch. */
export function createYidaInitializationRuntime(dependencies: YidaInitializationRuntimeDependencies) {
  if (!dependencies?.database || typeof dependencies.database.transaction !== 'function'
    || !dependencies.security || typeof dependencies.security.encrypt !== 'function' || typeof dependencies.security.decrypt !== 'function') fail('UNAVAILABLE')
  const transaction = dependencies.database.transaction.bind(dependencies.database) as YidaInitializationDatabase['transaction']
  const readMultiTarget = dependencies.readMultiTargetEnablement ?? (() => 'false')
  if (typeof readMultiTarget !== 'function') fail('UNAVAILABLE')
  const multiTargetOn = () => { try { return readMultiTarget() === 'true' } catch { return false } }
  // Issue #7066: the connectionId form of initialize/register needs its own exact 'true' switch and a resolver.
  const readSaved = dependencies.readSavedConnectionsEnablement ?? (() => 'false')
  const resolveSaved = dependencies.resolveSavedConnection
  const savedOn = () => { try { return readSaved() === 'true' && typeof resolveSaved === 'function' } catch { return false } }
  const saveFromInitialized = dependencies.saveFromInitialized
  const importOn = () => { try { return readSaved() === 'true' && typeof saveFromInitialized === 'function' } catch { return false } }
  const readFormFields = dependencies.readFormFieldsEnablement ?? (() => process.env.INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED)
  const readSetupDrafts = dependencies.readSetupDraftsEnablement ?? (() => process.env.INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED)
  const hasVerifiedFormRead = dependencies.hasVerifiedFormRead
  const { readRotationEnablement, hasVerifiedRotationForm } = dependencies
  const credentialRotationEnabled = () => { try { return readRotationEnablement?.() === 'true' } catch { return false } }
  function requireRotationEnabled() {
    if (!credentialRotationEnabled()) fail('DISABLED')
  }
  let active: Registration | undefined, generation = 0, terminal = false, terminalDrain: Promise<void> | undefined
  function drain(state: Registration): Promise<void> {
    state.closed = true
    for (const run of state.runs) run.controller.abort()
    return state.draining ??= Promise.allSettled([...state.runs].map(run => run.pending)).then(() => { if (active === state) active = undefined })
  }
  function execute(actorInput: unknown, supplied: unknown, options: unknown, mode: Mode = 'status'): Promise<Result> {
    try {
      // Capture immutable caller data synchronously, before any await/dependency.
      const multiTargetMode = mode === 'targets' || mode === 'register' || mode === 'verifyTarget'
      const operator = captureActor(actorInput)
      // Issue #7066: a body naming a saved connection replaces the pasted material; the server resolves it later.
      const savedMode = (mode === 'initialize' || mode === 'register') && namesConnection(supplied)
      const connectionInput = savedMode ? captureConnectionInput(supplied) : undefined
      const importInput = mode === 'saveConnection' ? captureImport(supplied) : undefined
      const verification = mode === 'verifyTarget' ? captureVerification(supplied) : undefined
      if (mode === 'rotate') requireRotationEnabled()
      const rotation = mode === 'rotate' ? captureRotation(supplied) : undefined
      const suppliedInput = (mode === 'initialize' || mode === 'register') && !savedMode ? captureInput(supplied) : undefined
      const parsed = record(options, mode === 'initialize' ? ['signal', 'expectedDraftVersion']
        : mode === 'register' ? ['signal', 'sheetId', 'registrationId', 'expectedDraftVersion'] : ['signal'], [])
      const sheetId = parsed.sheetId === undefined ? undefined : id(parsed.sheetId)
      const registrationId = parsed.registrationId === undefined ? undefined : id(parsed.registrationId)
      const expectedDraftVersion = parsed.expectedDraftVersion as number | undefined
      if (expectedDraftVersion !== undefined && (typeof expectedDraftVersion !== 'number'
        || !Number.isInteger(expectedDraftVersion) || expectedDraftVersion < 0 || expectedDraftVersion > 2147483647)) fail('INPUT')
      const caller = signal(parsed), state = active
      // Y2: the switch is read before any transaction, and again inside it, for the two new entries only.
      if (multiTargetMode && !multiTargetOn()) fail('DISABLED')
      if ((savedMode || verification) && !savedOn()) fail('DISABLED')
      if (importInput && !importOn()) fail('DISABLED')
      if (terminal || !state || state.closed) fail('INACTIVE')
      if (caller && abortGetter.call(caller)) fail('CANCELLED')
      if (state.runs.size >= 32) fail('UNAVAILABLE')
      const controller = new AbortController(), abort = () => controller.abort()
      if (caller) addListener.call(caller, 'abort', abort, { once: true })
      const checkpoint = () => {
        if (abortGetter.call(controller.signal) || caller && abortGetter.call(caller)) fail('CANCELLED')
        if (terminal || state.closed || active !== state) fail('INACTIVE')
      }
      const run: Run = { controller, pending: undefined!, dependencies: new Set() }
      state.runs.add(run)
      async function checked<T>(operation: () => Promise<T>): Promise<T> {
        checkpoint(); const pending = operation(); run.dependencies.add(pending)
        try { const result = await pending; checkpoint(); return result }
        finally { run.dependencies.delete(pending) }
      }
      run.pending = Promise.resolve().then(async () => {
        let shortMaterial = false
        try {
          checkpoint()
          if (rotation) requireRotationEnabled()
          const result = await checked(() => transaction(async raw => {
            const trx: Queryable = Object.freeze({ query: (sql: string, params?: unknown[]) => checked(() => raw.query(sql, params)) })
            // The trusted provider pins RC before this function. Actual PG probes
            // reject transaction-marker forgery/autocommit, not just a TS marker.
            let membership: YidaMembership
            try { membership = await checked(() => lockYidaOperator(trx, operator)) }
            catch (error) {
              checkpoint()
              if (error && typeof error === 'object' && !types.isProxy(error)
                && Object.getPrototypeOf(error) === AutomationActorAuthorityError.prototype
                && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'AUTOMATION_ACTOR_AUTHORITY_DENIED') fail('DENIED')
              fail('UNAVAILABLE')
            }
            await checked(() => lockYidaInitializationSlot(trx))
            const anchors = await trx.query('SELECT slot,command_id,owner_id,tenant_id,workspace_id FROM integration_yida_initialization_anchor WHERE slot=1')
            const anchor = anchors.rows[0]
            if (rotation && anchors.rows.length === 0) fail('DENIED')
            if (anchors.rows.length !== 1 || anchor.slot !== 1 || anchor.workspace_id !== null) fail('UNAVAILABLE')
            let commandId: string
            try { commandId = command(anchor.command_id) } catch { fail('UNAVAILABLE') }
            const identity = resolveYidaIdentity(trx, operator, anchor, membership) ?? fail('DENIED')
            const fixedActor = yidaFixedActor(identity)
            const { fixedOwnerId, tenantId } = identity
            if (importInput && importInput.commandId !== commandId) fail('CONFLICT')
            let input = suppliedInput
            if (connectionInput) {
              // Issue #7066: resolve the tenant's active saved connection inside this authorized transaction and build the
              // same closed input a pasted request would have carried. organizationId and executionIdentity come from the
              // connection, never from the browser; a connection of another application is refused before any writer.
              if (mode === 'initialize' && connectionInput.commandId !== commandId) fail('CONFLICT')
              let resolved: Awaited<ReturnType<YidaSavedConnectionResolver>>
              try { resolved = await checked(() => resolveSaved!(trx, tenantId, connectionInput.connectionId)) }
              catch (error) { checkpoint(); if (yidaInitializationErrorCode(error) !== undefined) throw error; fail('UNAVAILABLE') }
              if (resolved === null) fail('CONNECTION_REVOKED')
              if (resolved.connectionId !== connectionInput.connectionId) fail('UNAVAILABLE')
              const targetApp = draftAppType(connectionInput.draft)
              if (typeof targetApp !== 'string' || targetApp !== resolved.appType) fail('APP_MISMATCH')
              const reviewed = connectionInput.attestation as { reviewRef: string }
              // R-107 revision: a connection saved without an organization yields an attestation WITHOUT the key (never
              // undefined, '' or a default), so the sealed evidence is exactly what the connection holds.
              input = snapshot({ commandId: connectionInput.commandId, material: resolved.material, draft: connectionInput.draft,
                attestation: { kind: 'owner-reviewed-target', reviewRef: reviewed.reviewRef,
                  ...(Object.hasOwn(resolved, 'organizationId') ? { organizationId: resolved.organizationId } : {}),
                  executionIdentity: resolved.material.userId } }) as YidaInitializationInput
            }
            if (input && mode === 'initialize' && input.commandId !== commandId) fail('CONFLICT')
            function producer() {
              checkpoint()
              const captured = record(state.createProducer(fixedActor), ['initializeInTransaction', 'inspectDraftInTransaction',
                'registerTargetInTransaction', 'listTargetsInTransaction', 'readInitializedConnectionInTransaction',
                'verifyTargetConnectionInTransaction', 'readRotationTargetInTransaction', 'rotateCredentialsInTransaction'],
              ['initializeInTransaction', 'inspectDraftInTransaction'])
              for (const method of Object.values(captured)) if (typeof method !== 'function' || types.isProxy(method)) fail('UNAVAILABLE')
              checkpoint()
              return { initialize: captured.initializeInTransaction as YidaInitializationProducer['initializeInTransaction'],
                inspect: captured.inspectDraftInTransaction as YidaInitializationProducer['inspectDraftInTransaction'],
                readConnection: captured.readInitializedConnectionInTransaction as YidaInitializationProducer['readInitializedConnectionInTransaction'],
                verify: captured.verifyTargetConnectionInTransaction as YidaInitializationProducer['verifyTargetConnectionInTransaction'],
                readRotationTargetInTransaction: captured.readRotationTargetInTransaction as YidaInitializationProducer['readRotationTargetInTransaction'],
                rotateCredentialsInTransaction: captured.rotateCredentialsInTransaction as YidaInitializationProducer['rotateCredentialsInTransaction'],
                register: captured.registerTargetInTransaction as YidaInitializationProducer['registerTargetInTransaction'],
                list: captured.listTargetsInTransaction as YidaInitializationProducer['listTargetsInTransaction'] }
            }
            if (rotation) {
              requireRotationEnabled()
              const { readRotationTargetInTransaction, rotateCredentialsInTransaction } = producer()
              if (!readRotationTargetInTransaction || !rotateCredentialsInTransaction || !resolveSaved || !hasVerifiedRotationForm) fail('UNAVAILABLE')
              return checked(() => rotateYidaCredentials(trx, identity, commandId, rotation, {
                readRotationTargetInTransaction, rotateCredentialsInTransaction, verified: hasVerifiedRotationForm,
                requireEnabled: requireRotationEnabled,
                resolveSaved: (db, tenant, connection) => {
                  if (!savedOn()) fail('DISABLED')
                  return resolveSaved(db, tenant, connection)
                },
                requireSeal() {
                  if (getEncryptionMaterialIssues(process.env).length || getYidaSealMaterialIssues(process.env).length) fail('ENCRYPTION_NOT_READY')
                },
              }))
            }
            async function stateRows() {
              const results = await trx.query('SELECT * FROM integration_yida_initializations WHERE slot=1')
              // Registration needs slot 1 again in the writer. Lock it before validate locks its draft, even at generation one.
              const targets = await trx.query('SELECT slot,target_ref,tenant_id,workspace_id,owner_id,operation_id,draft_target_ref,credential_ref,credential_generation,evidence_version,status FROM integration_yida_approved_target WHERE slot=1'
                + (mode === 'register' ? ' FOR UPDATE' : ''))
              if (results.rows.length > 1 || targets.rows.length > 1) fail('UNAVAILABLE')
              return { result: results.rows[0], target: targets.rows[0] }
            }
            async function validate(result: Row, target: Row, source: YidaInitializationDraft | YidaInitializationProducer['inspectDraftInTransaction']) {
              if (result.slot !== 1 || result.command_id !== commandId || result.owner_id !== fixedOwnerId || result.tenant_id !== tenantId
                || result.workspace_id !== null || target.slot !== 1 || target.owner_id !== fixedOwnerId || target.tenant_id !== tenantId
                || target.workspace_id !== null || target.status !== 'manually_confirmed' || target.evidence_version !== 1
                || result.target_ref !== target.target_ref || result.operation_id !== target.operation_id || result.credential_ref !== target.credential_ref
                || result.credential_generation !== 1 || target.credential_generation !== 1) fail('UNAVAILABLE')
              // Verify any successor before locking the draft, in the plugin's target/material/draft order.
              // A fresh registration cannot use a successor, even if the plugin could authenticate it.
              const current = await checked(() => readYidaCredentialGeneration(trx, identity, result,
                mode === 'initialize' ? undefined : state.verifyBinding))
              // The original receipt and draft still anchor the list even if this slot cannot be used.
              if (!current && !multiTargetMode && !(mode === 'targetStatus' && multiTargetOn())) fail('UNAVAILABLE')
              const draft = typeof source === 'function'
                ? draftView(await checked(() => source(trx, { operationId: id(result.operation_id) }))) : source
              if (draft.operationId !== result.operation_id || draft.targetRef !== target.draft_target_ref) fail('UNAVAILABLE')
              const operation = await trx.query(`SELECT t.tenant_id,t.workspace_id,t.owner_id,o.target_ref,o.row_count,
                o.status AS operation_status,t.status AS target_status
                FROM integration_yida_draft_operations o JOIN integration_yida_draft_targets t ON t.target_ref=o.target_ref
                WHERE o.operation_id=$1`, [result.operation_id])
              if (operation.rows.length !== 1 || operation.rows[0].tenant_id !== tenantId
                || operation.rows[0].workspace_id !== null || operation.rows[0].owner_id !== fixedOwnerId
                || operation.rows[0].target_ref !== draft.targetRef
                || operation.rows[0].row_count !== draft.rowCount || operation.rows[0].operation_status !== 'unverified'
                || operation.rows[0].target_status !== 'unverified') fail('UNAVAILABLE')
              const members = await trx.query('SELECT row_key,ordinal FROM integration_yida_draft_rows WHERE operation_id=$1 ORDER BY ordinal', [result.operation_id])
              if (members.rows.length !== draft.rows.length || members.rows.some((member, index) => member.row_key !== draft.rows[index].rowKey
                || member.ordinal !== draft.rows[index].index)) fail('UNAVAILABLE')
              return { draft, current }
            }
            if (multiTargetMode) {
              if (!multiTargetOn()) fail('DISABLED')
              // Slot 1 must be initialized before any additional target.
              const first = await stateRows()
              if (!first.result || !first.target) fail('CONFLICT')
              const sealed = producer()
              let selectedSlot = 1
              if (verification) {
                // Take the target lock before inspecting the slot-1 draft, in the same
                // order as send selection. This also refuses unrelated target ids before
                // the host supplies any material to the private verifier.
                const rows = await trx.query(`SELECT slot,target_ref FROM integration_yida_approved_target
                  WHERE target_ref=$1 AND tenant_id=$2 AND owner_id=$3 AND workspace_id IS NULL
                    AND status='manually_confirmed' AND evidence_version=1 FOR UPDATE`,
                [verification.targetRef, tenantId, fixedOwnerId])
                if (rows.rows.length !== 1 || rows.rows[0].target_ref !== verification.targetRef) fail('CONFLICT')
                const { slot } = rows.rows[0]
                if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 1 || slot > MAX_TARGET_SLOT) fail('UNAVAILABLE')
                selectedSlot = slot
              }
              const { current } = await validate(first.result, first.target, sealed.inspect)
              const generationFor = async (slot: number, targetRef: string) => {
                if (slot === 1) {
                  if (targetRef !== first.target.target_ref) fail('UNAVAILABLE')
                  return current
                }
                return checked(() => readYidaCredentialGeneration(trx, identity, first.result, state.verifyBinding, { slot, targetRef }))
              }
              if (verification) {
                const selected = await generationFor(selectedSlot, verification.targetRef)
                if (!selected) fail('TARGET_UNAVAILABLE')
                if (!multiTargetOn() || !savedOn()) fail('DISABLED')
                if (!sealed.verify) fail('UNAVAILABLE')
                const saved = await checked(() => resolveSaved!(trx, tenantId, verification.connectionId))
                if (saved === null) fail('CONNECTION_REVOKED')
                if (saved.connectionId !== verification.connectionId || !Number.isSafeInteger(saved.version)
                  || saved.version < 1) fail('UNAVAILABLE')
                if (draftAppType({ config: verification.config }) !== saved.appType) fail('APP_MISMATCH')
                const version = saved.version
                const proposal = Object.freeze({ targetRef: verification.targetRef, config: verification.config, material: saved.material,
                  ...(Object.hasOwn(saved, 'organizationId') ? { organizationId: saved.organizationId } : {}) })
                if (!multiTargetOn() || !savedOn()) fail('DISABLED')
                const matches = await checked(() => sealed.verify!(trx, proposal))
                if (!multiTargetOn() || !savedOn()) fail('DISABLED')
                if (matches === 'INPUT' || matches === 'APP_MISMATCH' || matches === 'TARGET_UNAVAILABLE') fail(matches)
                if (matches === false) fail('CONFLICT') // Older verifier with no classification.
                if (matches !== true && matches !== 'KEY_MISMATCH' && matches !== 'ORGANIZATION_MISMATCH'
                  && matches !== 'CREDENTIAL_MISMATCH') fail('UNAVAILABLE')
                // Save re-reads this exact version under its own lock. Neither a
                // material value nor a reusable verification permit leaves the host.
                return Object.freeze({ connectionVersion: version, credentialGeneration: selected.credentialGeneration,
                  ...(matches === true ? {} : { difference: matches }) })
              }
              if (!sealed.register || !sealed.list) fail('UNAVAILABLE')
              let registered: YidaTargetsView['registered'] = null
              if (mode === 'register' && input) {
                if (input.commandId === commandId) fail('CONFLICT')
                const draftsOn = readSetupDrafts() === 'true'
                if (draftsOn ? !sheetId || !registrationId || expectedDraftVersion === undefined
                  : sheetId !== undefined || registrationId !== undefined || expectedDraftVersion !== undefined) {
                  fail('DRAFT_CHANGED')
                }
                const moveDraft = draftsOn ? await checked(() => pendingYidaRegistration(trx, dependencies.security, identity,
                  sheetId!, registrationId!, expectedDraftVersion!, connectionInput?.connectionId, (input!.draft as { config: Row }).config.target)) : undefined
                const prior = await trx.query('SELECT command_id FROM integration_yida_target_registrations WHERE command_id=$1', [input.commandId])
                if (prior.rows.length !== 0) fail('CONFLICT')
                // Same permanent-seal material refusals as slot 1 (both checks), before the producer.
                const sealIssues = getEncryptionMaterialIssues(process.env).length + getYidaSealMaterialIssues(process.env).length
                if (sealIssues !== 0) fail('ENCRYPTION_NOT_READY')
                shortMaterial = isYidaSealMaterialShort(process.env)
                const produced = record(await checked(() => sealed.register!(trx, input)),
                  ['draft', 'credentialRef', 'credentialGeneration', 'targetRef', 'slot'])
                const draft = draftView(produced.draft), credentialRef = id(produced.credentialRef), targetRef = command(produced.targetRef)
                const slot = produced.slot
                if (produced.credentialGeneration !== 1 || !Number.isInteger(slot) || Number(slot) < 2 || Number(slot) > MAX_TARGET_SLOT) fail('UNAVAILABLE')
                // Re-read the ACTUAL row: a fabricated producer receipt cannot seed a registration.
                const rows = await trx.query('SELECT slot,target_ref,tenant_id,workspace_id,owner_id,operation_id,draft_target_ref,credential_ref,credential_generation,evidence_version,status FROM integration_yida_approved_target WHERE target_ref=$1', [targetRef])
                const target = rows.rows[0]
                if (rows.rows.length !== 1 || target.slot !== slot || target.tenant_id !== tenantId || target.owner_id !== fixedOwnerId
                  || target.workspace_id !== null || target.status !== 'manually_confirmed' || target.evidence_version !== 1
                  || target.operation_id !== draft.operationId || target.draft_target_ref !== draft.targetRef
                  || target.credential_ref !== credentialRef || target.credential_generation !== 1) fail('UNAVAILABLE')
                const inserted = await trx.query(`INSERT INTO integration_yida_target_registrations
                  (command_id,slot,target_ref,owner_id,tenant_id,workspace_id,operation_id,credential_ref,credential_generation)
                  VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,1) RETURNING *`, [input.commandId, slot, targetRef, fixedOwnerId, tenantId, draft.operationId, credentialRef])
                const expected: Row = { command_id: input.commandId, slot, target_ref: targetRef, owner_id: fixedOwnerId,
                  tenant_id: tenantId, workspace_id: null, operation_id: draft.operationId, credential_ref: credentialRef, credential_generation: 1 }
                if (inserted.rows.length !== 1 || inserted.rowCount !== 1
                  || Object.entries(expected).some(([key, value]) => inserted.rows[0][key] !== value)) fail('UNAVAILABLE')
                if (moveDraft) await checked(() => moveDraft(targetRef))
                registered = Object.freeze({ commandId: input.commandId, slot: Number(slot), targetRef, draft })
              }
              const targets: YidaTargetSummary[] = []
              for (const target of targetList(await checked(() => sealed.list!(trx)))) {
                const binding = await generationFor(target.slot, target.targetRef)
                targets.push(Object.freeze({ ...target, ...credentialView(binding) }))
              }
              if (registered && !targets.some(target => target.targetRef === registered!.targetRef && target.slot === registered!.slot
                && !target.credentialUnavailable && target.credentialGeneration === undefined)) fail('UNAVAILABLE')
              if (registered) await appendYidaConfigAction(trx, identity, { action: 'register_target',
                targetRef: registered.targetRef, commandId: registered.commandId, resultVersion: 1 })
              if (registered && (readSetupDrafts() === 'true') !== (expectedDraftVersion !== undefined)) fail('DRAFT_CHANGED')
              checkpoint()
              return Object.freeze({ targets: Object.freeze(targets), registered, canSend: false, tokenIssued: false, externalWriteAttempted: false }) as YidaTargetsView
            }
            const existing = await stateRows()
            if (importInput) {
              // #7250. No new initialization, slot, grant, probe or token. Use the permanent slot's command
              // and the same transaction from the live actor check through the saved connection insert.
              if (!existing.result && !existing.target) fail('CONFLICT')
              if (!existing.result || !existing.target) fail('UNAVAILABLE')
              if (!importOn()) fail('DISABLED')
              if (getEncryptionMaterialIssues(process.env).length + getYidaSealMaterialIssues(process.env).length !== 0) fail('ENCRYPTION_NOT_READY')
              const { readConnection } = producer()
              if (!readConnection) fail('UNAVAILABLE')
              const source = importedSource(await checked(() => readConnection(trx)), existing.result, importInput.name)
              const { current } = await validate(existing.result, existing.target, source.draft)
              if (!current || source.credentialGeneration !== current.credentialGeneration) fail('UNAVAILABLE')
              if (!importOn()) fail('DISABLED')
              // Only the authenticated owner of this exact command learns the same fact as status.
              // Refuse before looking up any saved connection, including a previous import.
              if (current.credentialGeneration !== 1) fail('IMPORT_CREDENTIALS_CHANGED')
              const saved = await checked(() => saveFromInitialized!(trx, identity, Object.freeze({ ...source.connection, commandId })))
              if (!importOn()) fail('DISABLED')
              const required = ['connectionId', 'name', 'appType', 'appKeyHint', 'executorHint', 'version']
              try {
                const masked = record(saved, [...required, 'organizationId'], required)
                if (masked.name !== source.connection.name || masked.appType !== source.connection.appType
                  || masked.organizationId !== source.connection.organizationId || masked.version !== 1) fail('UNAVAILABLE')
                return Object.freeze({ connectionId: command(masked.connectionId), name: source.connection.name,
                  appType: source.connection.appType, ...(source.connection.organizationId === undefined ? {} : { organizationId: source.connection.organizationId }),
                  appKeyHint: id(masked.appKeyHint), executorHint: id(masked.executorHint), version: 1 })
              } catch { fail('UNAVAILABLE') }
            }
            if (existing.result || existing.target) {
              if (!existing.result || !existing.target) fail('UNAVAILABLE')
              if (input) fail('CONFLICT')
              return view(commandId, await validate(existing.result, existing.target, producer().inspect))
            }
            if (!input) return view(commandId)
            // Autosave and discard use this same slot lock, including when the editor saw no draft.
            if (readSetupDrafts() === 'true') {
              if (expectedDraftVersion === undefined) fail('DRAFT_CHANGED')
              const stored = await trx.query(`SELECT version FROM integration_yida_setup_drafts
                WHERE tenant_id=$1 AND owner_id=$2 AND command_id=$3 FOR UPDATE`, [tenantId, fixedOwnerId, commandId])
              if (stored.rows.length > 1 || (stored.rows.length ? stored.rows[0].version : 0) !== expectedDraftVersion) fail('DRAFT_CHANGED')
            } else if (expectedDraftVersion !== undefined) fail('DRAFT_CHANGED')
            const altered = alteredYidaIdentityIndex((input.draft as Row).config)
            if (altered >= 0) throw new YidaInitializationMappingError('IDENTITY_ALTERED', altered)
            // Only slot 1 has a pre-initialization probe. With field reading enabled, require
            // its result for the exact material and draft target before invoking any writer.
            if (readFormFields() === 'true') {
              let missing: number | undefined
              if (hasVerifiedFormRead?.(operator, input, index => { missing = index }) !== true) {
                if (missing !== undefined) throw new YidaInitializationMappingError('REQUIRED_FIELD', missing)
                fail('FORM_READ_REQUIRED')
              }
            }
            // L4 seals the first credentials, target and draft under the deployment key. Outside
            // NODE_ENV=production resolveEncryptionMaterial falls back to the PUBLIC built-in defaults,
            // so refuse unless the material passes the production checks, in EVERY NODE_ENV. Only the
            // authorized anchor owner reaches this line; no producer, writer or crypto has run yet.
            if (getEncryptionMaterialIssues(process.env).length > 0) fail('ENCRYPTION_NOT_READY')
            // Same refusal, still before the producer and in the same synchronous step: public or obviously
            // invalid material that passes those checks (see getYidaSealMaterialIssues). No reason in the reply.
            if (getYidaSealMaterialIssues(process.env).length > 0) fail('ENCRYPTION_NOT_READY')
            shortMaterial = isYidaSealMaterialShort(process.env)
            const { initialize } = producer()
            const produced = record(await checked(() => initialize(trx, input)), ['draft', 'credentialRef', 'credentialGeneration', 'targetRef'])
            const draft = draftView(produced.draft), credentialRef = id(produced.credentialRef), targetRef = id(produced.targetRef)
            if (produced.credentialGeneration !== 1) fail('UNAVAILABLE')
            // Re-read the ACTUAL slot. A fabricated producer receipt cannot seed
            // initialization state or give a nonexistent/mismatched target authority.
            const after = await stateRows()
            if (after.result || !after.target) fail('UNAVAILABLE')
            const result = { slot: 1, command_id: commandId, owner_id: fixedOwnerId, tenant_id: tenantId, workspace_id: null,
              target_ref: targetRef, operation_id: draft.operationId, credential_ref: credentialRef, credential_generation: 1 }
            const initialized = await validate(result, after.target, draft)
            const inserted = await trx.query(`INSERT INTO integration_yida_initializations
              (slot,command_id,owner_id,tenant_id,workspace_id,target_ref,operation_id,credential_ref,credential_generation)
              VALUES (1,$1,$2,$3,NULL,$4,$5,$6,1) RETURNING *`, [commandId, fixedOwnerId, tenantId, targetRef, draft.operationId, credentialRef])
            if (inserted.rows.length !== 1 || inserted.rowCount !== 1 || Object.entries(result).some(([key, value]) => inserted.rows[0][key] !== value)) fail('UNAVAILABLE')
            await appendYidaConfigAction(trx, identity, { action: 'initialize', targetRef, commandId, resultVersion: 1 })
            if (expectedDraftVersion !== undefined && expectedDraftVersion > 0) {
              const removed = await trx.query(`DELETE FROM integration_yida_setup_drafts
                WHERE tenant_id=$1 AND owner_id=$2 AND command_id=$3 AND version=$4 RETURNING version`,
                [tenantId, fixedOwnerId, commandId, expectedDraftVersion])
              if (removed.rows.length !== 1 || removed.rows[0].version !== expectedDraftVersion) fail('DRAFT_CHANGED')
              await appendYidaConfigAction(trx, identity, { action: 'discard_setup_draft', resultVersion: expectedDraftVersion })
            }
            checkpoint(); return view(commandId, initialized)
          }))
          checkpoint()
          if (shortMaterial) warnShortSealMaterial()
          return result
        } catch (error) {
          // Including a COMMIT acknowledgement loss or post-COMMIT cancellation:
          // reject closed, never claim rollback/absence or retry allocation.
          try { checkpoint() } catch (control) { closeYidaInitializationError(control) }
          closeYidaInitializationError(error)
        } finally {
          try {
            while (run.dependencies.size > 0) await Promise.allSettled([...run.dependencies])
            checkpoint()
          } finally {
            controller.abort()
            if (caller) removeListener.call(caller, 'abort', abort)
            state.runs.delete(run)
          }
        }
      })
      void run.pending.catch(() => {})
      return run.pending as Promise<Result>
    } catch (error) {
      try { closeYidaInitializationError(error) } catch (closed) {
        const pending = Promise.reject<YidaInitializationView>(closed); void pending.catch(() => {}); return pending
      }
    }
  }
  return Object.freeze({
    createPluginCapability() {
      if (terminal) fail('INACTIVE')
      const capturedGeneration = ++generation; let used = false
      return Object.freeze({ activate(binding: YidaInitializationRuntimeBinding): Promise<Readonly<{ stop(): Promise<void> }>> {
        try {
          if (terminal || used || generation !== capturedGeneration || active) fail('INACTIVE')
          used = true
          const parsed = record(binding, ['createInitializationProducer', 'verifyBinding'], ['createInitializationProducer'])
          if (typeof parsed.createInitializationProducer !== 'function' || types.isProxy(parsed.createInitializationProducer)) fail('INPUT')
          if (Object.hasOwn(parsed, 'verifyBinding') && (typeof parsed.verifyBinding !== 'function' || types.isProxy(parsed.verifyBinding))) fail('INPUT')
          const state: Registration = { closed: false, createProducer: parsed.createInitializationProducer as Registration['createProducer'],
            verifyBinding: parsed.verifyBinding as YidaBindingVerifier | undefined, runs: new Set() }
          active = state
          return Promise.resolve(Object.freeze({ stop() { if (active === state && !state.closed) ++generation; return drain(state) } }))
        } catch (error) { try { closeYidaInitializationError(error) } catch (closed) { const pending = Promise.reject<Readonly<{ stop(): Promise<void> }>>(closed); void pending.catch(() => {}); return pending } }
      } })
    },
    // Host-only bridge for the connection test, inside its own authorized and cancellable transaction.
    async verifyBinding(...args: Parameters<YidaBindingVerifier>) {
      const state = active
      if (terminal || !state?.verifyBinding || state.closed) fail('INACTIVE')
      const result = await state.verifyBinding(...args)
      if (terminal || state.closed || active !== state) fail('INACTIVE')
      return result
    },
    status(actor: YidaInitializationActor, options: { signal?: AbortSignal } = {}, forTargets = false) {
      return execute(actor, undefined, options, forTargets === true ? 'targetStatus' : 'status') as Promise<YidaInitializationView>
    },
    initialize(actor: YidaInitializationActor, input: YidaInitializationInput | YidaInitializationConnectionInput,
      options: { signal?: AbortSignal; expectedDraftVersion?: number } = {}) {
      return execute(actor, input, options, 'initialize') as Promise<YidaInitializationView>
    },
    createConnectionFromInitialized(actor: YidaInitializationActor, input: YidaCreateConnectionFromInitializedInput, options: { signal?: AbortSignal } = {}) {
      return execute(actor, input, options, 'saveConnection') as Promise<YidaSavedConnectionSummary>
    },
    verifyTargetConnection(actor: YidaInitializationActor, input: YidaVerifyTargetConnectionInput, options: { signal?: AbortSignal } = {}) {
      return execute(actor, input, options, 'verifyTarget') as Promise<VerifiedConnection>
    },
    rotateCredentials(actor: YidaInitializationActor, input: YidaRotationInput, options: { signal?: AbortSignal } = {}) {
      return execute(actor, input, options, 'rotate') as Promise<YidaRotationResult>
    },
    credentialRotationEnabled,
    // Y2, multi-target switch ON only: list the anchor owner's targets / register one more (slot 2..16).
    targets(actor: YidaInitializationActor, options: { signal?: AbortSignal } = {}) { return execute(actor, undefined, options, 'targets') as Promise<YidaTargetsView> },
    registerTarget(actor: YidaInitializationActor, input: YidaInitializationInput | YidaInitializationConnectionInput,
      options: { signal?: AbortSignal; sheetId?: string; registrationId?: string; expectedDraftVersion?: number } = {}) {
      return execute(actor, input, options, 'register') as Promise<YidaTargetsView>
    },
    multiTargetEnabled(): boolean { return multiTargetOn() },
    deactivate() { ++generation; return active ? drain(active) : Promise.resolve() },
    stop() { if (terminalDrain) return terminalDrain; terminal = true; ++generation; return terminalDrain = active ? drain(active) : Promise.resolve() },
  })
}
