import { randomInt } from 'node:crypto'
import { types } from 'node:util'
import type { Request } from 'express'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { assertAutomationIntegrationActor, AutomationActorAuthorityError } from './automation-live-authority'
import { yidaInitializationErrorCode } from './yida-initialization-bootstrap'
import type { YidaTargetSummary } from './yida-initialization-runtime'
import {
  YIDA_SETUP_DRAFT_MAX_AGE_DAYS, YIDA_SETUP_DRAFT_MAX_MAPPING_ROWS, YidaSetupDraftError, yidaSetupDraftErrorCode,
  type YidaSetupDraftActor, type YidaSetupDraftRuntimeDependencies, type YidaSetupDraftSecurity,
} from './yida-setup-draft-runtime'
import type { YidaSheetSourceDependencies } from './yida-sheet-source'
import { assertYidaTargetSheetAccess } from './yida-target-settings'

// #7066. Editing a target after initialization is independent of the first form's setup
// and of delivery drafts. A sheet may have one new target and up to 16 registered ones.
const MAX_DRAFTS = 17
const MAX_BYTES = 56 * 1024 // Leave room for all 17 entries and metadata in the 1 MiB response.
const MAX_VERSION = 2147483647
const PURPOSE = 'yida-target-edit-draft'
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
type Row = Record<string, unknown>
function fail(code: 'INPUT' | 'DENIED' | 'DISABLED' | 'CONFLICT' | 'UNAVAILABLE' = 'INPUT'): never {
  throw new YidaSetupDraftError(code)
}

// Capture plain JSON data before the first await. Reject additional keys, accessors and sparse arrays.
function record(input: unknown, required: string[], optional: string[] = []): Row {
  if (!input || typeof input !== 'object' || types.isProxy(input) || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) || required.some(key => !Object.hasOwn(input, key))) fail()
  const result: Row = Object.create(null)
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || (!required.includes(key) && !optional.includes(key))) fail()
    const item = Object.getOwnPropertyDescriptor(input, key)
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) fail()
    result[key] = item.value
  }
  return result
}
function list<T>(value: unknown, capture: (entry: unknown) => T, limit = 64): readonly T[] {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
    || value.length > limit || Reflect.ownKeys(value).length !== value.length + 1) fail()
  return Object.freeze(Array.from({ length: value.length }, (_, index) => {
    const item = Object.getOwnPropertyDescriptor(value, index)
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) fail()
    return capture(item.value)
  }))
}
function line(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128 || /[\p{Cc}\p{Cs}]/u.test(value)) fail()
  return value
}
function id(value: unknown): string {
  const text = line(value)
  if (!text || text.trim() !== text || /\p{Cf}/u.test(text)) fail()
  return text
}
function optionalRef(value: unknown): string {
  if (typeof value !== 'string' || (value !== '' && !UUID.test(value))) fail()
  return value
}
function version(value: unknown, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > MAX_VERSION) fail()
  return value
}
// Half-written rules (e.g. no values selected yet) are valid drafts. Formal save validates the actual choices.
function selection(input: unknown) {
  const rule = record(input, ['mode'], ['values', 'entries'])
  if (rule.mode === 'fixed' && !Object.hasOwn(rule, 'entries')) {
    return Object.freeze({ mode: 'fixed' as const, values: list(rule.values, line) })
  }
  if (rule.mode !== 'map' || Object.hasOwn(rule, 'values')) fail()
  const entries = list(rule.entries, value => {
    const entry = record(value, ['from', 'values'])
    return Object.freeze({ from: line(entry.from), values: list(entry.values, line) })
  })
  return Object.freeze({ mode: 'map' as const, entries })
}
function mapping(input: unknown) {
  const row = record(input, ['source', 'target', 'fieldId', 'control', 'optionsText', 'yidaRequired'], ['selection'])
  const control = line(row.control)
  const choice = ['select', 'radio', 'multiSelect', 'checkbox'].includes(control)
  if (!choice && (!['text', 'number'].includes(control) || Object.hasOwn(row, 'selection'))) fail()
  if (typeof row.yidaRequired !== 'boolean' || typeof row.optionsText !== 'string'
    || row.optionsText.length > MAX_BYTES || /[\p{Cc}\p{Cs}]/u.test(row.optionsText.replace(/[\r\n\t]/gu, ''))) fail()
  return Object.freeze({ source: line(row.source), target: id(row.target), fieldId: line(row.fieldId),
    control, optionsText: row.optionsText, yidaRequired: row.yidaRequired,
    ...(Object.hasOwn(row, 'selection') ? { selection: selection(row.selection) } : {}) })
}

export function captureYidaTargetEditDraftContent(input: unknown) {
  const draft = record(input, ['name', 'viewId', 'enabled', 'reviewRef', 'connectionId', 'appType', 'formUuid',
    'rows', 'baseVersion', 'registeredTargetRef'])
  if (typeof draft.enabled !== 'boolean') fail()
  const captured = Object.freeze({
    name: line(draft.name), viewId: line(draft.viewId), enabled: draft.enabled, reviewRef: line(draft.reviewRef),
    connectionId: optionalRef(draft.connectionId), appType: line(draft.appType), formUuid: line(draft.formUuid),
    rows: list(draft.rows, mapping, YIDA_SETUP_DRAFT_MAX_MAPPING_ROWS), baseVersion: version(draft.baseVersion),
    registeredTargetRef: optionalRef(draft.registeredTargetRef),
  })
  if (Buffer.byteLength(JSON.stringify(captured)) > MAX_BYTES) fail()
  return captured
}
type Content = ReturnType<typeof captureYidaTargetEditDraftContent>

function action(input: unknown) {
  const raw = record(input, ['kind', 'sheetId'], ['targetRef', 'expectedVersion', 'draft'])
  const sheetId = id(raw.sheetId)
  if (raw.kind === 'list' && Object.keys(raw).length === 2) return { kind: 'list' as const, sheetId }
  const targetRef = optionalRef(raw.targetRef)
  if (raw.kind === 'discard' && !Object.hasOwn(raw, 'draft')) {
    return { kind: 'discard' as const, sheetId, targetRef, expectedVersion: version(raw.expectedVersion, 1) }
  }
  if (raw.kind !== 'save') fail()
  const draft = captureYidaTargetEditDraftContent(raw.draft)
  // Keep a successful registration under the original "new" key until settings have been saved.
  if (targetRef ? draft.registeredTargetRef !== '' : draft.baseVersion !== 0) fail()
  return { kind: 'save' as const, sheetId, targetRef, expectedVersion: version(raw.expectedVersion), draft }
}
type Binding = { tenantId: string; ownerId: string; sheetId: string; targetRef: string; version: number }
function ciphertext(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('enc:') || value.length <= 4 || value.length > 1048576) fail('UNAVAILABLE')
  return value
}
async function unseal(security: YidaSetupDraftSecurity, binding: Binding, encrypted: unknown): Promise<Content> {
  try {
    const plaintext = await security.decrypt(ciphertext(encrypted))
    if (typeof plaintext !== 'string' || plaintext.length > 1048576) fail('UNAVAILABLE')
    const envelope = record(JSON.parse(plaintext), ['purpose', 'schemaVersion', ...Object.keys(binding), 'content'])
    if (envelope.purpose !== PURPOSE || envelope.schemaVersion !== 1
      || Object.entries(binding).some(([key, value]) => envelope[key] !== value)) fail('UNAVAILABLE')
    return captureYidaTargetEditDraftContent(envelope.content)
  } catch { fail('UNAVAILABLE') }
}

async function authorize(trx: Queryable, req: Request, actor: YidaSetupDraftActor,
  sheet: YidaSheetSourceDependencies, sheetId: string) {
  try { await assertAutomationIntegrationActor(trx, actor) }
  catch (error) {
    if (error && typeof error === 'object' && !types.isProxy(error)
      && Object.getPrototypeOf(error) === AutomationActorAuthorityError.prototype
      && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'AUTOMATION_ACTOR_AUTHORITY_DENIED') fail('DENIED')
    fail('UNAVAILABLE')
  }
  const anchor = await trx.query(`SELECT a.command_id FROM integration_yida_initialization_anchor a
    JOIN integration_yida_initializations i ON i.slot=a.slot AND i.command_id=a.command_id
    WHERE a.slot=1 AND a.tenant_id=$1 AND a.owner_id=$2 AND a.workspace_id IS NULL`, [actor.tenantId, actor.actorId])
  if (anchor.rows.length !== 1) fail('DENIED')
  try { await assertYidaTargetSheetAccess(req, actor, sheet, sheetId) }
  catch (error) { fail(yidaInitializationErrorCode(error) === 'YIDA_INITIALIZATION_DENIED' ? 'DENIED' : 'UNAVAILABLE') }
}

export function createYidaTargetEditDraftRuntime(deps: YidaSetupDraftRuntimeDependencies) {
  if (typeof deps?.database?.transaction !== 'function' || typeof deps?.security?.encrypt !== 'function'
    || typeof deps.security.decrypt !== 'function') fail('UNAVAILABLE')
  const { database, security, now = Date.now } = deps
  function enabled() {
    try { return deps.readEnablement?.() === 'true' } catch { return false }
  }
  return Object.freeze({
    enabled,
    async execute(req: Request, caller: YidaSetupDraftActor, sheet: YidaSheetSourceDependencies,
      targets: readonly YidaTargetSummary[], input: unknown, signal: AbortSignal) {
      function check() {
        if (!enabled()) fail('DISABLED')
        if (signal.aborted) fail('UNAVAILABLE')
      }
      try {
        check()
        const raw = record(caller, ['actorId', 'tenantId', 'workspaceId'])
        if (raw.workspaceId !== null) fail()
        const actor = Object.freeze({ actorId: id(raw.actorId), tenantId: id(raw.tenantId), workspaceId: null })
        const task = action(input)
        const scope = [actor.tenantId, actor.actorId, task.sheetId]
        const binding = { tenantId: actor.tenantId, ownerId: actor.actorId, sheetId: task.sheetId }
        return await database.transaction(async trx => {
          await authorize(trx, req, actor, sheet, task.sheetId)
          check()
          await trx.query(`DELETE FROM integration_yida_target_edit_drafts WHERE tenant_id=$1
            AND updated_at < to_timestamp($2::double precision / 1000)`, [actor.tenantId, now() - YIDA_SETUP_DRAFT_MAX_AGE_DAYS * 86400000])
          if (task.kind === 'list') {
            const selected = await trx.query(`SELECT target_ref, version, payload_encrypted FROM integration_yida_target_edit_drafts
              WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 ORDER BY target_ref LIMIT $4`, [...scope, MAX_DRAFTS + 1])
            if (selected.rows.length > MAX_DRAFTS) fail('UNAVAILABLE')
            const drafts: { targetRef: string; version: number; draft: Content }[] = []
            for (const row of selected.rows) {
              const targetRef = optionalRef(row.target_ref)
              const current = version(row.version, 1)
              const draft = await unseal(security, { ...binding, targetRef, version: current }, row.payload_encrypted)
              drafts.push({ targetRef, version: current, draft })
            }
            // Check the sheet's connections in one read. Never load credentials, even for active connections.
            const ids = drafts.map(item => item.draft.connectionId).filter(Boolean)
            const active = ids.length ? await trx.query(`SELECT connection_id FROM integration_yida_saved_connections
              WHERE connection_id=ANY($1::text[]) AND tenant_id=$2 AND status='active'`, [ids, actor.tenantId]) : null
            const allowed = new Set(active?.rows.map(row => row.connection_id))
            check()
            return { drafts: drafts.map(item => {
              const { draft } = item
              const connectionRevoked = draft.connectionId !== '' && !allowed.has(draft.connectionId)
              return { ...item, connectionRevoked, draft: connectionRevoked ? { ...draft, connectionId: '' } : draft }
            }) }
          }
          const key = [...scope, task.targetRef]
          if (task.kind === 'discard') {
            const deleted = await trx.query(`DELETE FROM integration_yida_target_edit_drafts
              WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 AND target_ref=$4 AND version=$5
              RETURNING version`, [...key, task.expectedVersion])
            if (deleted.rows.length !== 1) fail('CONFLICT')
            check()
            return { discarded: true as const }
          }
          const ref = task.targetRef || task.draft.registeredTargetRef
          if (ref && !targets.some(target => target.targetRef === ref)) fail('CONFLICT')
          if (task.expectedVersion === MAX_VERSION) fail('CONFLICT')
          // A discarded key can be recreated while an old window still holds its version.
          // Avoid low legacy counters and leave at least 2^30 increments in the INTEGER column.
          const next = task.expectedVersion === 0 ? randomInt(2 ** 20, 2 ** 30) : task.expectedVersion + 1
          const sealed = ciphertext(await security.encrypt(JSON.stringify({ purpose: PURPOSE, schemaVersion: 1,
            ...binding, targetRef: task.targetRef, version: next, content: task.draft })))
          const result = task.expectedVersion === 0
            ? await trx.query(`INSERT INTO integration_yida_target_edit_drafts (tenant_id,owner_id,sheet_id,target_ref,version,payload_encrypted)
              VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING version`, [...key, next, sealed])
            : await trx.query(`UPDATE integration_yida_target_edit_drafts SET version=version+1,payload_encrypted=$5,updated_at=NOW()
              WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 AND target_ref=$4 AND version=$6
              RETURNING version`, [...key, sealed, task.expectedVersion])
          if (result.rows.length !== 1) fail('CONFLICT')
          if (result.rows[0].version !== next) fail('UNAVAILABLE')
          check()
          return { version: next }
        })
      } catch (error) {
        if (yidaSetupDraftErrorCode(error)) throw error
        fail('UNAVAILABLE')
      }
    },
  })
}
export type YidaTargetEditDraftRuntime = ReturnType<typeof createYidaTargetEditDraftRuntime>
