import { readYidaOwnerActivity } from './yida-owner-activity'
import { consumeYidaTargetEdit, editYidaTargetDraft, type captureYidaEditAction } from './yida-target-edit-draft-runtime'
import type { YidaSetupDraftSecurity } from './yida-setup-draft-runtime'
import { appendYidaConfigAction } from './yida-config-actions'
import { types } from 'node:util'
import type { Request } from 'express'
import { projectYidaHistory, type HistoryAction, type HistoryDependencies } from './yida-material-history'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { lockYidaOperator, resolveYidaIdentity, type YidaIdentity, type YidaOwnerScope } from './yida-owner-identity'
import {
  lockYidaInitializationSlot, YidaInitializationError, type YidaInitializationDatabase,
  type YidaInitializationCode, yidaInitializationErrorCode,
} from './yida-initialization-bootstrap'
import type { VerifiedConnection, YidaInitializationActor as Actor, YidaInitializationInput, YidaTargetSummary } from './yida-initialization-runtime'
import type { YidaSavedConnectionResolver } from './yida-saved-connection-runtime'
import {
  isKeyColumn, parseYidaSheetSourceInput, readYidaHistoryPage, readYidaSelectedRow, selectedSourceDigest, YIDA_SHEET_SOURCE_FIELD_TYPES,
  type YidaSheetSourceDependencies, type YidaSheetSourceInput,
} from './yida-sheet-source'

type Row = Record<string, unknown>
type Dependencies = HistoryDependencies & {
  database: YidaInitializationDatabase
  security: YidaSetupDraftSecurity
  readSetupDraftsEnablement?: () => unknown
  enabled(): boolean
  resolveSavedConnection: YidaSavedConnectionResolver
  verifyTargetConnection(operator: Actor, input: { targetRef: string; connectionId: string; config: unknown },
    options: { signal: AbortSignal }): Promise<VerifiedConnection>
  hasVerifiedFormRead(operator: Actor, input: YidaInitializationInput & { connectionId: string; connectionVersion: number }): boolean
}
const closedReasons = ['FORM_READ_REQUIRED', 'CONNECTION_CHANGED', 'CONNECTION_REVOKED',
  'TARGET_CREDENTIAL_UNAVAILABLE', 'KEY_MISMATCH', 'ORGANIZATION_MISMATCH'] as const
type ClosedReason = typeof closedReasons[number]
type Reread = 'retry' | 'failed' | 'changed'
const productKey = ['projectNo', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode']
function fail(code: YidaInitializationCode = 'INPUT'): never { throw new YidaInitializationError(code) }
// Why a settings write conflicted, for the causes an owner resolves differently. The refusal itself stays the
// generic CONFLICT: a page loaded before these reasons rejects an unknown code or a second key in the error body.
export const YIDA_SETTING_REASON_HEADER = 'X-Yida-Setting-Reason'
export type YidaSettingReason = 'YIDA_SETTING_CHANGED' | 'YIDA_SETTING_EXISTS' | 'YIDA_SETTING_TARGET_MISMATCH'
  | 'YIDA_SETTING_CONNECTION_CHANGED'
const reasons = new WeakMap<object, YidaSettingReason>()
function conflict(reason: YidaSettingReason): never {
  const error = new YidaInitializationError('CONFLICT')
  reasons.set(error, reason)
  throw error
}
export function yidaSettingConflictReason(error: unknown): YidaSettingReason | undefined {
  return reasons.get(error as object)
}
function object(raw: unknown, keys: string[], optional: string[] = []): Row {
  if (!raw || typeof raw !== 'object' || types.isProxy(raw) || Array.isArray(raw)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(raw)) || keys.some(key => !Object.hasOwn(raw, key))) fail()
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || (!keys.includes(key) && !optional.includes(key))) fail()
    const item = Object.getOwnPropertyDescriptor(raw, key)
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) fail()
  }
  return raw as Row
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) fail()
  return value
}
function identifier(value: unknown) {
  const name = text(value)
  if (!/^[\p{L}\p{N}_-]+$/u.test(name) || /__proto__|prototype|constructor|password|token|appkey|appsecret|authoritycode|credential|secret/iu.test(name)) fail()
  return name
}
function list(value: unknown, max = 32, min = 1): unknown[] {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
    || value.length < min || value.length > max) fail()
  // JSON lists have one enumerable data property per position, without gaps or extra metadata.
  if (Reflect.ownKeys(value).length !== value.length + 1) fail()
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index)
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) fail()
  }
  return value
}
function required(value: unknown) { return typeof value === 'boolean' ? value : fail() }

function selection(input: unknown, options: readonly string[], multiple: boolean) {
  function values(raw: unknown) {
    const selected = list(raw, multiple ? 64 : 1).map(text)
    if (new Set(selected).size !== selected.length || selected.some(value => !options.includes(value))) fail()
    return selected
  }
  const rule = object(input, ['mode'], ['values', 'entries'])
  if (rule.mode === 'raw' && !Object.hasOwn(rule, 'values') && !Object.hasOwn(rule, 'entries')) {
    return { mode: 'raw' as const }
  }
  if (rule.mode === 'fixed' && !Object.hasOwn(rule, 'entries')) {
    return { mode: 'fixed' as const, values: values(rule.values) }
  }
  if (rule.mode !== 'map' || Object.hasOwn(rule, 'values')) fail()
  const entries = list(rule.entries, 64).map(raw => {
    const entry = object(raw, ['from', 'values'])
    return { from: text(entry.from), values: values(entry.values) }
  })
  if (new Set(entries.map(entry => entry.from)).size !== entries.length) fail()
  return { mode: 'map' as const, entries }
}

// Only a direct, typed create mapping may be stored. Never retain sample rows, remote replies or credentials.
function mapping(input: unknown, target: YidaTargetSummary, source: YidaSheetSourceInput) {
  const raw = object(input, ['version', 'kind', 'intent', 'target', 'fieldCatalog', 'fieldMap', 'businessKey', 'emptyKeyFields'])
  const locator = object(raw.target, ['appType', 'formUuid'])
  if (locator.appType !== target.appType || locator.formUuid !== target.formUuid) fail('APP_MISMATCH')
  if (raw.version !== 2 || raw.kind !== 'yida-form-protocol-static' || raw.intent !== 'create') fail()
  const fieldCatalog = list(raw.fieldCatalog).map(item => {
    const field = object(item, ['id', 'control', 'required'], ['options', 'selection'])
    const control = text(field.control)
    const multiple = control === 'multiSelect' || control === 'checkbox'
    const choice = multiple || control === 'select' || control === 'radio'
    if (!choice && control !== 'text' && control !== 'number') fail()
    if (!choice && (Object.hasOwn(field, 'options') || Object.hasOwn(field, 'selection'))) fail()
    const options = Object.hasOwn(field, 'options') ? list(field.options, 64, 0).map(text) : []
    if (new Set(options).size !== options.length) fail()
    const rule = Object.hasOwn(field, 'selection') ? selection(field.selection, options, multiple) : undefined
    if (choice && rule?.mode !== 'raw' && !options.length) fail()
    return { id: identifier(field.id), control, required: required(field.required),
      ...(choice && rule?.mode !== 'raw' ? { options } : {}), ...(rule ? { selection: rule } : {}) }
  })
  if (new Set(fieldCatalog.map(f => f.id)).size !== fieldCatalog.length) fail()
  const fieldMap = list(raw.fieldMap).map(item => {
    const m = object(item, ['source', 'target', 'required', 'type'])
    const field = fieldCatalog.find(f => f.id === m.target)
    if (!field || m.source === 'idempotencyKey' || !source.columns.some(c => c.source === m.source)) fail()
    const type = field.control === 'number' ? 'number' : 'string'
    if (m.type !== type) fail()
    return { source: identifier(m.source), target: field.id, type, required: required(m.required) }
  })
  if (source.columns.length !== fieldMap.length || new Set(fieldMap.map(m => m.source)).size !== fieldMap.length
    || new Set(fieldMap.map(m => m.target)).size !== fieldMap.length
    || fieldCatalog.some(f => f.required && !fieldMap.some(m => m.target === f.id && m.required))
    || fieldCatalog.some(f => (f.selection || f.control === 'multiSelect' || f.control === 'checkbox')
      && !fieldMap.some(m => m.target === f.id))) fail()
  const businessKey = target.slot === 1 ? productKey : ['idempotencyKey']
  const emptyKeyFields = target.slot === 1 && !fieldMap.find(m => m.source === 'parentCode')?.required ? ['parentCode'] : []
  if (JSON.stringify(raw.businessKey) !== JSON.stringify(businessKey)
    || JSON.stringify(raw.emptyKeyFields) !== JSON.stringify(emptyKeyFields)) fail()
  if (target.slot === 1 && [...productKey, 'quantity'].some(key => !fieldMap.some(m => m.source === key
    && m.type === (key === 'quantity' ? 'number' : 'string') && (m.required || key === 'parentCode')))) fail()
  return { version: 2, kind: raw.kind, intent: raw.intent, target: { appType: target.appType, formUuid: target.formUuid },
    fieldMap, fieldCatalog, businessKey, emptyKeyFields }
}

// Save only. Slot 1 knows a record that is already in the form by its seven identity values, so each must reach
// the form as the sheet holds it: the send authority refuses, on every push, a fixed selection, a map entry that
// sends another option, or a multi-choice control on one of them. Refused here so it is never saved. A same-value
// map is fine. Reconciliation also searches by projectNo, so it must not use an unlisted option.
// Not part of mapping(): it also parses stored definitions, which must keep loading. A managed target
// is keyed by the server's creation identity, no mapped field belongs to it, and nothing is restricted there.
function identityAltered(config: ReturnType<typeof mapping>) {
  return config.fieldMap.some(m => {
    const field = productKey.includes(m.source) ? config.fieldCatalog.find(f => f.id === m.target) : undefined
    return !!field && (field.control === 'multiSelect' || field.control === 'checkbox' || field.selection?.mode === 'fixed'
      || (field.selection?.mode === 'raw' && m.source === 'projectNo')
      || (field.selection?.mode === 'map' && field.selection.entries.some(entry => entry.values[0] !== entry.from)))
  })
}

function definition(raw: unknown, sheetId: string, target: YidaTargetSummary) {
  const item = object(raw, ['name', 'config', 'columns', 'connectionId'], ['viewId'])
  const name = text(item.name)
  if (Array.from(name).length > 64 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(text(item.connectionId))) fail()
  const source = parseYidaSheetSourceInput({ kind: 'sheet', sheetId, columns: item.columns,
    ...(Object.hasOwn(item, 'viewId') ? { viewId: item.viewId } : {}) })
  return { name, connectionId: text(item.connectionId), config: mapping(item.config, target, source),
    columns: source.columns, ...(source.viewId ? { viewId: source.viewId } : {}) }
}
type Definition = ReturnType<typeof definition>
function setting(row: Row, sheetId: string, targets: readonly YidaTargetSummary[]) {
  const target = targets.find(t => t.targetRef === row.target_ref)
  if (!target || typeof row.version !== 'number' || !Number.isSafeInteger(row.version) || row.version < 1) fail('UNAVAILABLE')
  const closedReason = closedReasons.find(reason => reason === row.closed_reason)
  if (row.closed_reason !== null && !closedReason) fail('UNAVAILABLE')
  return { ...definition(row.definition, sheetId, target), sheetId, targetRef: target.targetRef,
    version: row.version, enabled: required(row.enabled) && !closedReason, ...(closedReason ? { closedReason } : {}) }
}

/** What a mapping may use: every column this account can read, whether or not a view hides it. */
async function readableColumns(operator: Actor, sheet: YidaSheetSourceDependencies, sheetId: string, capabilities: unknown) {
  const fields = await sheet.loadFields(sheetId)
  return { fields, allowed: await sheet.readableFieldIds(sheetId, operator.actorId, fields, capabilities) }
}
async function access(req: Request, operator: Actor, sheet: YidaSheetSourceDependencies, sheetId: string, config?: Definition) {
  const rights = await sheet.resolveAccess(req, sheetId)
  if (rights.userId !== operator.actorId || !rights.live || !rights.canRead || !rights.canExport || rights.bounded) fail('DENIED')
  if (!await sheet.resolveProjectSheet?.(req, sheetId)) fail('DENIED')
  if (!config) return rights
  const { fields, allowed } = await readableColumns(operator, sheet, sheetId, rights.capabilities)
  const keys = fields.filter(isKeyColumn)
  if (keys.length !== 1 || !allowed.has(keys[0].id)) fail('DENIED')
  for (const c of config.columns) {
    const field = fields.find(f => f.id === c.fieldId)
    if (!field || !allowed.has(c.fieldId) || field.id === keys[0].id) fail('DENIED')
    const numeric = ['number', 'currency', 'percent', 'rating'].includes(field.type)
    if (field.type === 'boolean' || !YIDA_SHEET_SOURCE_FIELD_TYPES.has(field.type)
      || numeric !== (config.config.fieldMap.find(m => m.source === c.source)?.type === 'number')) fail()
  }
  if (config.viewId && (await sheet.loadView(config.viewId))?.sheetId !== sheetId) fail()
  return rights
}

export { access as assertYidaTargetSheetAccess }

type Action = HistoryAction | { kind: 'list'; sheetId: string; withColumns?: true }
  | { kind: 'edit-drafts'; sheetId: string; task: ReturnType<typeof captureYidaEditAction> }
  | { kind: 'save'; sheetId: string; targetRef: string; expectedVersion: number; registrationId?: string; expectedDraftVersion?: number; enabled: boolean; definition: unknown; reread?: Reread }
  | { kind: 'state'; sheetId: string; targetRef: string; expectedVersion: number; enabled: boolean }
  | { kind: 'draft'; sheetId: string; targetRef: string; version: number; recordId: string }
export function createYidaTargetSettings(deps: Dependencies) {
  const readSetupDrafts = deps.readSetupDraftsEnablement ?? (() => process.env.INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED)
  // Only the two known missing bindings can be stored without a comparison. Authority,
  // malformed input, cancellation and unexpected runtime failures must still abort.
  async function verify(operator: Actor, target: YidaTargetSummary, next: Definition, signal: AbortSignal) {
    try {
      return await deps.verifyTargetConnection(operator, {
        targetRef: target.targetRef, connectionId: next.connectionId, config: next.config,
      }, { signal })
    } catch (error) {
      switch (yidaInitializationErrorCode(error)) {
        case 'YIDA_INITIALIZATION_CONNECTION_REVOKED': return 'CONNECTION_REVOKED' as const
        case 'YIDA_INITIALIZATION_TARGET_UNAVAILABLE': return 'TARGET_CREDENTIAL_UNAVAILABLE' as const
        case 'YIDA_INITIALIZATION_CONFLICT': conflict('YIDA_SETTING_TARGET_MISMATCH')
        default: throw error
      }
    }
  }

  async function checkSave(trx: Queryable, identity: YidaIdentity, operator: Actor, commandId: string,
    target: YidaTargetSummary, next: Definition, verified: Awaited<ReturnType<typeof verify>>,
    reread?: Reread): Promise<ClosedReason | null> {
    const { tenantId, fixedOwnerId } = identity
    const connection = await deps.resolveSavedConnection(trx, tenantId, next.connectionId)
    if (!connection) return 'CONNECTION_REVOKED'
    if (connection.connectionId !== next.connectionId) fail('UNAVAILABLE')
    if (connection.appType !== target.appType) fail('APP_MISMATCH')
    if (target.credentialUnavailable) return 'TARGET_CREDENTIAL_UNAVAILABLE'
    if (typeof verified === 'string') return verified
    // A saved connection and the target's own material can change independently.
    // The initialization lock excludes another change through commit.
    const current = await trx.query(`SELECT m.generation FROM public.integration_yida_approved_target t
      JOIN public.integration_yida_credential_materials m ON m.credential_ref=t.credential_ref
      WHERE t.target_ref=$1 AND t.slot=$2 AND t.tenant_id=$3 AND t.owner_id=$4 AND t.workspace_id IS NULL
        AND t.status='manually_confirmed' AND t.evidence_version=1 AND t.credential_generation=1
        AND m.tenant_id=t.tenant_id AND m.owner_id=t.owner_id AND m.workspace_id IS NULL AND m.status='current'`,
    [target.targetRef, target.slot, tenantId, fixedOwnerId])
    if (current.rows.length !== 1) return 'TARGET_CREDENTIAL_UNAVAILABLE'
    if (connection.version !== verified.connectionVersion || !Number.isInteger(verified.credentialGeneration)
      || verified.credentialGeneration < 1 || verified.credentialGeneration > 2147483647
      || current.rows[0].generation !== verified.credentialGeneration) {
      if (!reread) conflict('YIDA_SETTING_CONNECTION_CHANGED')
      return 'CONNECTION_CHANGED'
    }
    if (verified.difference === 'KEY_MISMATCH' || verified.difference === 'ORGANIZATION_MISMATCH') return verified.difference
    if (verified.difference !== undefined && verified.difference !== 'CREDENTIAL_MISMATCH') fail('UNAVAILABLE')
    // The page can request a disabled save, never attest to a read. A second loss of
    // the process-local proof stores the confirmed content without enabling it.
    if (reread === 'changed' || reread === 'failed') return 'FORM_READ_REQUIRED'
    if (deps.hasVerifiedFormRead(operator, { commandId, material: connection.material,
      connectionId: connection.connectionId, connectionVersion: connection.version,
      draft: { config: next.config }, attestation: {} }) !== true) {
      if (!reread) fail('FORM_READ_REQUIRED')
      return 'FORM_READ_REQUIRED'
    }
    return null
  }

  async function transaction<T>(operator: Actor, signal: AbortSignal, work: (trx: Queryable, identity: YidaIdentity, command: string) => Promise<T>,
    mode?: HistoryAction['kind']) {
    const check = () => {
      if (signal.aborted) fail('CANCELLED')
      if (!deps.enabled()) fail('DISABLED')
    }
    check()
    return deps.database.transaction(async trx => {
      // As with draft previews, roll back any local permission-version initialization on reads.
      if (mode === 'history') await trx.query('SAVEPOINT yida_history')
      const membership = await lockYidaOperator(trx, operator)
      await lockYidaInitializationSlot(trx)
      // Only role mode learns the fixed id from this tenant's registration.
      const anchor = membership ? await trx.query(`SELECT command_id,owner_id,tenant_id FROM public.integration_yida_initialization_anchor
        WHERE slot=1 AND tenant_id=$1 AND workspace_id IS NULL FOR SHARE`, [operator.tenantId])
        : await trx.query(`SELECT command_id,owner_id,tenant_id FROM public.integration_yida_initialization_anchor
        WHERE slot=1 AND tenant_id=$1 AND owner_id=$2 AND workspace_id IS NULL FOR SHARE`, [operator.tenantId, operator.actorId])
      if (anchor.rows.length !== 1) fail('DENIED')
      const identity = resolveYidaIdentity(trx, operator, anchor.rows[0], membership)
      if (!identity) fail('DENIED')
      check()
      const result = await work(trx, identity, text(anchor.rows[0].command_id))
      check()
      if (mode === 'history') await trx.query('ROLLBACK TO SAVEPOINT yida_history')
      return result
    })
  }
  return {
    ownerActivity(operator: Actor, signal: AbortSignal) {
      return readYidaOwnerActivity(deps.database, operator, signal)
    },
    async execute(req: Request, operator: Actor, sheet: YidaSheetSourceDependencies, targets: readonly YidaTargetSummary[],
      action: Action, signal: AbortSignal, prepare: (input: { targetRef: string; config: unknown; rowsText: string;
        allocation: { mode: 'original' }; sourceBinding: unknown }) => Promise<{ operationId: string }>) {
      const sheetId = text(action.sheetId)
      if (action.kind === 'edit-drafts') {
        if (readSetupDrafts() !== 'true' || !deps.enabled()) fail('DISABLED')
        await access(req, operator, sheet, sheetId)
        return transaction(operator, signal, async (trx, identity, command) => {
          if (readSetupDrafts() !== 'true') fail('DISABLED')
          const initialized = await trx.query(`SELECT 1 FROM public.integration_yida_initializations
            WHERE slot=1 AND command_id=$1 AND tenant_id=$2 AND owner_id=$3 AND workspace_id IS NULL FOR SHARE`,
          [command, identity.tenantId, identity.fixedOwnerId])
          if (initialized.rows.length !== 1) fail('DENIED')
          const result = await editYidaTargetDraft(trx, deps.security, identity, sheetId, targets, action.task)
          if (readSetupDrafts() !== 'true') fail('DISABLED')
          return result
        })
      }
      const target = action.kind !== 'list' ? targets.find(t => t.targetRef === action.targetRef) : undefined
      if (action.kind !== 'list' && !target) fail('CONFLICT')
      if (target?.credentialUnavailable && (action.kind === 'state' || action.kind === 'draft')) fail('UNAVAILABLE')
      const next = action.kind === 'save' ? definition(action.definition, sheetId, target!) : undefined
      if (next && target!.slot === 1 && identityAltered(next.config)) fail()
      const { capabilities } = await access(req, operator, sheet, sheetId, next)
      const verified = next ? await verify(operator, target!, next, signal) : null
      const rows = await transaction(operator, signal, async (trx, identity, command) => {
        const { tenantId, fixedOwnerId } = identity
        const scope = [tenantId, fixedOwnerId, sheetId]
        const prior = await trx.query(`SELECT target_ref,version,enabled,definition,closed_reason FROM public.integration_yida_target_settings
          WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 ORDER BY target_ref FOR UPDATE`, scope)
        const settings = prior.rows.map(row => setting(row, sheetId, targets))
        if (action.kind === 'list') return settings
        const existing = settings.find(t => t.targetRef === action.targetRef)
        if (action.kind === 'history' || action.kind === 'review') {
          if (!existing || existing.version !== action.version) fail('CONFLICT')
          return [existing]
        }
        if (action.kind === 'draft') {
          if (!existing?.enabled || existing.closedReason || existing.version !== action.version) fail('CONFLICT')
          return [existing]
        }
        if (existing && existing.version !== action.expectedVersion) {
          conflict(action.expectedVersion === 0 ? 'YIDA_SETTING_EXISTS' : 'YIDA_SETTING_CHANGED')
        }
        if (!existing && (!next || action.expectedVersion !== 0)) fail('CONFLICT')
        if (action.kind === 'state' && action.enabled && existing?.closedReason) fail('CONFLICT')
        if (action.kind === 'save') {
          if (readSetupDrafts() === 'true') {
            if (!action.registrationId || action.expectedDraftVersion === undefined) fail('DRAFT_CHANGED')
            await consumeYidaTargetEdit(trx, deps.security, identity, sheetId, action.registrationId, action.targetRef,
              action.expectedVersion, action.expectedDraftVersion)
          } else if (action.registrationId !== undefined || action.expectedDraftVersion !== undefined) fail('DRAFT_CHANGED')
        }
        const closedReason = action.kind === 'save'
          ? await checkSave(trx, identity, operator, command, target!, next!, verified!, action.reread)
          : existing?.closedReason ?? null
        const enabled = action.enabled && closedReason === null
        const written = existing
          ? await trx.query(`UPDATE public.integration_yida_target_settings SET version=version+1,enabled=$5,
              definition=COALESCE($6::jsonb,definition),closed_reason=$8,updated_at=now()
              WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 AND target_ref=$4 AND version=$7
              RETURNING target_ref,version,enabled,definition,closed_reason`, [...scope, action.targetRef, enabled,
              next ? JSON.stringify(next) : null, existing.version, closedReason])
          : await trx.query(`INSERT INTO public.integration_yida_target_settings
              (tenant_id,owner_id,sheet_id,target_ref,enabled,definition,version,closed_reason) VALUES($1,$2,$3,$4,$5,$6::jsonb,1,$7)
              ON CONFLICT DO NOTHING RETURNING target_ref,version,enabled,definition,closed_reason`,
            [...scope, action.targetRef, enabled, JSON.stringify(next), closedReason])
        if (written.rows.length !== 1) fail('CONFLICT')
        const result = setting(written.rows[0], sheetId, targets)
        await appendYidaConfigAction(trx, identity, {
          action: next ? 'save_setting' : result.enabled ? 'enable_setting' : 'disable_setting',
          targetRef: result.targetRef, resultVersion: result.version,
        })
        if (action.kind === 'save' && (readSetupDrafts() === 'true') !== (action.expectedDraftVersion !== undefined)) fail('DRAFT_CHANGED')
        return [result]
      })
      if (action.kind === 'list') {
        if (!action.withColumns) return { settings: rows }
        return { settings: rows, columnIds: [...(await readableColumns(operator, sheet, sheetId, capabilities)).allowed] }
      }
      if (action.kind === 'history' || action.kind === 'review') {
        const current = rows[0]
        const ids = action.kind === 'history' ? action.recordIds : [action.recordId]
        // Pool-backed grid reads happen outside the lock transaction. Inside it we recheck
        // the exact source, mapping, authority and filter before disclosing any delivery.
        const reads = await readYidaHistoryPage(req, current, sheet, ids, current.version)
        return transaction(operator, signal, (trx, identity) =>
          projectYidaHistory(trx, deps, identity, current, sheet.filter, action, reads), action.kind)
      }
      if (action.kind !== 'draft') {
        // Send authority loads the registered target's own material, never the form reader's.
        if (verified && typeof verified !== 'string' && verified.difference === 'CREDENTIAL_MISMATCH' && !rows[0].closedReason) {
          return { ...rows[0], notice: 'CREDENTIAL_MISMATCH' as const }
        }
        return rows[0]
      }
      const current = rows[0]
      const read = await readYidaSelectedRow(req, current, sheet, action.recordId, action.version, current.config)
      if (!read) return { matched: false, draft: null }
      if (!read.binding || !read.sourceDigest || read.binding.records.length !== 1) fail('CONFLICT')
      const draft = await prepare({ targetRef: current.targetRef, config: current.config, allocation: { mode: 'original' },
        rowsText: read.rowsText, sourceBinding: read.binding })
      // Until this association is committed a managed sheet/target pair cannot be approved.
      await transaction(operator, signal, async (trx, identity) => {
        await trx.query(`INSERT INTO public.integration_yida_setting_operations
          (tenant_id,owner_id,sheet_id,target_ref,version,record_id,operation_id,source_digest)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [identity.tenantId, identity.fixedOwnerId, sheetId, current.targetRef, current.version, action.recordId, draft.operationId, read.sourceDigest])
        if (!await checkYidaSetting(trx, identity, current.targetRef, draft.operationId, { sheetId, recordId: action.recordId })) fail('CONFLICT')
      })
      return { matched: true, draft }
    },
  }
}

export type YidaTargetSettings = ReturnType<typeof createYidaTargetSettings>

// Called inside the same target transaction as preview, approval, admission and execution. A repeated
// draft must not attach a newer configuration to an older operation. Generic draft calls cannot
// bypass an existing managed sheet/target pair by omitting the operation association.
export async function checkYidaSetting(trx: Queryable, owner: YidaOwnerScope,
  targetRef: string, operationId: string,
  binding?: { sheetId: string; recordId: string } | null, requireManaged = false, beforeRecord?: () => Promise<void>): Promise<boolean> {
  const scope = [owner.tenantId, owner.fixedOwnerId, targetRef]
  const result = await trx.query(`SELECT o.sheet_id,o.record_id,o.source_digest,o.version,s.enabled,s.closed_reason,
      s.version AS current_version,s.definition->>'viewId' AS view_id
    FROM public.integration_yida_setting_operations o JOIN public.integration_yida_target_settings s
      USING(tenant_id,owner_id,sheet_id,target_ref)
    WHERE o.tenant_id=$1 AND o.owner_id=$2 AND o.target_ref=$3 AND o.operation_id=$4 FOR SHARE OF s,o`,
  [...scope, operationId])
  if (!result.rows.length) {
    if (requireManaged) return false
    if (!binding) return true
    const managed = await trx.query(`SELECT 1 FROM public.integration_yida_target_settings
      WHERE tenant_id=$1 AND owner_id=$2 AND target_ref=$3 AND sheet_id=$4 FOR SHARE`, [...scope, binding.sheetId])
    return managed.rows.length === 0
  }
  const row = result.rows[0]
  if (result.rows.length !== 1 || row.enabled !== true || row.closed_reason !== null || row.version !== row.current_version || binding === null
    || (binding && (row.sheet_id !== binding.sheetId || row.record_id !== binding.recordId))) return false
  let filter: unknown = null
  if (row.view_id !== null) {
    const view = await trx.query('SELECT filter_info FROM public.meta_views WHERE sheet_id=$1 AND id=$2 FOR SHARE',
      [row.sheet_id, row.view_id])
    if (view.rows.length !== 1) return false
    // tryResolveView normalizes a stored NULL filter to {}. A missing view is still a conflict,
    // and malformed stored values must never be normalized into a broader filter here.
    filter = view.rows[0].filter_info ?? {}
  }
  // Approval paths take the D21 sheet-version and record locks here, after the
  // filter has been locked. Draft association still validates its own snapshot.
  await beforeRecord?.()
  const values = await trx.query('SELECT data FROM public.meta_records WHERE sheet_id=$1 AND id=$2 FOR SHARE',
    [row.sheet_id, row.record_id])
  return values.rows.length === 1 && row.source_digest === selectedSourceDigest(values.rows[0].data, filter)
}
