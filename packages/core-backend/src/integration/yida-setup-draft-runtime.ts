import { randomInt } from 'node:crypto'
import { types } from 'node:util'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { assertAutomationIntegrationActor, AutomationActorAuthorityError } from './automation-live-authority'
import type { YidaInitializationDatabase } from './yida-initialization-bootstrap'

// YiDa setup drafts (issue #7066, 「填写过程中刷新后继续」). The 宜搭表单配置 panel autosaves what the admin has typed so
// far — form ids, the chosen saved connection's id, the field mapping, the preview rows, the allocation and the review
// reference — and a refresh (F5) offers to continue it. Every value is optional: a draft may be saved before any test
// or mapping.
//
// Isolation: one draft per (tenant, admin, target form), the target form being the slot's initialization command. Every
// call re-proves the same authority as 测试连接 (live integration admin + the slot-1 anchor's owner and tenant) inside
// its own transaction, so another account, another tenant or an admin who lost the permission reads nothing.
//
// What is never here: credential material (the closed payload has no such key), tokens, test outcomes, the field list,
// the preview result, the acknowledgement. A saved connection is referenced by id only and dropped on read when it is
// not an active connection of this tenant. A draft grants nothing: restoring it never occupies a slot, attests,
// authorizes a send or writes to YiDa; the panel re-runs the test, the field read and the preview.
//
// The payload is encrypted with the host security service, bound to tenant/owner/command/version. No network. A slot
// that is already saved and enabled has no draft: the read deletes it. Default OFF: INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED
// (exact 'true'), read before any DB work.
export type YidaSetupDraftActor = Readonly<{ actorId: string; tenantId: string; workspaceId: null }>
export type YidaSetupDraftMappingRow = Readonly<{ source: string; target: string; control: string; optionsText: string; yidaRequired: boolean }>
export type YidaSetupDraftContent = Readonly<{
  /** R-107 revision: the organization is optional; a draft may carry '' (typed nothing) or no key at all. */
  appType: string; formUuid: string; organizationId?: string; connectionId: string
  mappingRows: readonly YidaSetupDraftMappingRow[]
  rowsText: string; allocationMode: 'original' | 'equal_integer' | 'equal_decimal_exact'; allocationProjectsText: string
  reviewRef: string
}>
export type YidaSetupDraftView = Readonly<{
  commandId: string
  draft: Readonly<{ version: number; updatedAt: string; connectionDropped: boolean; content: YidaSetupDraftContent }> | null
}>
export type YidaSetupDraftSaved = Readonly<{ commandId: string; version: number; updatedAt: string }>
export type YidaSetupDraftSecurity = { encrypt(value: string): Promise<string>; decrypt(value: string): Promise<string> }
export type YidaSetupDraftRuntimeDependencies = {
  database: YidaInitializationDatabase
  security: YidaSetupDraftSecurity
  readEnablement?: () => unknown
  now?: () => number
}
type Code = 'INPUT' | 'DISABLED' | 'DENIED' | 'CONFLICT' | 'UNAVAILABLE'
const CODES = new Set<unknown>(['INPUT', 'DISABLED', 'DENIED', 'CONFLICT', 'UNAVAILABLE'])
const ownErrors = new WeakMap<object, Code>()
export class YidaSetupDraftError extends Error {
  readonly code: string
  constructor(code: unknown) {
    const fixed = (CODES.has(code) ? code : 'UNAVAILABLE') as Code
    super(`YIDA_SETUP_DRAFT_${fixed}`)
    this.name = 'YidaSetupDraftError'
    this.code = this.message
    ownErrors.set(this, fixed)
  }
}
export function yidaSetupDraftErrorCode(error: unknown): string | undefined {
  const code = ownErrors.get(error as object)
  return code === undefined ? undefined : `YIDA_SETUP_DRAFT_${code}`
}
function fail(code: Code): never { throw new YidaSetupDraftError(code) }
function closeError(error: unknown): never { fail(ownErrors.get(error as object) ?? 'UNAVAILABLE') }

type Row = Record<string, unknown>
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const PURPOSE = 'yida-setup-draft'
const MAX_VERSION = 2147483647
/** A draft nobody touched for this long is deleted on the next read or write of the same tenant. */
export const YIDA_SETUP_DRAFT_MAX_AGE_DAYS = 30
export const YIDA_SETUP_DRAFT_MAX_MAPPING_ROWS = 64
export const YIDA_SETUP_DRAFT_MAX_PAYLOAD_BYTES = 384 * 1024
const ALLOCATION_MODES = ['original', 'equal_integer', 'equal_decimal_exact'] as const
const CONTENT_KEYS = ['appType', 'formUuid', 'organizationId', 'connectionId', 'mappingRows', 'rowsText', 'allocationMode',
  'allocationProjectsText', 'reviewRef'] as const
// Still a closed set (any other key is refused); only organizationId may be absent (R-107 revision, optional organization).
const REQUIRED_CONTENT_KEYS = CONTENT_KEYS.filter(key => key !== 'organizationId')
const ROW_KEYS = ['source', 'target', 'control', 'optionsText', 'yidaRequired'] as const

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
function version(value: unknown, minimum = 1): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > MAX_VERSION) fail('INPUT')
  return value as number
}
// What is being typed: any text, possibly empty or half-finished, but one line, bounded and without control or invisible
// format characters (a pasted line break is still there while typing: CR/LF/TAB are allowed in multi-line text only).
function line(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || Array.from(value).length > maximum || /[\p{Cc}\p{Cs}]/u.test(value)) fail('INPUT')
  return value
}
function text(value: unknown, maximumBytes: number): string {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > maximumBytes
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/u.test(value)) fail('INPUT')
  return value
}
/** The closed draft payload. There is no key that could carry appKey, appSecret, systemToken, userId or a token. */
export function captureYidaSetupDraftContent(value: unknown): YidaSetupDraftContent {
  const content = record(value, CONTENT_KEYS, REQUIRED_CONTENT_KEYS)
  const connectionId = content.connectionId === '' ? '' : uuid(content.connectionId)
  if (!Array.isArray(content.mappingRows) || types.isProxy(content.mappingRows)
    || content.mappingRows.length > YIDA_SETUP_DRAFT_MAX_MAPPING_ROWS) fail('INPUT')
  const mappingRows = content.mappingRows.map(entry => {
    const row = record(entry, ROW_KEYS)
    if (typeof row.control !== 'string' || !/^(?:[a-z][a-z_]{0,31}|multiSelect)$/u.test(row.control) || typeof row.yidaRequired !== 'boolean') fail('INPUT')
    return Object.freeze({ source: line(row.source, 64), target: line(row.target, 128), control: row.control,
      optionsText: text(row.optionsText, 8 * 1024), yidaRequired: row.yidaRequired })
  })
  if (!ALLOCATION_MODES.includes(content.allocationMode as typeof ALLOCATION_MODES[number])) fail('INPUT')
  const captured: YidaSetupDraftContent = Object.freeze({
    appType: line(content.appType, 128), formUuid: line(content.formUuid, 128),
    ...(Object.hasOwn(content, 'organizationId') ? { organizationId: line(content.organizationId, 128) } : {}),
    connectionId, mappingRows: Object.freeze(mappingRows), rowsText: text(content.rowsText, 128 * 1024),
    allocationMode: content.allocationMode as YidaSetupDraftContent['allocationMode'],
    allocationProjectsText: text(content.allocationProjectsText, 64 * 1024), reviewRef: line(content.reviewRef, 128),
  })
  if (Buffer.byteLength(JSON.stringify(captured), 'utf8') > YIDA_SETUP_DRAFT_MAX_PAYLOAD_BYTES) fail('INPUT')
  return captured
}

type Binding = { tenantId: string; ownerId: string; commandId: string; version: number }
async function seal(security: YidaSetupDraftSecurity, binding: Binding, content: YidaSetupDraftContent): Promise<string> {
  const sealed = await security.encrypt(JSON.stringify({ purpose: PURPOSE, schemaVersion: 1, ...binding, content }))
  if (typeof sealed !== 'string' || !sealed.startsWith('enc:') || sealed.length <= 4 || sealed.length > 1048576) fail('UNAVAILABLE')
  return sealed
}
async function unseal(security: YidaSetupDraftSecurity, row: Row): Promise<YidaSetupDraftContent> {
  // The host decrypt passes non-enc text through; this store accepts its own envelope only.
  const sealed = row.payload_encrypted
  if (typeof sealed !== 'string' || !sealed.startsWith('enc:') || sealed.length <= 4 || sealed.length > 1048576) fail('UNAVAILABLE')
  let envelope: Row
  try {
    const plaintext = await security.decrypt(sealed)
    if (typeof plaintext !== 'string' || plaintext.length > 1048576) fail('UNAVAILABLE')
    envelope = record(JSON.parse(plaintext), ['purpose', 'schemaVersion', 'tenantId', 'ownerId', 'commandId', 'version', 'content'])
  } catch { fail('UNAVAILABLE') }
  if (envelope.purpose !== PURPOSE || envelope.schemaVersion !== 1 || envelope.tenantId !== row.tenant_id
    || envelope.ownerId !== row.owner_id || envelope.commandId !== row.command_id || envelope.version !== row.version) fail('UNAVAILABLE')
  try { return captureYidaSetupDraftContent(envelope.content) } catch { fail('UNAVAILABLE') }
}
function timestamp(value: unknown): string {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) fail('UNAVAILABLE')
  return date.toISOString()
}

/** Live integration admin + the slot-1 anchor's owner and tenant (the 测试连接 authority); returns the target command. */
async function authorize(trx: Queryable, actor: YidaSetupDraftActor): Promise<{ commandId: string; initialized: boolean }> {
  try { await assertAutomationIntegrationActor(trx, actor) }
  catch (error) {
    if (error && typeof error === 'object' && !types.isProxy(error)
      && Object.getPrototypeOf(error) === AutomationActorAuthorityError.prototype
      && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'AUTOMATION_ACTOR_AUTHORITY_DENIED') fail('DENIED')
    fail('UNAVAILABLE')
  }
  const anchors = await trx.query('SELECT slot,command_id,owner_id,tenant_id,workspace_id FROM integration_yida_initialization_anchor WHERE slot=1')
  const anchor = anchors.rows[0] as Row | undefined
  if (anchors.rows.length !== 1 || !anchor || anchor.slot !== 1 || anchor.workspace_id !== null) fail('UNAVAILABLE')
  if (anchor.owner_id !== actor.actorId || anchor.tenant_id !== actor.tenantId) fail('DENIED')
  let commandId: string
  try { commandId = uuid(anchor.command_id) } catch { fail('UNAVAILABLE') }
  const done = await trx.query('SELECT command_id FROM integration_yida_initializations WHERE slot=1')
  if (done.rows.length > 1 || (done.rows.length === 1 && done.rows[0].command_id !== commandId)) fail('UNAVAILABLE')
  return { commandId, initialized: done.rows.length === 1 }
}
function captureActor(value: unknown): YidaSetupDraftActor {
  const row = record(value, ['actorId', 'tenantId', 'workspaceId'])
  if (row.workspaceId !== null) fail('INPUT')
  return Object.freeze({ actorId: id(row.actorId), tenantId: id(row.tenantId), workspaceId: null })
}
async function lockedVersion(trx: Queryable, actor: YidaSetupDraftActor, commandId: string): Promise<number> {
  const selected = await trx.query(`SELECT version FROM integration_yida_setup_drafts
    WHERE tenant_id=$1 AND owner_id=$2 AND command_id=$3 FOR UPDATE`, [actor.tenantId, actor.actorId, commandId])
  return selected.rows.length === 0 ? 0 : version(selected.rows[0].version)
}

export function createYidaSetupDraftRuntime(dependencies: YidaSetupDraftRuntimeDependencies) {
  if (!dependencies?.database || typeof dependencies.database.transaction !== 'function'
    || !dependencies.security || typeof dependencies.security.encrypt !== 'function'
    || typeof dependencies.security.decrypt !== 'function') fail('UNAVAILABLE')
  const transaction = dependencies.database.transaction.bind(dependencies.database) as YidaInitializationDatabase['transaction']
  const security = dependencies.security
  const readEnablement = dependencies.readEnablement ?? (() => 'false')
  const now = dependencies.now ?? Date.now
  function enabled(): boolean {
    let value: unknown
    try { value = readEnablement() } catch { return false }
    return value === 'true'
  }
  function requireEnabled(): void { if (!enabled()) fail('DISABLED') }
  async function run<T>(work: (trx: Queryable) => Promise<T>): Promise<T> {
    try { return await transaction(work) } catch (error) { closeError(error) }
  }
  // Housekeeping inside the authorized transaction: this admin's drafts of a command that is no longer the slot's (the
  // anchor moved on) or of a slot that is now saved and enabled, and any draft of the tenant older than the age limit.
  async function sweep(trx: Queryable, actor: YidaSetupDraftActor, slot: { commandId: string; initialized: boolean }): Promise<void> {
    await trx.query(`DELETE FROM integration_yida_setup_drafts WHERE tenant_id=$1 AND owner_id=$2 AND (command_id<>$3 OR $4::boolean)`,
      [actor.tenantId, actor.actorId, slot.commandId, slot.initialized])
    await trx.query(`DELETE FROM integration_yida_setup_drafts WHERE tenant_id=$1 AND updated_at < to_timestamp($2::double precision / 1000)`,
      [actor.tenantId, now() - YIDA_SETUP_DRAFT_MAX_AGE_DAYS * 86400000])
  }
  return Object.freeze({
    enabled,
    /** The admin's draft for the slot's current target form, or null (none, saved and enabled, or aged out). */
    async read(actorInput: unknown): Promise<YidaSetupDraftView> {
      const actor = captureActor(actorInput)
      requireEnabled()
      return run(async trx => {
        const slot = await authorize(trx, actor)
        await sweep(trx, actor, slot)
        if (slot.initialized) return Object.freeze({ commandId: slot.commandId, draft: null })
        const selected = await trx.query(`SELECT tenant_id,owner_id,command_id,version,payload_encrypted,updated_at
          FROM integration_yida_setup_drafts WHERE tenant_id=$1 AND owner_id=$2 AND command_id=$3`, [actor.tenantId, actor.actorId, slot.commandId])
        if (selected.rows.length === 0) return Object.freeze({ commandId: slot.commandId, draft: null })
        const row = selected.rows[0] as Row
        if (selected.rows.length !== 1 || row.tenant_id !== actor.tenantId || row.owner_id !== actor.actorId
          || row.command_id !== slot.commandId) fail('UNAVAILABLE')
        let content = await unseal(security, row)
        // Only a connection this tenant may still use is restored; otherwise the panel asks for the credentials again.
        let connectionDropped = false
        if (content.connectionId !== '') {
          const active = await trx.query(`SELECT connection_id FROM integration_yida_saved_connections
            WHERE connection_id=$1 AND tenant_id=$2 AND status='active'`, [content.connectionId, actor.tenantId])
          if (active.rows.length !== 1) { connectionDropped = true; content = Object.freeze({ ...content, connectionId: '' }) }
        }
        return Object.freeze({ commandId: slot.commandId, draft: Object.freeze({ version: version(row.version),
          updatedAt: timestamp(row.updated_at), connectionDropped, content }) })
      })
    },
    /** Autosave. expectedVersion 0 creates; otherwise it must be the stored version (another window → CONFLICT). */
    async write(actorInput: unknown, supplied: unknown): Promise<YidaSetupDraftSaved> {
      const actor = captureActor(actorInput)
      const input = record(supplied, ['commandId', 'expectedVersion', 'content'])
      const commandId = uuid(input.commandId), expected = version(input.expectedVersion, 0)
      const content = captureYidaSetupDraftContent(input.content)
      requireEnabled()
      return run(async trx => {
        const slot = await authorize(trx, actor)
        // A draft belongs to the slot's current, not yet saved target; a saved slot keeps no draft.
        if (slot.commandId !== commandId || slot.initialized) fail('CONFLICT')
        await sweep(trx, actor, slot)
        const current = await lockedVersion(trx, actor, commandId)
        if (current !== expected || current === MAX_VERSION) fail('CONFLICT')
        // Randomize each creation after discard/expiry, avoiding low legacy versions and leaving room for increments.
        const next = current === 0 ? randomInt(1_000_000, MAX_VERSION - 1_000_000) : current + 1
        const sealed = await seal(security, { tenantId: actor.tenantId, ownerId: actor.actorId, commandId, version: next }, content)
        const written = current === 0
          ? await trx.query(`INSERT INTO integration_yida_setup_drafts (tenant_id,owner_id,command_id,version,payload_encrypted)
              VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING version,updated_at`, [actor.tenantId, actor.actorId, commandId, next, sealed])
          : await trx.query(`UPDATE integration_yida_setup_drafts SET version=$4, payload_encrypted=$5, updated_at=NOW()
              WHERE tenant_id=$1 AND owner_id=$2 AND command_id=$3 AND version=$6 RETURNING version,updated_at`,
            [actor.tenantId, actor.actorId, commandId, next, sealed, current])
        if (written.rows.length !== 1) fail('CONFLICT')
        const row = written.rows[0] as Row
        if (row.version !== next) fail('UNAVAILABLE')
        return Object.freeze({ commandId, version: next, updatedAt: timestamp(row.updated_at) })
      })
    },
    /** A versionless request is only valid for cleanup after the server confirms 保存启用. */
    async discard(actorInput: unknown, supplied: unknown): Promise<Readonly<{ commandId: string; discarded: true }>> {
      const actor = captureActor(actorInput)
      const input = record(supplied, ['commandId', 'expectedVersion'], ['commandId'])
      const commandId = uuid(input.commandId)
      const expected = Object.hasOwn(input, 'expectedVersion') ? version(input.expectedVersion) : undefined
      requireEnabled()
      return run(async trx => {
        const slot = await authorize(trx, actor)
        if (slot.commandId !== commandId) fail('CONFLICT')
        if (expected === undefined && !slot.initialized) fail('INPUT')
        const current = await lockedVersion(trx, actor, commandId)
        if (current !== 0) {
          if (expected !== undefined && expected !== current) fail('CONFLICT')
          const deleted = await trx.query('DELETE FROM integration_yida_setup_drafts WHERE tenant_id=$1 AND owner_id=$2 AND command_id=$3 AND version=$4',
            [actor.tenantId, actor.actorId, commandId, current])
          if (deleted.rowCount !== 1) fail('CONFLICT')
        }
        return Object.freeze({ commandId, discarded: true as const })
      })
    },
  })
}
