import { types } from 'node:util'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { appendYidaConfigAction } from './yida-config-actions'
import { YidaInitializationError } from './yida-initialization-bootstrap'
import type { YidaTargetSummary } from './yida-initialization-runtime'
import type { YidaIdentity } from './yida-owner-identity'
import {
  YIDA_SETUP_DRAFT_MAX_AGE_DAYS, YIDA_SETUP_DRAFT_MAX_MAPPING_ROWS, YidaSetupDraftError, type YidaSetupDraftSecurity,
} from './yida-setup-draft-runtime'

// The editor lists all 16 possible targets and one pending registration in a single 1 MiB response.
const MAX_DRAFTS = 17
const MAX_BYTES = 56 * 1024
const MAX_VERSION = 2147483647
const PURPOSE = 'yida-target-edit-draft'
type Row = Record<string, unknown>
function fail(code: 'INPUT' | 'CONFLICT' | 'UNAVAILABLE' = 'INPUT'): never {
  throw new YidaSetupDraftError(code)
}
function refresh(): never { throw new YidaInitializationError('DRAFT_CHANGED') }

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
function list<T>(value: unknown, capture: (entry: unknown) => T, limit = 64) {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
    || value.length > limit || Reflect.ownKeys(value).length !== value.length + 1) fail()
  return Array.from({ length: value.length }, (_, index) => {
    const item = Object.getOwnPropertyDescriptor(value, index)
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) fail()
    return capture(item.value)
  })
}
function line(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128 || /[\p{Cc}\p{Cs}]/u.test(value)) fail()
  return value
}
function optionalRef(value: unknown): string {
  if (typeof value !== 'string' || (value !== '' && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value))) fail()
  return value
}
function version(value: unknown, min = 0) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > MAX_VERSION) fail()
  return value
}

// Incomplete choices are editable. The normal settings save still validates the selected values.
function selection(input: unknown) {
  const rule = record(input, ['mode'], ['values', 'entries'])
  if (rule.mode === 'raw' && Object.keys(rule).length === 1) return { mode: 'raw' as const }
  if (rule.mode === 'fixed' && !Object.hasOwn(rule, 'entries')) return { mode: 'fixed' as const, values: list(rule.values, line) }
  if (rule.mode !== 'map' || Object.hasOwn(rule, 'values')) fail()
  const entries = list(rule.entries, item => {
    const entry = record(item, ['from', 'values'])
    return { from: line(entry.from), values: list(entry.values, line) }
  })
  return { mode: 'map' as const, entries }
}
function mapping(input: unknown) {
  const row = record(input, ['source', 'target', 'fieldId', 'control', 'optionsText', 'yidaRequired'], ['selection', 'optionsEdited'])
  const control = line(row.control)
  const choice = ['select', 'radio', 'multiSelect', 'checkbox'].includes(control)
  if (!choice && (!['text', 'number'].includes(control) || Object.hasOwn(row, 'selection'))) fail()
  if (Object.hasOwn(row, 'optionsEdited') && (!choice || row.optionsEdited !== true)) fail()
  if (!line(row.target) || typeof row.yidaRequired !== 'boolean' || typeof row.optionsText !== 'string'
    || row.optionsText.length > MAX_BYTES || /[\p{Cc}\p{Cs}]/u.test(row.optionsText.replace(/[\r\n\t]/gu, ''))) fail()
  return { source: line(row.source), target: line(row.target), fieldId: line(row.fieldId), control,
    optionsText: row.optionsText, yidaRequired: row.yidaRequired,
    ...(row.optionsEdited ? { optionsEdited: true as const } : {}),
    ...(Object.hasOwn(row, 'selection') ? { selection: selection(row.selection) } : {}) }
}
export function captureYidaTargetEditDraftContent(input: unknown) {
  const draft = record(input, ['name', 'viewId', 'enabled', 'reviewRef', 'connectionId', 'appType', 'formUuid', 'rows', 'baseVersion'])
  if (typeof draft.enabled !== 'boolean') fail()
  const content = {
    name: line(draft.name), viewId: line(draft.viewId), enabled: draft.enabled, reviewRef: line(draft.reviewRef),
    connectionId: optionalRef(draft.connectionId), appType: line(draft.appType), formUuid: line(draft.formUuid),
    rows: list(draft.rows, mapping, YIDA_SETUP_DRAFT_MAX_MAPPING_ROWS), baseVersion: version(draft.baseVersion),
  }
  if (Buffer.byteLength(JSON.stringify(content)) > MAX_BYTES) fail()
  return content
}
type Content = ReturnType<typeof captureYidaTargetEditDraftContent>

export function captureYidaEditAction(input: unknown) {
  const raw = record(input, ['kind', 'sheetId'], ['targetRef', 'expectedVersion', 'draft', 'registrationId'])
  if (raw.kind === 'list' && Object.keys(raw).length === 2) return { kind: 'list' as const }
  if (raw.kind !== 'save' && raw.kind !== 'discard') fail()
  if (raw.expectedVersion == null || raw.registrationId == null) refresh()
  const registrationId = line(raw.registrationId)
  if (!registrationId) fail()
  const targetRef = optionalRef(raw.targetRef)
  if (raw.kind === 'discard') {
    if (Object.hasOwn(raw, 'draft')) fail()
    return { kind: 'discard' as const, registrationId, targetRef, expectedVersion: version(raw.expectedVersion, 1) }
  }
  if (raw.draft && typeof raw.draft === 'object' && !types.isProxy(raw.draft) && !Array.isArray(raw.draft)
    && (Object.getOwnPropertyDescriptor(raw.draft, 'baseVersion')?.value == null || Object.hasOwn(raw.draft, 'registeredTargetRef'))) refresh()
  const draft = captureYidaTargetEditDraftContent(raw.draft)
  if (!targetRef && draft.baseVersion !== 0) fail()
  return { kind: 'save' as const, registrationId, targetRef, expectedVersion: version(raw.expectedVersion), draft }
}
type Binding = { tenantId: string; ownerId: string; sheetId: string; registrationId: string; targetRef: string; version: number }

// A project number can be reused. Only a list may observe a new registration.
async function lockRegistration(trx: Queryable, tenantId: string, sheetId: string, observed: string | null) {
  const { rows } = await trx.query(`SELECT id FROM public.integration_stock_prep_project_target
    WHERE tenant_id=$1 AND sheet_id=$2 AND status='active' FOR SHARE`, [tenantId, sheetId])
  const id = rows[0]?.id
  if (rows.length !== 1 || typeof id !== 'string' || !id || (observed !== null && observed !== id)) refresh()
  return id
}
function ciphertext(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('enc:') || value.length <= 4 || value.length > 1048576) fail('UNAVAILABLE')
  return value
}
async function seal(security: YidaSetupDraftSecurity, binding: Binding, content: Content) {
  return ciphertext(await security.encrypt(JSON.stringify({ purpose: PURPOSE, schemaVersion: 1, ...binding, content })))
}
async function unseal(security: YidaSetupDraftSecurity, binding: Binding, encrypted: unknown): Promise<Content> {
  try {
    const text = await security.decrypt(ciphertext(encrypted))
    if (typeof text !== 'string' || text.length > 1048576) fail('UNAVAILABLE')
    const envelope = record(JSON.parse(text), ['purpose', 'schemaVersion', ...Object.keys(binding), 'content'])
    if (envelope.purpose !== PURPOSE || envelope.schemaVersion !== 1
      || Object.entries(binding).some(([key, value]) => envelope[key] !== value)) fail('UNAVAILABLE')
    return captureYidaTargetEditDraftContent(envelope.content)
  } catch { fail('UNAVAILABLE') }
}

// All callers hold the operator and slot locks, even for a currently absent draft.
async function locked(trx: Queryable, key: string[]) {
  const { rows } = await trx.query(`SELECT version,payload_encrypted,
      updated_at < clock_timestamp() - $5 * INTERVAL '1 day' AS expired
    FROM public.integration_yida_target_edit_drafts
    WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 AND COALESCE(target_ref,'')=$4 FOR UPDATE`,
  [...key, YIDA_SETUP_DRAFT_MAX_AGE_DAYS])
  if (rows.length > 1) fail('UNAVAILABLE')
  if (rows[0]?.expired) refresh()
  return rows[0]
}
async function remove(trx: Queryable, key: string[], expected: number) {
  const deleted = await trx.query(`DELETE FROM public.integration_yida_target_edit_drafts
    WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 AND COALESCE(target_ref,'')=$4 AND version=$5
    RETURNING version`, [...key, expected])
  if (deleted.rows.length !== 1 || deleted.rows[0].version !== expected) refresh()
}

export async function editYidaTargetDraft(trx: Queryable, security: YidaSetupDraftSecurity, identity: YidaIdentity,
  sheetId: string, targets: readonly YidaTargetSummary[], task: ReturnType<typeof captureYidaEditAction>) {
  const { tenantId, fixedOwnerId: ownerId } = identity
  const scope = [tenantId, ownerId, sheetId]
  const registrationId = await lockRegistration(trx, tenantId, sheetId, task.kind === 'list' ? null : task.registrationId)
  const binding = { tenantId, ownerId, sheetId, registrationId }
  await trx.query(`DELETE FROM public.integration_yida_target_edit_drafts
    WHERE tenant_id=$1 AND updated_at < clock_timestamp() - $2 * INTERVAL '1 day'`, [tenantId, YIDA_SETUP_DRAFT_MAX_AGE_DAYS])
  if (task.kind === 'list') {
    const { rows } = await trx.query(`SELECT COALESCE(target_ref,'') AS target_ref,version,payload_encrypted
      FROM public.integration_yida_target_edit_drafts WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3
      ORDER BY target_ref LIMIT $4`, [...scope, MAX_DRAFTS + 1])
    if (rows.length > MAX_DRAFTS) fail('UNAVAILABLE')
    const drafts: { targetRef: string; version: number; draft: Content }[] = []
    for (const row of rows) {
      const targetRef = optionalRef(row.target_ref), current = version(row.version, 1)
      const draft = await unseal(security, { ...binding, targetRef, version: current }, row.payload_encrypted)
      drafts.push({ targetRef, version: current, draft })
    }
    const ids = drafts.map(item => item.draft.connectionId).filter(Boolean)
    const active = ids.length ? await trx.query(`SELECT connection_id FROM public.integration_yida_saved_connections
      WHERE connection_id=ANY($1::text[]) AND tenant_id=$2 AND status='active'`, [ids, tenantId]) : null
    const allowed = new Set(active?.rows.map(row => row.connection_id))
    return { registrationId, drafts: drafts.map(item => {
      const { draft } = item
      const connectionRevoked = draft.connectionId !== '' && !allowed.has(draft.connectionId)
      return { ...item, connectionRevoked, draft: connectionRevoked ? { ...draft, connectionId: '' } : draft }
    }) }
  }
  const { targetRef, expectedVersion } = task
  const key = [...scope, targetRef]
  const current = await locked(trx, key)
  if (task.kind === 'discard' && !current) return { discarded: true as const }
  if ((current?.version ?? 0) !== expectedVersion) fail('CONFLICT')
  if (task.kind === 'discard') {
    await remove(trx, key, expectedVersion)
    await appendYidaConfigAction(trx, identity, { action: 'discard_setup_draft', resultVersion: expectedVersion })
    return { discarded: true as const }
  }
  const { draft } = task
  if (targetRef) {
    const target = targets.find(t => t.targetRef === targetRef)
    if (!target || target.appType !== draft.appType || target.formUuid !== draft.formUuid) fail('CONFLICT')
    const setting = await trx.query(`SELECT version FROM public.integration_yida_target_settings
      WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 AND target_ref=$4 FOR UPDATE`, key)
    if ((setting.rows[0]?.version ?? 0) !== draft.baseVersion) fail('CONFLICT')
    if (current && (await unseal(security, { ...binding, targetRef, version: expectedVersion }, current.payload_encrypted))
      .baseVersion !== draft.baseVersion) fail('CONFLICT')
  }
  let next = expectedVersion + 1
  if (!current) {
    // The same durable history as setup drafts survives expiry, discard, restart and rollback.
    const history = await trx.query(`SELECT COALESCE(MAX(result_version), 0) AS last_version
      FROM public.integration_yida_config_actions WHERE tenant_id=$1 AND owner_id=$2
      AND action IN ('save_setup_draft','discard_setup_draft')`, [tenantId, ownerId])
    next = Math.max(1_000_000, version(history.rows[0].last_version) + 1)
  }
  if (next > MAX_VERSION) fail('CONFLICT')
  const encrypted = await seal(security, { ...binding, targetRef, version: next }, draft)
  const result = current
    ? await trx.query(`UPDATE public.integration_yida_target_edit_drafts SET version=$5,payload_encrypted=$6,updated_at=clock_timestamp()
      WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 AND COALESCE(target_ref,'')=$4 AND version=$7
      RETURNING version`, [...key, next, encrypted, expectedVersion])
    : await trx.query(`INSERT INTO public.integration_yida_target_edit_drafts
      (tenant_id,owner_id,sheet_id,target_ref,version,payload_encrypted)
      VALUES ($1,$2,$3,NULLIF($4,''),$5,$6) ON CONFLICT DO NOTHING RETURNING version`, [...key, next, encrypted])
  if (result.rows.length !== 1 || result.rows[0].version !== next) fail('CONFLICT')
  await appendYidaConfigAction(trx, identity, { action: 'save_setup_draft', resultVersion: next })
  return { version: next }
}

// Bind the pending edit to the new target in the registration transaction. The content and
// observed version stay unchanged. A lost registration reply is recovered by listing drafts.
export async function pendingYidaRegistration(trx: Queryable, security: YidaSetupDraftSecurity, identity: YidaIdentity,
  sheetId: string, registrationId: string, expected: number, connectionId: string | undefined, locator: unknown) {
  const { tenantId, fixedOwnerId: ownerId } = identity
  await lockRegistration(trx, tenantId, sheetId, registrationId)
  const scope = [tenantId, ownerId, sheetId]
  const row = await locked(trx, [...scope, ''])
  if (!row && expected === 0) return
  if (!row || row.version !== expected) refresh()
  const binding = { tenantId, ownerId, sheetId, registrationId, targetRef: '', version: expected }
  const content = await unseal(security, binding, row.payload_encrypted)
  const target = record(locator, ['appType', 'formUuid'])
  if (content.connectionId !== connectionId || content.appType !== target.appType || content.formUuid !== target.formUuid) refresh()
  return async (targetRef: string) => {
    const encrypted = await seal(security, { ...binding, targetRef }, content)
    const moved = await trx.query(`UPDATE public.integration_yida_target_edit_drafts
      SET target_ref=$5,payload_encrypted=$6,updated_at=clock_timestamp()
      WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 AND target_ref IS NULL AND version=$4
      RETURNING version`, [...scope, expected, targetRef, encrypted])
    if (moved.rows.length !== 1 || moved.rows[0].version !== expected) refresh()
  }
}

export async function consumeYidaTargetEdit(trx: Queryable, security: YidaSetupDraftSecurity, identity: YidaIdentity,
  sheetId: string, registrationId: string, targetRef: string, base: number, expected: number) {
  const { tenantId, fixedOwnerId: ownerId } = identity
  await lockRegistration(trx, tenantId, sheetId, registrationId)
  const key = [tenantId, ownerId, sheetId, targetRef]
  const row = await locked(trx, key)
  if ((row?.version ?? 0) !== expected) refresh()
  if (!row) return
  const draft = await unseal(security, { tenantId, ownerId, sheetId, registrationId, targetRef, version: expected }, row.payload_encrypted)
  if (draft.baseVersion !== base) refresh()
  await remove(trx, key, expected)
}
