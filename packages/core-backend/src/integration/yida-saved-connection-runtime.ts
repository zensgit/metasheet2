import { createHash, randomUUID } from 'node:crypto'
import { types } from 'node:util'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { getEncryptionMaterialIssues } from '../security/encrypted-secrets'
import { AutomationActorAuthorityError } from './automation-live-authority'
import { lockYidaOperator, resolveYidaIdentity, yidaFixedActor, type YidaIdentity, type YidaMembership } from './yida-owner-identity'
import { appendYidaConfigAction } from './yida-config-actions'
import { YidaInitializationError, type YidaInitializationDatabase } from './yida-initialization-bootstrap'
import { getYidaSealMaterialIssues } from './yida-initialization-runtime'

// YiDa saved connections (issue #7066). After a read-only 测试连接 that read the form fields, the authorized operator may
// save the four credential values as a named connection of ONE YiDa application; the next form of that application
// is then tested and saved with the connection id only. The material is encrypted here, on the server, and never
// leaves it: every reply carries the id, the name, appType, organizationId (only when saved with one) and two masked hints.
//
// No send authority or network. Writes the connection and its host action record together. Sealing a target still
// copies the material into that target's own generation-1 record; sending keeps its own switch and approvals.
// Default OFF: INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED (exact 'true'), read before any DB work.
export type YidaSavedConnectionActor = Readonly<{ actorId: string; tenantId: string; workspaceId: null }>
export type YidaSavedConnectionMaterial = Readonly<{ appKey: string; appSecret: string; systemToken: string; userId: string }>
// R-107 (2026-12-04 revision): the DingTalk organization is optional. A connection saved without one has no
// organizationId key (stored as SQL NULL, never '' or a default organization) and keeps it that way: 更换 never
// touches the organization, so a sealed target fed from it keeps exactly the evidence it was sealed with.
export type YidaSavedConnectionSummary = Readonly<{
  connectionId: string; name: string; appType: string; organizationId?: string
  appKeyHint: string; executorHint: string; version: number
}>
export type YidaSavedConnectionResolved = Readonly<{
  connectionId: string; appType: string; organizationId?: string; version: number; material: YidaSavedConnectionMaterial
}>
export type YidaSavedConnectionSecurity = { encrypt(value: string): Promise<string>; decrypt(value: string): Promise<string> }
// Host-only writer. The initialization runtime supplies authenticated slot-1 data in its own transaction.
export type YidaInitializedConnectionWriter = (trx: Queryable, identity: YidaIdentity, source: Readonly<{
  commandId: string; targetRef: string; name: string; appType: string; organizationId?: string; material: YidaSavedConnectionMaterial
}>) => Promise<YidaSavedConnectionSummary>
export type YidaSavedConnectionRuntimeDependencies = {
  database: YidaInitializationDatabase
  security: YidaSavedConnectionSecurity
  readEnablement?: () => unknown
  /** Host-only evidence from the connection-test runtime: this exact material just read a form of appType. */
  hasVerifiedConnection?: (operator: YidaSavedConnectionActor, input: { appType: string; material: YidaSavedConnectionMaterial
    operation: 'save' | 'replace'; commandId: string }) => boolean
}
type Code = 'INPUT' | 'DISABLED' | 'DENIED' | 'NOT_FOUND' | 'CONFLICT' | 'VERIFY_REQUIRED' | 'ENCRYPTION_NOT_READY' | 'UNAVAILABLE'
const CODES = new Set<unknown>(['INPUT', 'DISABLED', 'DENIED', 'NOT_FOUND', 'CONFLICT', 'VERIFY_REQUIRED', 'ENCRYPTION_NOT_READY', 'UNAVAILABLE'])
const ownErrors = new WeakMap<object, Code>()
export class YidaSavedConnectionError extends Error {
  readonly code: string
  constructor(code: unknown) {
    const fixed = (CODES.has(code) ? code : 'UNAVAILABLE') as Code
    super(`YIDA_SAVED_CONNECTION_${fixed}`)
    this.name = 'YidaSavedConnectionError'
    this.code = this.message
    ownErrors.set(this, fixed)
  }
}
export function yidaSavedConnectionErrorCode(error: unknown): string | undefined {
  const code = ownErrors.get(error as object)
  return code === undefined ? undefined : `YIDA_SAVED_CONNECTION_${code}`
}
function fail(code: Code): never { throw new YidaSavedConnectionError(code) }
function closeError(error: unknown): never { fail(ownErrors.get(error as object) ?? 'UNAVAILABLE') }

type Row = Record<string, unknown>
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const APP_TYPE = /^[A-Za-z0-9_-]{1,128}$/u
const PURPOSE = 'yida-saved-connection'
const MAX_VERSION = 2147483647
export const YIDA_SAVED_CONNECTION_LIST_LIMIT = 100
const COLUMNS = 'connection_id,tenant_id,name,app_type,organization_id,app_key_hint,executor_hint,version,status'

function record(value: unknown, keys: readonly string[], required = keys): Row {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('INPUT')
  const properties = Object.getOwnPropertyDescriptors(value)
  if (Reflect.ownKeys(properties).some(key => typeof key !== 'string' || !keys.includes(key))
    || required.some(key => !Object.hasOwn(properties, key))) fail('INPUT')
  const result: Row = Object.create(null)
  for (const key of Object.keys(properties)) {
    const property = properties[key]
    if (!property.enumerable || !Object.hasOwn(property, 'value')) fail('INPUT')
    result[key] = property.value
  }
  return result
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value
    || /[\u0000-\u001f\u007f]/u.test(value)) fail('INPUT')
  return value
}
function uuid(value: unknown): string { if (typeof value !== 'string' || !UUID.test(value)) fail('INPUT'); return value }
function appType(value: unknown): string { if (typeof value !== 'string' || !APP_TYPE.test(value)) fail('INPUT'); return value }
function version(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_VERSION) fail('INPUT')
  return value as number
}
function name(value: unknown): string {
  if (typeof value !== 'string' || !value || Array.from(value).length > 64 || value.trim() !== value
    || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) fail('INPUT')
  return value
}
// The same rules as the initialization material: never trimmed, refused with surrounding whitespace or a control,
// invisible format or lone surrogate character anywhere, so a saved value is exactly one L4 would seal.
export function captureYidaSavedConnectionMaterial(value: unknown): YidaSavedConnectionMaterial {
  const material = record(value, ['appKey', 'appSecret', 'systemToken', 'userId'])
  for (const key of ['appKey', 'appSecret', 'systemToken', 'userId']) {
    const field = material[key]
    if (typeof field !== 'string' || !field || field.length > (key === 'userId' ? 128 : 4096) || field.trim() !== field
      || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(field)) fail('INPUT')
  }
  if (Buffer.byteLength(JSON.stringify(material), 'utf8') > 16 * 1024) fail('INPUT')
  return Object.freeze({ appKey: material.appKey as string, appSecret: material.appSecret as string,
    systemToken: material.systemToken as string, userId: material.userId as string })
}
/** Masked hint shown to the browser: the first and last two characters of a long value, nothing of a short one. */
export function maskYidaSavedConnectionHint(value: string): string {
  const characters = Array.from(value)
  if (characters.length < 8) return '***'
  return `${characters.slice(0, 2).join('')}***${characters.slice(-2).join('')}`
}
function summary(row: Row, tenantId: string): YidaSavedConnectionSummary {
  try {
    if (row.tenant_id !== tenantId || row.status !== 'active') fail('UNAVAILABLE')
    // Only SQL NULL means "saved without an organization"; '' or a missing column is a broken row.
    return Object.freeze({ connectionId: uuid(row.connection_id), name: name(row.name), appType: appType(row.app_type),
      ...(row.organization_id === null ? {} : { organizationId: id(row.organization_id) }),
      appKeyHint: id(row.app_key_hint), executorHint: id(row.executor_hint), version: version(row.version) })
  } catch { fail('UNAVAILABLE') }
}
type Envelope = { purpose: string; schemaVersion: number; connectionId: string; tenantId: string; appType: string; version: number; material: YidaSavedConnectionMaterial }
async function seal(security: YidaSavedConnectionSecurity, binding: Omit<Envelope, 'purpose' | 'schemaVersion'>): Promise<string> {
  const sealed = await security.encrypt(JSON.stringify({ purpose: PURPOSE, schemaVersion: 1, ...binding }))
  if (typeof sealed !== 'string' || !sealed.startsWith('enc:') || sealed.length <= 4 || sealed.length > 262144) fail('UNAVAILABLE')
  return sealed
}
async function unseal(security: YidaSavedConnectionSecurity, row: Row): Promise<YidaSavedConnectionMaterial> {
  // The host decrypt passes non-enc text through; this store accepts its own envelope only.
  const sealed = row.material_encrypted
  if (typeof sealed !== 'string' || !sealed.startsWith('enc:') || sealed.length <= 4 || sealed.length > 262144) fail('UNAVAILABLE')
  let envelope: Row
  try {
    const plaintext = await security.decrypt(sealed)
    if (typeof plaintext !== 'string' || plaintext.length > 131072) fail('UNAVAILABLE')
    envelope = record(JSON.parse(plaintext), ['purpose', 'schemaVersion', 'connectionId', 'tenantId', 'appType', 'version', 'material'])
  } catch { fail('UNAVAILABLE') }
  if (envelope.purpose !== PURPOSE || envelope.schemaVersion !== 1 || envelope.connectionId !== row.connection_id
    || envelope.tenantId !== row.tenant_id || envelope.appType !== row.app_type || envelope.version !== row.version) fail('UNAVAILABLE')
  try { return captureYidaSavedConnectionMaterial(envelope.material) } catch { fail('UNAVAILABLE') }
}

/**
 * For the connection-test and initialization runtimes, inside THEIR already authorized transaction: the active
 * connection of this tenant, decrypted. null for another tenant's, a revoked or an unknown id (each caller answers
 * that with its own code); any other failure throws.
 */
export type YidaSavedConnectionResolver = (trx: Queryable, tenantId: string, connectionId: string) => Promise<YidaSavedConnectionResolved | null>
export function createYidaSavedConnectionResolver(security: YidaSavedConnectionSecurity): YidaSavedConnectionResolver {
  if (!security || typeof security.encrypt !== 'function' || typeof security.decrypt !== 'function') fail('UNAVAILABLE')
  return async function resolveYidaSavedConnection(trx, tenantId, connectionId) {
    try {
      const selected = await trx.query(`SELECT ${COLUMNS},material_encrypted FROM integration_yida_saved_connections
        WHERE connection_id=$1 AND tenant_id=$2 FOR SHARE`, [uuid(connectionId), id(tenantId)])
      if (selected.rows.length === 0) return null
      const row = selected.rows[0] as Row
      if (selected.rows.length !== 1 || row.connection_id !== connectionId || row.tenant_id !== tenantId) fail('UNAVAILABLE')
      if (row.status !== 'active') return null
      const shown = summary(row, tenantId)
      const material = await unseal(security, row)
      return Object.freeze({ connectionId: shown.connectionId, appType: shown.appType,
        ...(shown.organizationId === undefined ? {} : { organizationId: shown.organizationId }), version: shown.version, material })
    } catch (error) { closeError(error) }
  }
}

/** Live operator and registered scope, in the caller's RC transaction (the same authority as 测试连接). */
async function authorize(trx: Queryable, operator: YidaSavedConnectionActor) {
  let membership: YidaMembership
  try { membership = await lockYidaOperator(trx, operator) }
  catch (error) {
    if (error && typeof error === 'object' && !types.isProxy(error)
      && Object.getPrototypeOf(error) === AutomationActorAuthorityError.prototype
      && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'AUTOMATION_ACTOR_AUTHORITY_DENIED') fail('DENIED')
    fail('UNAVAILABLE')
  }
  const anchors = await trx.query('SELECT slot,command_id,owner_id,tenant_id,workspace_id FROM integration_yida_initialization_anchor WHERE slot=1')
  const anchor = anchors.rows[0] as Row | undefined
  if (anchors.rows.length !== 1 || !anchor || anchor.slot !== 1 || anchor.workspace_id !== null) fail('UNAVAILABLE')
  const identity = resolveYidaIdentity(trx, operator, anchor, membership)
  if (!identity) fail('DENIED')
  if (typeof anchor.command_id !== 'string' || !UUID.test(anchor.command_id)) fail('UNAVAILABLE')
  return { commandId: anchor.command_id, identity, fixedActor: yidaFixedActor(identity) }
}
function captureActor(value: unknown): YidaSavedConnectionActor {
  const row = record(value, ['actorId', 'tenantId', 'workspaceId'])
  if (row.workspaceId !== null) fail('INPUT')
  return Object.freeze({ actorId: id(row.actorId), tenantId: id(row.tenantId), workspaceId: null })
}
function isUniqueViolation(error: unknown): boolean {
  return !!error && typeof error === 'object' && !types.isProxy(error) && Object.getOwnPropertyDescriptor(error, 'code')?.value === '23505'
}

// One durable import per immutable slot-1 target. UUIDv8 keeps these ids disjoint from ordinary
// randomUUID() connections. A revoke leaves the same primary key reserved even after erasing the material.
function initializedConnectionId(fixedActor: YidaSavedConnectionActor, targetRef: string): string {
  const bytes = createHash('sha256').update(JSON.stringify([
    'yida-initialized-connection-v1', fixedActor.tenantId, fixedActor.actorId, uuid(targetRef),
  ])).digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex', 0, 16)
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

export function createYidaSavedConnectionRuntime(dependencies: YidaSavedConnectionRuntimeDependencies) {
  if (!dependencies?.database || typeof dependencies.database.transaction !== 'function'
    || !dependencies.security || typeof dependencies.security.encrypt !== 'function'
    || typeof dependencies.security.decrypt !== 'function') fail('UNAVAILABLE')
  const transaction = dependencies.database.transaction.bind(dependencies.database) as YidaInitializationDatabase['transaction']
  const security = dependencies.security
  const readEnablement = dependencies.readEnablement ?? (() => 'false')
  const hasVerifiedConnection = dependencies.hasVerifiedConnection
  function enabled(): boolean {
    let value: unknown
    try { value = readEnablement() } catch { return false }
    return value === 'true'
  }
  function requireEnabled(): void { if (!enabled()) fail('DISABLED') }
  // Saving keeps customer credentials at rest: the same encryption-material refusals as the permanent seal.
  function requireEncryptionReady(): void {
    if (getEncryptionMaterialIssues(process.env).length + getYidaSealMaterialIssues(process.env).length !== 0) fail('ENCRYPTION_NOT_READY')
  }
  function requireVerified(operator: YidaSavedConnectionActor, app: string, material: YidaSavedConnectionMaterial,
    operation: 'save' | 'replace', commandId: string): void {
    let verified = false
    try { verified = hasVerifiedConnection?.(operator, { appType: app, material, operation, commandId }) === true } catch { verified = false }
    if (!verified) fail('VERIFY_REQUIRED')
  }
  async function run<T>(work: (trx: Queryable) => Promise<T>): Promise<T> {
    try { return await transaction(work) } catch (error) {
      if (isUniqueViolation(error)) fail('CONFLICT')
      closeError(error)
    }
  }
  async function insert(trx: Queryable, identity: YidaIdentity, connectionId: string,
    shown: string, app: string, organizationId: string | null, material: YidaSavedConnectionMaterial, importCommandId?: string) {
    const fixedActor = yidaFixedActor(identity)
    const taken = await trx.query(`SELECT connection_id FROM integration_yida_saved_connections
      WHERE tenant_id=$1 AND name=$2 AND status='active'`, [fixedActor.tenantId, shown])
    if (taken.rows.length !== 0) fail('CONFLICT')
    const sealed = await seal(security, { connectionId, tenantId: fixedActor.tenantId, appType: app, version: 1, material })
    const appHint = maskYidaSavedConnectionHint(material.appKey), executorHint = maskYidaSavedConnectionHint(material.userId)
    requireEnabled()
    const inserted = await trx.query(`INSERT INTO integration_yida_saved_connections
      (connection_id,tenant_id,created_by,updated_by,name,app_type,organization_id,app_key_hint,executor_hint,version,status,material_encrypted)
      VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,1,'active',$9) RETURNING ${COLUMNS}`,
    [connectionId, fixedActor.tenantId, fixedActor.actorId, shown, app, organizationId, appHint, executorHint, sealed])
    if (inserted.rows.length !== 1) fail('UNAVAILABLE')
    const saved = summary(inserted.rows[0] as Row, fixedActor.tenantId)
    if (saved.connectionId !== connectionId || saved.version !== 1 || saved.name !== shown || saved.appType !== app
      || (saved.organizationId ?? null) !== organizationId || saved.appKeyHint !== appHint || saved.executorHint !== executorHint) fail('UNAVAILABLE')
    // Only the one-time slot import has a command. The anchor shared by ordinary probes is not a save command.
    await appendYidaConfigAction(trx, identity, { action: 'create_connection', connectionId, resultVersion: saved.version,
      ...(importCommandId ? { commandId: importCommandId } : {}) })
    return saved
  }
  // #7250. The caller already holds the live actor, initialization, target and material locks.
  // A replay must still be the untouched active copy of that exact source. Never restore a revoked
  // connection, overwrite a replacement or claim an unrelated connection that happens to share a name.
  const saveFromInitializedInTransaction: YidaInitializedConnectionWriter = async (trx, identity, source) => {
    try {
      requireEnabled()
      requireEncryptionReady()
      const fixedActor = yidaFixedActor(identity)
      const connectionId = initializedConnectionId(fixedActor, source.targetRef)
      const shown = name(source.name), app = appType(source.appType)
      const organizationId = Object.hasOwn(source, 'organizationId') ? id(source.organizationId) : null
      const material = captureYidaSavedConnectionMaterial(source.material)
      const selected = await trx.query(`SELECT ${COLUMNS},created_by,material_encrypted FROM integration_yida_saved_connections
        WHERE connection_id=$1 AND tenant_id=$2 FOR UPDATE`, [connectionId, fixedActor.tenantId])
      if (!selected.rows.length) return await insert(trx, identity, connectionId, shown, app, organizationId, material, uuid(source.commandId))
      const row = selected.rows[0] as Row
      if (selected.rows.length !== 1 || row.created_by !== fixedActor.actorId || row.connection_id !== connectionId) fail('UNAVAILABLE')
      if (row.status !== 'active' || row.version !== 1 || row.name !== shown) fail('CONFLICT')
      const saved = summary(row, fixedActor.tenantId)
      if (saved.appType !== app || row.organization_id !== organizationId
        || saved.appKeyHint !== maskYidaSavedConnectionHint(material.appKey)
        || saved.executorHint !== maskYidaSavedConnectionHint(material.userId)) fail('UNAVAILABLE')
      const original = await unseal(security, row)
      if (original.appKey !== material.appKey || original.appSecret !== material.appSecret
        || original.systemToken !== material.systemToken || original.userId !== material.userId) fail('UNAVAILABLE')
      return saved
    } catch (error) {
      const code = ownErrors.get(error as object)
      if (code === 'CONFLICT' || isUniqueViolation(error)) throw new YidaInitializationError('CONFLICT')
      if (code === 'DISABLED' || code === 'ENCRYPTION_NOT_READY') throw new YidaInitializationError(code)
      throw new YidaInitializationError('UNAVAILABLE')
    }
  }
  return Object.freeze({
    enabled, saveFromInitializedInTransaction,
    async list(actorInput: unknown): Promise<Readonly<{ connections: readonly YidaSavedConnectionSummary[] }>> {
      const operator = captureActor(actorInput)
      requireEnabled()
      return run(async trx => {
        const { fixedActor } = await authorize(trx, operator)
        const rows = await trx.query(`SELECT ${COLUMNS} FROM integration_yida_saved_connections WHERE tenant_id=$1 AND status='active'
          ORDER BY name, connection_id LIMIT ${YIDA_SAVED_CONNECTION_LIST_LIMIT}`, [fixedActor.tenantId])
        return Object.freeze({ connections: Object.freeze(rows.rows.map(row => summary(row as Row, fixedActor.tenantId))) })
      })
    },
    async save(actorInput: unknown, supplied: unknown): Promise<YidaSavedConnectionSummary> {
      const operator = captureActor(actorInput)
      // organizationId is optional: absent = saved without one (NULL). A present value stays an id, so null, '',
      // padding or an over-long value is refused before any DB work.
      const input = record(supplied, ['name', 'appType', 'organizationId', 'material'], ['name', 'appType', 'material'])
      const shown = name(input.name), app = appType(input.appType)
      const organizationId = Object.hasOwn(input, 'organizationId') ? id(input.organizationId) : null
      const material = captureYidaSavedConnectionMaterial(input.material)
      requireEnabled()
      return run(async trx => {
        const { commandId, identity } = await authorize(trx, operator)
        requireVerified(operator, app, material, 'save', commandId)
        requireEncryptionReady()
        return insert(trx, identity, randomUUID(), shown, app, organizationId, material)
      })
    },
    /** 更换: new material for the SAME application, verified by a read-only test first; version + 1. */
    async replace(actorInput: unknown, connectionIdInput: unknown, supplied: unknown): Promise<YidaSavedConnectionSummary> {
      const operator = captureActor(actorInput), connectionId = uuid(connectionIdInput)
      const input = record(supplied, ['expectedVersion', 'material'])
      const expected = version(input.expectedVersion), material = captureYidaSavedConnectionMaterial(input.material)
      requireEnabled()
      return run(async trx => {
        const { commandId, identity, fixedActor } = await authorize(trx, operator)
        const selected = await trx.query(`SELECT ${COLUMNS} FROM integration_yida_saved_connections
          WHERE connection_id=$1 AND tenant_id=$2 FOR UPDATE`, [connectionId, fixedActor.tenantId])
        const row = selected.rows[0] as Row | undefined
        if (!row || row.status !== 'active') fail('NOT_FOUND')
        const current = summary(row, fixedActor.tenantId)
        if (current.version !== expected || current.version === MAX_VERSION) fail('CONFLICT')
        requireVerified(operator, current.appType, material, 'replace', commandId)
        requireEncryptionReady()
        const next = current.version + 1
        const sealed = await seal(security, { connectionId, tenantId: fixedActor.tenantId, appType: current.appType, version: next, material })
        const updated = await trx.query(`UPDATE integration_yida_saved_connections SET version=$3, material_encrypted=$4,
          app_key_hint=$5, executor_hint=$6, updated_by=$7 WHERE connection_id=$1 AND tenant_id=$2 AND version=$8 AND status='active'
          RETURNING ${COLUMNS}`, [connectionId, fixedActor.tenantId, next, sealed, maskYidaSavedConnectionHint(material.appKey),
          maskYidaSavedConnectionHint(material.userId), fixedActor.actorId, current.version])
        if (updated.rows.length !== 1) fail('CONFLICT')
        const result = summary(updated.rows[0] as Row, fixedActor.tenantId)
        if (result.version !== next || result.connectionId !== connectionId) fail('UNAVAILABLE')
        await appendYidaConfigAction(trx, identity, { action: 'replace_connection', connectionId, resultVersion: next })
        return result
      })
    },
    /** 撤销: the material is erased; the row stays as evidence and leaves the list. */
    async revoke(actorInput: unknown, connectionIdInput: unknown, supplied: unknown): Promise<Readonly<{ connectionId: string; revoked: true }>> {
      const operator = captureActor(actorInput), connectionId = uuid(connectionIdInput)
      const expected = version(record(supplied, ['expectedVersion']).expectedVersion)
      requireEnabled()
      return run(async trx => {
        const { identity, fixedActor } = await authorize(trx, operator)
        const selected = await trx.query(`SELECT ${COLUMNS} FROM integration_yida_saved_connections
          WHERE connection_id=$1 AND tenant_id=$2 FOR UPDATE`, [connectionId, fixedActor.tenantId])
        const row = selected.rows[0] as Row | undefined
        if (!row || row.status !== 'active') fail('NOT_FOUND')
        if (summary(row, fixedActor.tenantId).version !== expected) fail('CONFLICT')
        const updated = await trx.query(`UPDATE integration_yida_saved_connections SET status='revoked', material_encrypted=NULL,
          revoked_at=NOW(), updated_by=$3 WHERE connection_id=$1 AND tenant_id=$2 AND version=$4 AND status='active'
          RETURNING connection_id,status`, [connectionId, fixedActor.tenantId, fixedActor.actorId, expected])
        if (updated.rows.length !== 1 || (updated.rows[0] as Row).status !== 'revoked') fail('CONFLICT')
        await appendYidaConfigAction(trx, identity, { action: 'revoke_connection', connectionId, resultVersion: expected })
        return Object.freeze({ connectionId, revoked: true as const })
      })
    },
  })
}
