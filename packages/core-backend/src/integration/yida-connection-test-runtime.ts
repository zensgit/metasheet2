import { createHmac, randomBytes } from 'node:crypto'
import { types } from 'node:util'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { getRequestContext, getRequestContextStorage } from '../context/request-context'
import { Logger, runWithLogContext, runWithRootTraceContext } from '../core/logger'
import { AutomationActorAuthorityError } from './automation-live-authority'
import { lockYidaOperator, resolveYidaIdentity, type YidaOwnerScope, type YidaMembership } from './yida-owner-identity'
import { readYidaCredentialGeneration, yidaFormBindingForTest, type YidaBindingVerifier } from './yida-effective-binding'
import { lockYidaInitializationSlot, type YidaInitializationDatabase } from './yida-initialization-bootstrap'
import type { YidaInitializationInput } from './yida-initialization-runtime'
import type { YidaSavedConnectionResolved, YidaSavedConnectionResolver } from './yida-saved-connection-runtime'

// Owner-run YiDa 测试连接 (ADR docs/development/takeover-beiliao-20260821/adr-yida-connection-test-20261028.md).
// A third host-private runtime beside the owner and initialization runtimes, which stay untouched.
// It authorizes one owner click, then lets the plugin probe exchange exactly one DingTalk token with
// a candidate pair before initialization or for an explicitly requested new connection. The token is discarded
// inside the plugin; this runtime receives a closed { outcome } only. It persists nothing, writes no
// form, never reads INTEGRATION_YIDA_OWNER_SEND_ENABLED and never builds send authority.
export type YidaConnectionTestActor = Readonly<{ actorId: string; tenantId: string; workspaceId: null }>
/** ADR addendum 2026-11-23: the form whose component definitions are read once with the same token.
 * Accepted only while INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED reads exact 'true'. */
export type YidaConnectionTestForm = Readonly<{ appType: string; formUuid: string; systemToken: string; userId: string }>
export type YidaConnectionTestCandidateInput = Readonly<{
  commandId: string; mode: 'candidate'; material: Readonly<{ appKey: string; appSecret: string }>
  purpose?: 'add-connection'
  form?: YidaConnectionTestForm
}>
/** Issue #7066: test a new form of the same application with a saved connection. The browser names the
 * connection and the form only; the four credential values are read and decrypted on the server. */
export type YidaConnectionTestSavedInput = Readonly<{
  commandId: string; mode: 'saved'; connectionId: string; form: Readonly<{ appType: string; formUuid: string }>
}>
export type YidaConnectionTestInput = YidaConnectionTestCandidateInput | YidaConnectionTestSavedInput
export type YidaConnectionTestOutcome = 'ok' | 'upstream_rejected' | 'unreachable' | 'timeout'
export type YidaFormReadOutcome = 'ok' | 'upstream_rejected' | 'unreachable' | 'timeout' | 'not_attempted'
export type YidaFormFieldDefinition = Readonly<{ fieldId: string; label: string; componentName: string; parentId: string | null; required?: true
  /** Option values of a top-level choice control; absent whenever the plugin could not read the list with certainty. */
  options?: readonly string[] }>
/** Issue #7062: why DingTalk refused the field read. Values-free: a closed category, the HTTP status and the DingTalk
 * error code identifiers only (never the upstream message, a credential, the token or a form identifier). */
export type YidaFormReadRejectionCategory = 'permission_denied' | 'auth_failed' | 'invalid_request' | 'not_found'
  | 'throttled' | 'server_error' | 'unexpected_response'
export type YidaFormReadRejection = Readonly<{
  category: YidaFormReadRejectionCategory; httpStatus: number | null; code: string | null; subcode: string | null
}>
export type YidaFormReadView = Readonly<{ outcome: YidaFormReadOutcome; fields: readonly YidaFormFieldDefinition[]
  /** Present only with outcome 'upstream_rejected', and only when the plugin build reports it. */
  rejection?: YidaFormReadRejection }>
export type YidaConnectionTestView = Readonly<{
  commandId: string; mode: 'candidate' | 'saved'; outcome: YidaConnectionTestOutcome; tokenIssued: boolean
  tokenRetained: false; externalWriteAttempted: false; canSend: false
  /** Present exactly when the request named a form. */
  formRead?: YidaFormReadView
}>
export type YidaConnectionProbe = Readonly<{
  probe(credentials: { appKey: string; appSecret: string }, options: { signal: AbortSignal }): Promise<unknown>
  probeForm?(credentials: { appKey: string; appSecret: string }, form: YidaConnectionTestForm, options: { signal: AbortSignal; schema?: 'formFields' }): Promise<unknown>
}>
export type YidaConnectionTestRuntimeBinding = Readonly<{
  createConnectionProbe(options: Readonly<{ fetch: typeof fetch }>): YidaConnectionProbe
}>
export type YidaConnectionTestRuntimeDependencies = {
  database: YidaInitializationDatabase
  fetch: typeof fetch
  readEnablement?: () => unknown
  // ADR addendum 2026-11-23: INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED (exact 'true'); absent = OFF. Gates
  // only the optional form-definition read; the test itself still needs readEnablement.
  readFormFieldsEnablement?: () => unknown
  // Issue #7066: INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED (exact 'true'); absent = OFF. Gates mode 'saved' only.
  readSavedConnectionsEnablement?: () => unknown
  resolveSavedConnection?: YidaSavedConnectionResolver
  verifyBinding?: YidaBindingVerifier
}
// APP_MISMATCH / CONNECTION_REVOKED (issue #7066, mode 'saved' only): the connection belongs to another YiDa
// application than the form named, or it is revoked, unknown or another tenant's. Both before any network.
type Code = 'INPUT' | 'DISABLED' | 'DENIED' | 'CONFLICT' | 'THROTTLED' | 'CANCELLED' | 'INACTIVE' | 'UNAVAILABLE'
  | 'APP_MISMATCH' | 'CONNECTION_REVOKED'
const CODES = new Set<unknown>(['INPUT', 'DISABLED', 'DENIED', 'CONFLICT', 'THROTTLED', 'CANCELLED', 'INACTIVE', 'UNAVAILABLE',
  'APP_MISMATCH', 'CONNECTION_REVOKED'])
const ownErrors = new WeakMap<object, Code>()
export class YidaConnectionTestError extends Error {
  readonly code: string
  constructor(code: unknown) {
    const fixed = (CODES.has(code) ? code : 'UNAVAILABLE') as Code
    super(`YIDA_CONNECTION_TEST_${fixed}`)
    this.name = 'YidaConnectionTestError'
    this.code = this.message
    ownErrors.set(this, fixed)
  }
}
// The decoder consults its own WeakMap only; a foreign rejection is never read.
export function yidaConnectionTestErrorCode(error: unknown): string | undefined {
  const code = ownErrors.get(error as object)
  return code === undefined ? undefined : `YIDA_CONNECTION_TEST_${code}`
}
/** Whole-probe budget: under the web client's 15 s guard, above undici's 10 s connect timeout, so a
 * dropped connect classifies as 'unreachable' and only a silent answer becomes 'timeout'. */
export const YIDA_CONNECTION_TEST_BUDGET_MS = 12000
/** Longest time from test() entry to the moment the exchange would start (the RC authorization
 * transaction sits in between). Past it the run is UNAVAILABLE with zero fetch and no cooldown stamp,
 * so the server's worst case (about this window + the 12 s budget) stays under the web client's 15 s
 * abort. The client timer starts before the request reaches test(), so the browser shows CANCELLED while
 * the server still exchanges only if middleware and network take over about 1 s; the CANCELLED hint then
 * says the outcome is unknown. */
export const YIDA_CONNECTION_TEST_START_WINDOW_MS = 2000
/** Per-process cooldown between two started exchanges, counted for authorized callers only. */
export const YIDA_CONNECTION_TEST_COOLDOWN_MS = 5000
// Both the start window and the cooldown read the wall clock (Date.now), which the tests drive with
// a fake Date. A backward wall-clock step gives a negative elapsed time, which counts as "not
// throttled" and "inside the window", so it never locks the limiter; at most it can cost one extra
// cooldown later, once the wall clock passes the old stamp again. A forward step either refuses one
// run at the window check (UNAVAILABLE before the exchange, nothing stamped, retry at once) or, landing
// after a started exchange, ends that cooldown early; each click is still at most one exchange.
function elapsedSince(start: number): number { return Date.now() - start }
const MAX_RUNS = 32
const RECEIPT_OUTCOMES = new Set<unknown>(['ok', 'upstream_rejected', 'unreachable'])
const abortGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!
const addListener = EventTarget.prototype.addEventListener, removeListener = EventTarget.prototype.removeEventListener
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
type Row = Record<string, unknown>
function fail(code: Code): never { throw new YidaConnectionTestError(code) }
function closeError(error: unknown): never { fail(ownErrors.get(error as object) ?? 'UNAVAILABLE') }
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
function command(value: unknown): string { if (typeof value !== 'string' || !UUID.test(value)) fail('INPUT'); return value }
function captureActor(value: unknown): YidaConnectionTestActor {
  const row = record(value, ['actorId', 'tenantId', 'workspaceId'])
  if (row.workspaceId !== null) fail('INPUT')
  return Object.freeze({ actorId: id(row.actorId), tenantId: id(row.tenantId), workspaceId: null })
}
const PATH_ID = /^[A-Za-z0-9_-]{1,128}$/u
const FIELD_ID = /^[A-Za-z0-9_-]{1,128}$/u
const COMPONENT = /^[A-Za-z][A-Za-z0-9]{0,63}$/u
const FORM_OUTCOMES = new Set<unknown>(['ok', 'upstream_rejected', 'unreachable', 'timeout', 'not_attempted'])
const MAX_FORM_FIELDS = 256
const REJECTION_CATEGORIES = new Set<unknown>(['permission_denied', 'auth_failed', 'invalid_request', 'not_found',
  'throttled', 'server_error', 'unexpected_response'])
const UPSTREAM_CODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u
const UPSTREAM_CODES = new Set<string>([
  'accessKeyNotMatch', '60011', 'Forbidden', 'Forbidden.AccessDenied', 'Forbidden.AccessDenied.AccessTokenPermissionDenied',
  'FORM_NOT_EXIST', 'invalidParameter.parameter.accessKeyNotMatch', 'InvalidAuthentication', 'InvalidParameter', 'InvalidParameter.SystemToken', 'MissingParameter',
  'NoPermission', 'resource.not.found', 'ServiceUnavailable', 'Throttling.Api', 'Throttling.User', 'user.invalid', 'user.no.permission',
])
export function knownYidaFormReadCode(value: unknown): string | null {
  return typeof value === 'string' && UPSTREAM_CODES.has(value) ? value : null
}
function rejectionReceipt(value: unknown): YidaFormReadRejection {
  if (!Object.isFrozen(value)) fail('UNAVAILABLE')
  const row = record(value, ['category', 'httpStatus', 'code', 'subcode'])
  if (!REJECTION_CATEGORIES.has(row.category)) fail('UNAVAILABLE')
  if (row.httpStatus !== null && (!Number.isInteger(row.httpStatus) || (row.httpStatus as number) < 100 || (row.httpStatus as number) > 599)) fail('UNAVAILABLE')
  for (const key of ['code', 'subcode']) if (row[key] !== null && (typeof row[key] !== 'string' || !UPSTREAM_CODE.test(row[key] as string))) fail('UNAVAILABLE')
  return Object.freeze({ category: row.category as YidaFormReadRejectionCategory, httpStatus: row.httpStatus as number | null,
    code: knownYidaFormReadCode(row.code), subcode: knownYidaFormReadCode(row.subcode) })
}
const CHOICE_COMPONENTS = new Set<unknown>(['SelectField', 'RadioField', 'MultiSelectField', 'CheckboxField'])
/** The closed shape of a field's `options`: a frozen copy, or undefined for anything else. */
export function yidaFormFieldOptions(value: unknown, field: Readonly<Record<string, unknown>>): readonly string[] | undefined {
  if (!Array.isArray(value) || types.isProxy(value) || value.length < 1 || value.length > 64
    || field.parentId !== null || !CHOICE_COMPONENTS.has(field.componentName)) return undefined
  const options: string[] = Array.from(value)
  if (options.some(option => typeof option !== 'string' || !option || option.length > 128 || option.trim() !== option
    || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(option)) || new Set(options).size !== options.length) return undefined
  return Object.freeze(options)
}
function captureForm(value: unknown): YidaConnectionTestForm {
  const form = record(value, ['appType', 'formUuid', 'systemToken', 'userId'])
  // appType/formUuid become URL path segments: a closed identifier shape, nothing else.
  for (const key of ['appType', 'formUuid']) if (typeof form[key] !== 'string' || !PATH_ID.test(form[key] as string)) fail('INPUT')
  // systemToken: the initialization material rule (never trimmed). userId: the executionIdentity rule.
  const systemToken = form.systemToken
  if (typeof systemToken !== 'string' || !systemToken || systemToken.length > 4096 || systemToken.trim() !== systemToken
    || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(systemToken)) fail('INPUT')
  const userId = id(form.userId)
  if (/[\p{Cf}\p{Cs}]/u.test(userId)) fail('INPUT')
  return Object.freeze({ appType: form.appType as string, formUuid: form.formUuid as string, systemToken, userId })
}
function captureSavedInput(value: unknown): YidaConnectionTestSavedInput {
  const row = record(value, ['commandId', 'mode', 'connectionId', 'form'])
  const form = record(row.form, ['appType', 'formUuid'])
  for (const key of ['appType', 'formUuid']) if (typeof form[key] !== 'string' || !PATH_ID.test(form[key] as string)) fail('INPUT')
  return Object.freeze({ commandId: command(row.commandId), mode: 'saved', connectionId: command(row.connectionId),
    form: Object.freeze({ appType: form.appType as string, formUuid: form.formUuid as string }) })
}
function captureInput(value: unknown): YidaConnectionTestInput {
  if (value && typeof value === 'object' && !types.isProxy(value)
    && Object.getOwnPropertyDescriptor(value, 'mode')?.value === 'saved') return captureSavedInput(value)
  const row = record(value, ['commandId', 'mode', 'material', 'form', 'purpose'], ['commandId', 'mode', 'material'])
  if (row.mode !== 'candidate') fail('INPUT')
  if (Object.hasOwn(row, 'purpose') && (row.purpose !== 'add-connection' || !Object.hasOwn(row, 'form'))) fail('INPUT')
  const material = record(row.material, ['appKey', 'appSecret'])
  // Never trimmed, and refused (INPUT) with surrounding whitespace or a control (Cc), invisible format (Cf)
  // or lone surrogate (Cs) character anywhere: the same rule as the initialization material, so a tested
  // pair can only be one that L4 would seal unchanged.
  for (const key of ['appKey', 'appSecret']) {
    const field = material[key]
    if (typeof field !== 'string' || !field || field.length > 4096 || field.trim() !== field
      || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(field)) fail('INPUT')
  }
  const appKey = material.appKey as string, appSecret = material.appSecret as string
  if (Buffer.byteLength(JSON.stringify({ appKey, appSecret }), 'utf8') > 16 * 1024) fail('INPUT')
  const form = Object.hasOwn(row, 'form') ? captureForm(row.form) : undefined
  return Object.freeze({ commandId: command(row.commandId), mode: 'candidate', material: Object.freeze({ appKey, appSecret }),
    ...(row.purpose === 'add-connection' ? { purpose: 'add-connection' as const } : {}),
    ...(form === undefined ? {} : { form }) })
}
function signal(value: unknown): AbortSignal | undefined {
  const parsed = record(value, ['signal'], [])
  if (parsed.signal === undefined) return undefined
  if (!parsed.signal || typeof parsed.signal !== 'object' || types.isProxy(parsed.signal)
    || Object.getPrototypeOf(parsed.signal) !== AbortSignal.prototype) fail('INPUT')
  try { abortGetter.call(parsed.signal) } catch { fail('INPUT') }
  return parsed.signal as AbortSignal
}
function consumeRejection(value: unknown): void {
  // A rejected native promise is not enablement and must not become an unhandled rejection.
  try {
    if (types.isPromise(value) && !types.isProxy(value) && Object.getPrototypeOf(value) === Promise.prototype
      && !Object.hasOwn(value, 'constructor')) Promise.prototype.then.call(value, undefined, () => {})
  } catch { /* No inspection of foreign asynchronous control. */ }
}
function receipt(value: unknown): 'ok' | 'upstream_rejected' | 'unreachable' {
  // Closed, frozen { outcome } from the plugin probe; anything else (an extra token field, a Proxy,
  // an unfrozen or unknown value) is UNAVAILABLE and nothing of it reaches the view.
  try {
    if (!Object.isFrozen(value)) fail('UNAVAILABLE')
    const row = record(value, ['outcome'])
    if (!RECEIPT_OUTCOMES.has(row.outcome)) fail('UNAVAILABLE')
    return row.outcome as 'ok' | 'upstream_rejected' | 'unreachable'
  } catch { fail('UNAVAILABLE') }
}
// probeForm receipt: closed, frozen { outcome, form }; form is { outcome } or (ok only) { outcome, fields }.
// Each field is re-checked and copied here, so nothing but the closed keys reaches the view.
const parseFailures = new Set(['invalid_json', 'result_missing', 'result_type', 'field_limit', 'entry_type',
  'field_id_missing', 'field_id_invalid', 'duplicate_field_id', 'component_type', 'parent_type', 'success_type', 'upstream_unsuccessful', 'subtable_children'])
function formReceipt(value: unknown): { outcome: 'ok' | 'upstream_rejected' | 'unreachable'; form: YidaFormReadView; parseFailure?: string } {
  try {
    if (!Object.isFrozen(value)) fail('UNAVAILABLE')
    const row = record(value, ['outcome', 'form'])
    if (!RECEIPT_OUTCOMES.has(row.outcome) || !Object.isFrozen(row.form)) fail('UNAVAILABLE')
    const form = record(row.form, ['outcome', 'fields', 'rejection', 'parseFailure'], ['outcome'])
    if (!FORM_OUTCOMES.has(form.outcome)) fail('UNAVAILABLE')
    // Issue #7062: a rejection travels only with upstream_rejected; an older plugin build without it still parses.
    if (Object.hasOwn(form, 'rejection') && form.outcome !== 'upstream_rejected') fail('UNAVAILABLE')
    const rejection = Object.hasOwn(form, 'rejection') ? rejectionReceipt(form.rejection) : undefined
    const parseFailure = form.parseFailure
    if (Object.hasOwn(form, 'parseFailure') && (typeof parseFailure !== 'string' || !parseFailures.has(parseFailure)
      || form.outcome !== 'upstream_rejected' || !rejection || rejection.httpStatus === null
      || rejection.httpStatus < 200 || rejection.httpStatus >= 300)) fail('UNAVAILABLE')
    // A failed exchange never reads the form; an ok form answer always carries its fields, nothing else does.
    if ((row.outcome !== 'ok') !== (form.outcome === 'not_attempted') || (form.outcome === 'ok') !== Object.hasOwn(form, 'fields')) fail('UNAVAILABLE')
    let fields: YidaFormFieldDefinition[] = []
    if (form.outcome === 'ok') {
      const list = form.fields
      if (!Array.isArray(list) || types.isProxy(list) || !Object.isFrozen(list) || list.length > MAX_FORM_FIELDS) fail('UNAVAILABLE')
      const seen = new Set<string>()
      fields = list.map(item => {
        const keys = ['fieldId', 'label', 'componentName', 'parentId']
        const field = record(item, [...keys, 'required', 'options'], keys)
        if (Object.hasOwn(field, 'required') && field.required !== true) fail('UNAVAILABLE')
        if (typeof field.fieldId !== 'string' || !FIELD_ID.test(field.fieldId) || seen.has(field.fieldId)
          || typeof field.componentName !== 'string' || !COMPONENT.test(field.componentName)
          || typeof field.label !== 'string' || field.label.length > 256 || /[\u0000-\u001f\u007f-\u009f]/u.test(field.label)
          || (field.parentId !== null && (typeof field.parentId !== 'string' || !FIELD_ID.test(field.parentId)))) fail('UNAVAILABLE')
        const options = yidaFormFieldOptions(field.options, field)
        if (Object.hasOwn(field, 'options') && (!options || !Object.isFrozen(field.options))) fail('UNAVAILABLE')
        seen.add(field.fieldId)
        return Object.freeze({ fieldId: field.fieldId, label: field.label, componentName: field.componentName, parentId: field.parentId as string | null,
          ...(field.required === true ? { required: true as const } : {}), ...(options ? { options } : {}) })
      })
    }
    return { outcome: row.outcome as 'ok' | 'upstream_rejected' | 'unreachable',
      ...(typeof parseFailure === 'string' ? { parseFailure } : {}),
      form: Object.freeze({ outcome: form.outcome as YidaFormReadOutcome, fields: Object.freeze(fields),
        ...(rejection === undefined ? {} : { rejection }) }) }
  } catch { fail('UNAVAILABLE') }
}
function view(commandId: string, outcome: YidaConnectionTestOutcome, formRead?: YidaFormReadView,
  mode: 'candidate' | 'saved' = 'candidate'): YidaConnectionTestView {
  return Object.freeze({ commandId, mode, outcome, tokenIssued: outcome === 'ok',
    tokenRetained: false, externalWriteAttempted: false, canSend: false, ...(formRead === undefined ? {} : { formRead }) })
}
// Issue #7062: one fixed, values-free line per finished test. The owner HTTP request context rewrites every log
// message to YIDA_OWNER_HTTP_{LEVEL} (core/logger.ts), so this line is written outside the request, log and trace
// contexts with only the server correlation id it captured plus closed outcome fields; never a credential, token,
// userId, form identifier or upstream message.
const CORRELATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
export const YIDA_CONNECTION_TEST_RESULT_LOG = 'YIDA_CONNECTION_TEST_RESULT'
let resultLogger: Logger | undefined
function logResult(outcome: YidaConnectionTestOutcome, formRead: YidaFormReadView | undefined, parseFailure?: string, mappableFieldCount?: number): void {
  try {
    const correlationId = getRequestContext()?.correlationId
    const rejection = formRead?.rejection
    const meta: Record<string, unknown> = {
      correlation_id: typeof correlationId === 'string' && CORRELATION.test(correlationId) ? correlationId : null,
      outcome, formReadOutcome: formRead?.outcome ?? null,
      ...(formRead?.outcome === 'ok' ? {
        fieldCount: formRead.fields.length, mappableFieldCount,
        topLevelMissingBehaviorCount: formRead.fields.filter(f => f.parentId === null && f.componentName === 'MissingBehaviorComponent').length,
        topLevelNonEditableCount: formRead.fields.filter(f => f.parentId === null && f.componentName === 'NonEditableComponent').length,
      } : {}),
      ...(parseFailure ? { parseFailure } : {}),
      ...(rejection ? { rejectionCategory: rejection.category, upstreamHttpStatus: rejection.httpStatus,
        upstreamCode: rejection.code, upstreamSubcode: rejection.subcode } : {}),
    }
    const ok = outcome === 'ok' && (formRead === undefined || formRead.outcome === 'ok')
    const write = () => {
      const logger = resultLogger ??= new Logger('YidaConnectionTest')
      if (ok) logger.info(YIDA_CONNECTION_TEST_RESULT_LOG, meta)
      else logger.warn(YIDA_CONNECTION_TEST_RESULT_LOG, meta)
    }
    getRequestContextStorage().exit(() => runWithLogContext({}, () => runWithRootTraceContext(write)))
  } catch { /* diagnostic only */ }
}
type Run = { controller: AbortController; pending: Promise<unknown>; dependencies: Set<Promise<unknown>> }
// The four-step configuration accepts these top-level controls (see web yidaSetupMapping.ts).
const writableComponents = new Map<string, string>([
  ['TextField', 'text'], ['TextareaField', 'text'], ['NumberField', 'number'],
  ['SelectField', 'select'], ['RadioField', 'radio'], ['MultiSelectField', 'multiSelect'], ['CheckboxField', 'checkbox'],
])
type VerifiedFormRead = {
  at: number; requiredFields: readonly { id: string; index: number }[]; fingerprint: string; controlsByFieldId: ReadonlyMap<string, string>
  optionsByFieldId: ReadonlyMap<string, readonly string[]>
  settingsOnly: boolean; connectionId?: string; connectionVersion?: number
}
type VerifiedConnection = { fingerprint: string; at: number; addCommandId?: string }
type Registration = { closed: boolean; createProbe: YidaConnectionTestRuntimeBinding['createConnectionProbe']; runs: Set<Run>;
  verifiedFormRead?: VerifiedFormRead; verifiedConnection?: VerifiedConnection; draining?: Promise<void> }
/** How long a successful candidate test (pair + form read) lets the owner save or replace that exact material. */
export const YIDA_CONNECTION_TEST_SAVE_WINDOW_MS = 15 * 60 * 1000

async function requireInitializedSlot(trx: Queryable, owner: YidaOwnerScope, commandId: string) {
  const results = await trx.query(`SELECT slot, command_id, owner_id, tenant_id, workspace_id, target_ref,
    operation_id, credential_ref, credential_generation FROM integration_yida_initializations WHERE slot=1`)
  const targets = await trx.query(`SELECT slot, owner_id, tenant_id, workspace_id, target_ref, operation_id,
    credential_ref, credential_generation, evidence_version, status FROM integration_yida_approved_target WHERE slot=1`)
  if (results.rows.length !== 1 || targets.rows.length !== 1) fail('CONFLICT')
  const first = results.rows[0], target = targets.rows[0]
  for (const row of [first, target]) {
    if (row.owner_id !== owner.fixedOwnerId || row.tenant_id !== owner.tenantId || row.workspace_id !== null) fail('DENIED')
    if (row.slot !== 1 || row.credential_generation !== 1) fail('CONFLICT')
  }
  if (first.command_id !== commandId || target.status !== 'manually_confirmed' || target.evidence_version !== 1) fail('CONFLICT')
  for (const key of ['target_ref', 'operation_id', 'credential_ref']) {
    const ref = first[key]
    if (typeof ref !== 'string' || !ref.trim() || ref !== target[key]) fail('CONFLICT')
  }
  return first
}

/** Owner-only, token-only connection test. Order: capture -> enabled() -> one RC authorization
 * transaction (live ACL, anchor owner/tenant, commandId, purpose-specific slot state) -> COMMIT -> per-process
 * admission (in flight <= 1, cooldown stamped only when an exchange starts) -> enabled() again ->
 * start window -> one probe. A caller refused before COMMIT never takes the in-flight slot or stamps
 * the cooldown. */
export function createYidaConnectionTestRuntime(dependencies: YidaConnectionTestRuntimeDependencies) {
  if (!dependencies?.database || typeof dependencies.database.transaction !== 'function'
    || typeof dependencies.fetch !== 'function') fail('UNAVAILABLE')
  const transaction = dependencies.database.transaction.bind(dependencies.database) as YidaInitializationDatabase['transaction']
  const fetcher = dependencies.fetch
  const readEnablement = dependencies.readEnablement ?? (() => 'false')
  if (typeof readEnablement !== 'function') fail('UNAVAILABLE')
  const readFormFieldsEnablement = dependencies.readFormFieldsEnablement ?? (() => 'false')
  if (typeof readFormFieldsEnablement !== 'function') fail('UNAVAILABLE')
  const readSavedEnablement = dependencies.readSavedConnectionsEnablement ?? (() => 'false')
  if (typeof readSavedEnablement !== 'function') fail('UNAVAILABLE')
  const resolveSaved = dependencies.resolveSavedConnection
  const verifyBinding = dependencies.verifyBinding
  let active: Registration | undefined, generation = 0, terminal = false, terminalDrain: Promise<void> | undefined
  // Transient proof belongs to the person who ran the probe, even when the target has a fixed owner.
  const formReadKey = randomBytes(32)
  function formReadFingerprint(operator: YidaConnectionTestActor, input: { commandId: string; material: { appKey: string; appSecret: string } },
    form: YidaConnectionTestForm): string {
    const { commandId, material } = input
    return createHmac('sha256', formReadKey).update(JSON.stringify([
      operator.actorId, operator.tenantId, commandId, material.appKey, material.appSecret,
      form.appType, form.formUuid, form.systemToken, form.userId,
    ])).digest('hex')
  }
  // Issue #7066: the material a saved connection may be created or replaced with. Not bound to the command or
  // the form: a connection is per application, so the appType and all four values are bound.
  function connectionFingerprint(operator: YidaConnectionTestActor, appType: string,
    material: Readonly<{ appKey: string; appSecret: string; systemToken: string; userId: string }>): string {
    return createHmac('sha256', formReadKey).update(JSON.stringify(['saved-connection',
      operator.actorId, operator.tenantId, appType, material.appKey, material.appSecret, material.systemToken, material.userId,
    ])).digest('hex')
  }
  function savedEnabled(): boolean {
    let value: unknown
    try { value = readSavedEnablement() } catch { return false }
    if (value === 'true') return true
    consumeRejection(value)
    return false
  }
  // Admission limiter. Per process; only callers that already passed authorization reach it.
  let exchangeInFlight = false, lastExchangeStartedAt = Number.NEGATIVE_INFINITY
  function enabled() {
    let value: unknown
    try { value = readEnablement() } catch { fail('DISABLED') }
    if (value !== 'true') { consumeRejection(value); fail('DISABLED') }
  }
  // The form read has its own switch; asking for it while that switch is not the exact literal is DISABLED
  // before any DB work, and again right before the exchange (never a silent fall back to the plain test).
  function formFieldsEnabled(): boolean {
    let value: unknown
    try { value = readFormFieldsEnablement() } catch { return false }
    if (value === 'true') return true
    consumeRejection(value)
    return false
  }
  function drain(state: Registration): Promise<void> {
    state.closed = true
    state.verifiedFormRead = undefined
    state.verifiedConnection = undefined
    for (const run of state.runs) run.controller.abort()
    return state.draining ??= Promise.allSettled([...state.runs].map(run => run.pending)).then(() => { if (active === state) active = undefined })
  }
  function execute(actorInput: unknown, supplied: unknown, options: unknown): Promise<YidaConnectionTestView> {
    try {
      // Capture immutable caller data synchronously, before any await/dependency.
      const operator = captureActor(actorInput), input = captureInput(supplied), caller = signal(options), state = active
      const adding = input.mode === 'candidate' && input.purpose === 'add-connection'
      const enteredAt = Date.now()
      if (terminal || !state || state.closed) fail('INACTIVE')
      if (caller && abortGetter.call(caller)) fail('CANCELLED')
      // Fail closed before any DB work while the switch is not the exact literal.
      enabled()
      if (input.form && !formFieldsEnabled()) fail('DISABLED')
      if ((input.mode === 'saved' || adding) && (!savedEnabled() || typeof resolveSaved !== 'function')) fail('DISABLED')
      if (state.runs.size >= MAX_RUNS) fail('UNAVAILABLE')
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
        try {
          checkpoint()
          const authorized = await checked(() => transaction(async raw => {
            const trx: Queryable = Object.freeze({ query: (sql: string, params?: unknown[]) => checked(() => raw.query(sql, params)) })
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
            if (anchors.rows.length !== 1 || anchor.slot !== 1 || anchor.workspace_id !== null) fail('UNAVAILABLE')
            let anchored: string
            try { anchored = command(anchor.command_id) } catch { fail('UNAVAILABLE') }
            const identity = resolveYidaIdentity(trx, operator, anchor, membership)
            if (!identity) fail('DENIED')
            if (input.commandId !== anchored) fail('CONFLICT')
            const form = input.form
            const binding = form && (input.mode === 'saved' || adding)
              ? await checked(() => yidaFormBindingForTest(trx, identity, anchored, form, verifyBinding)) : undefined
            if (binding === null) fail('CONFLICT')
            if (input.mode === 'saved') {
              // Issue #7066: the connection must be this tenant's, active, and of the application the form names.
              let resolved: Awaited<ReturnType<YidaSavedConnectionResolver>>
              try { resolved = await checked(() => resolveSaved!(trx, identity.tenantId, input.connectionId)) }
              catch (error) { checkpoint(); if (ownErrors.has(error as object)) throw error; fail('UNAVAILABLE') }
              if (resolved === null) fail('CONNECTION_REVOKED')
              if (resolved.connectionId !== input.connectionId) fail('UNAVAILABLE')
              if (resolved.appType !== input.form.appType) fail('APP_MISMATCH')
              checkpoint(); return { commandId: anchored, material: resolved.material, version: resolved.version }
            }
            if (adding) {
              const first = await checked(() => requireInitializedSlot(trx, identity, anchored))
              // Only a new form relies on the first binding. A registered form authenticates its own.
              if (binding !== 'verified' && !await checked(() => readYidaCredentialGeneration(trx, identity, first, verifyBinding))) fail('CONFLICT')
              checkpoint(); return { commandId: anchored, material: undefined, version: undefined }
            }
            // A plain candidate verifies a pair BEFORE it is sealed; once the slot holds an
            // initialization or an approved target, the pasted pair can no longer become generation 1.
            const results = await trx.query('SELECT slot FROM integration_yida_initializations WHERE slot=1')
            const targets = await trx.query('SELECT slot FROM integration_yida_approved_target WHERE slot=1')
            if (results.rows.length !== 0 || targets.rows.length !== 0) fail('CONFLICT')
            checkpoint(); return { commandId: anchored, material: undefined, version: undefined }
          }))
          const commandId = authorized.commandId
          // The exchanged pair and the form read, from the request (candidate) or the saved connection (saved).
          const credentials = input.mode === 'saved'
            ? { appKey: authorized.material!.appKey, appSecret: authorized.material!.appSecret }
            : { appKey: input.material.appKey, appSecret: input.material.appSecret }
          const formTarget: YidaConnectionTestForm | undefined = input.mode === 'saved'
            ? Object.freeze({ appType: input.form.appType, formUuid: input.form.formUuid,
              systemToken: authorized.material!.systemToken, userId: authorized.material!.userId })
            : input.form
          // COMMITTED. No network happened above. Only now does the caller meet the limiter.
          checkpoint()
          if (exchangeInFlight) fail('CONFLICT')
          const sinceLast = elapsedSince(lastExchangeStartedAt)
          if (sinceLast >= 0 && sinceLast < YIDA_CONNECTION_TEST_COOLDOWN_MS) fail('THROTTLED')
          enabled()
          if (input.form && !formFieldsEnabled()) fail('DISABLED')
          if ((input.mode === 'saved' || adding) && !savedEnabled()) fail('DISABLED')
          const probe = record(state.createProbe(Object.freeze({
            // Charged to this run until the request actually settles, and aborted with it.
            fetch: ((request, init) => checked(() => fetcher(request, init))) as typeof fetch,
          })), ['probe', 'probeForm'], ['probe'])
          if (typeof probe.probe !== 'function' || types.isProxy(probe.probe)) fail('UNAVAILABLE')
          // A plugin build without probeForm cannot read the form: INACTIVE (the page names the missing component).
          if (formTarget && (typeof probe.probeForm !== 'function' || types.isProxy(probe.probeForm))) fail('INACTIVE')
          // Last refusal before the exchange: a slow authorization phase never starts a late exchange.
          if (elapsedSince(enteredAt) > YIDA_CONNECTION_TEST_START_WINDOW_MS) fail('UNAVAILABLE')
          // Nothing below refuses before the exchange starts; the cooldown is stamped together with it.
          const deadline = new AbortController()
          let timedOut = false
          const abortProbe = () => deadline.abort()
          addListener.call(controller.signal, 'abort', abortProbe, { once: true })
          const timer = setTimeout(() => { timedOut = true; deadline.abort() }, YIDA_CONNECTION_TEST_BUDGET_MS)
          exchangeInFlight = true; lastExchangeStartedAt = Date.now()
          let outcome: YidaConnectionTestOutcome
          let formRead: YidaFormReadView | undefined
          let parseFailure: string | undefined
          // The one anchor slot keeps only the latest admitted form read. Drop its previous evidence
          // before the exchange so a rejected or interrupted read cannot leave it usable.
          if (formTarget) state.verifiedFormRead = undefined
          if (input.mode === 'candidate') state.verifiedConnection = undefined
          try {
            // The view is decided only after the probe (and so its fetch) settled; a fetch that
            // ignores the abort keeps this run, the limiter and stop()/drain waiting.
            if (formTarget) {
              const target = { appType: formTarget.appType, formUuid: formTarget.formUuid, systemToken: formTarget.systemToken, userId: formTarget.userId }
              const value = await checked(() => (probe.probeForm as NonNullable<YidaConnectionProbe['probeForm']>)(
                credentials, target, { signal: deadline.signal, schema: 'formFields' }))
              if (timedOut) fail('CANCELLED')
              const parsed = formReceipt(value)
              outcome = parsed.outcome; formRead = parsed.form; parseFailure = parsed.parseFailure
            } else {
              const value = await checked(() => (probe.probe as YidaConnectionProbe['probe'])(credentials, { signal: deadline.signal }))
              outcome = receipt(value)
            }
          } catch (error) {
            checkpoint()
            if (!timedOut) closeError(error)
            // The deadline fired inside the exchange itself: the form was never read.
            outcome = 'timeout'
            if (formTarget) formRead = Object.freeze({ outcome: 'not_attempted', fields: Object.freeze([]) })
          } finally {
            clearTimeout(timer)
            removeListener.call(controller.signal, 'abort', abortProbe)
            exchangeInFlight = false
          }
          checkpoint()
          let mappableFieldCount: number | undefined
          if (adding) {
            enabled()
            if (!savedEnabled() || !formFieldsEnabled()) fail('DISABLED')
          }
          if (formTarget && formRead?.outcome === 'ok') {
            const controlsByFieldId = new Map<string, string>()
            const optionsByFieldId = new Map<string, readonly string[]>()
            for (const field of formRead.fields) {
              const control = writableComponents.get(field.componentName)
              if (field.parentId === null && control !== undefined) controlsByFieldId.set(field.fieldId, control)
              if (field.options) optionsByFieldId.set(field.fieldId, field.options)
            }
            mappableFieldCount = controlsByFieldId.size
            if (formFieldsEnabled()) {
              // Bind the controls to the material resolved for this form, including saved connections.
              state.verifiedFormRead = {
                settingsOnly: adding,
                ...(input.mode === 'saved' ? { connectionId: input.connectionId, connectionVersion: authorized.version } : {}),
                requiredFields: formRead.fields.flatMap((field, index) =>
                  field.required === true && field.parentId === null ? [{ id: field.fieldId, index }] : []),
                at: Date.now(), fingerprint: formReadFingerprint(operator, { commandId, material: credentials }, formTarget),
                controlsByFieldId, optionsByFieldId,
              }
              // Only a newly tested candidate may be saved or replace a named connection.
              if (input.mode === 'candidate') state.verifiedConnection = { at: Date.now(),
                ...(adding ? { addCommandId: commandId } : {}),
                fingerprint: connectionFingerprint(operator, formTarget.appType, { ...credentials, systemToken: formTarget.systemToken, userId: formTarget.userId }) }
            }
          }
          logResult(outcome, formRead, parseFailure, mappableFieldCount)
          return view(commandId, outcome, formRead, input.mode)
        } catch (error) {
          try { checkpoint() } catch (control) { closeError(control) }
          closeError(error)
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
      // Rejection subscriber: an abandoned caller promise must never become an unhandled rejection.
      void run.pending.catch(() => {})
      return run.pending as Promise<YidaConnectionTestView>
    } catch (error) {
      try { closeError(error) } catch (closed) {
        const pending = Promise.reject<YidaConnectionTestView>(closed); void pending.catch(() => {}); return pending
      }
    }
  }
  return Object.freeze({
    createPluginCapability() {
      if (terminal) fail('INACTIVE')
      const capturedGeneration = ++generation; let used = false
      return Object.freeze({ activate(binding: YidaConnectionTestRuntimeBinding): Promise<Readonly<{ stop(): Promise<void> }>> {
        try {
          if (terminal || used || generation !== capturedGeneration || active) fail('INACTIVE')
          used = true
          const parsed = record(binding, ['createConnectionProbe'])
          if (typeof parsed.createConnectionProbe !== 'function' || types.isProxy(parsed.createConnectionProbe)) fail('INPUT')
          // Registration captures one function only; no DB, token or network work, allowed while OFF.
          const state: Registration = { closed: false, createProbe: parsed.createConnectionProbe as Registration['createProbe'], runs: new Set() }
          active = state
          return Promise.resolve(Object.freeze({ stop() { if (active === state && !state.closed) ++generation; return drain(state) } }))
        } catch (error) { try { closeError(error) } catch (closed) { const pending = Promise.reject<Readonly<{ stop(): Promise<void> }>>(closed); void pending.catch(() => {}); return pending } }
      } })
    },
    test(actor: YidaConnectionTestActor, input: YidaConnectionTestInput, options: { signal?: AbortSignal } = {}) { return execute(actor, input, options) },
    // A candidate or a different saved connection with the same bytes cannot authorize a change.
    hasVerifiedRotationForm(operator: YidaConnectionTestActor, commandId: string, formUuid: string, saved: YidaSavedConnectionResolved): boolean {
      const verified = active?.verifiedFormRead
      if (!verified || terminal || active?.closed || !verified.connectionId || verified.connectionId !== saved.connectionId) return false
      const age = elapsedSince(verified.at)
      const { appType, material } = saved
      return age >= 0 && age <= YIDA_CONNECTION_TEST_SAVE_WINDOW_MS
        && verified.fingerprint === formReadFingerprint(operator, { commandId, material },
          { appType, formUuid, systemToken: material.systemToken, userId: material.userId })
    },
    // Host-only check against an already captured initialization input. Nothing from the
    // browser claims that its fields were read, and sealing performs no additional probe.
    hasVerifiedFormRead(operator: YidaConnectionTestActor, input: YidaInitializationInput & {
      connectionId?: string; connectionVersion?: number
    }, forSettings = false, onMissingRequired?: (index: number) => void): boolean {
      const verified = active?.verifiedFormRead
      if (!verified || terminal || active?.closed || (verified.settingsOnly && !forSettings)) return false
      try {
        const material = record(input.material, ['appKey', 'appSecret', 'systemToken', 'userId'])
        const config = (input.draft as { config?: {
          target?: { appType?: unknown; formUuid?: unknown }
          fieldMap?: Array<{ target?: unknown; type?: unknown; required?: unknown }>
          fieldCatalog?: Array<{ id?: unknown; control?: unknown; required?: unknown; options?: unknown; selection?: { mode?: unknown } }>
        } }).config
        if (forSettings) {
          // Replacing a named connection invalidates its read even when its bytes did not
          // change. An add-connection probe precedes the insert and covers version one only.
          if (verified.connectionId && (input.connectionId !== verified.connectionId
            || input.connectionVersion !== verified.connectionVersion)) return false
          if (verified.settingsOnly && input.connectionVersion !== undefined && input.connectionVersion !== 1) return false
          // A settings save needs the full current text/number catalogue, including unmapped components.
          // Absence of a required flag still needs an explicit review. A known required field cannot be dropped.
          const age = Date.now() - verified.at
          if (readEnablement() !== 'true' || !formFieldsEnabled() || !savedEnabled() || age < 0
            || age > YIDA_CONNECTION_TEST_SAVE_WINDOW_MS || !Array.isArray(config?.fieldCatalog)) return false
          // Raw values do not depend on the option list. The control must still match below.
          for (const field of config.fieldCatalog) {
            if (field.selection?.mode === 'raw') continue
            const options = typeof field.id === 'string' && verified.optionsByFieldId.get(field.id)
            if (options && (!Array.isArray(field.options) || !field.options.every(value => options.includes(value)))) return false
          }
          for (const [key, control] of verified.controlsByFieldId) {
            if ((control === 'text' || control === 'number') && !config.fieldCatalog.some(field => field?.id === key)) return false
          }
        }
        const candidate = captureInput({
          commandId: input.commandId, mode: 'candidate', material: { appKey: material.appKey, appSecret: material.appSecret },
          form: { appType: config?.target?.appType, formUuid: config?.target?.formUuid, systemToken: material.systemToken, userId: material.userId },
        })
        if (candidate.mode !== 'candidate' || !candidate.form || verified.fingerprint !== formReadFingerprint(operator, candidate, candidate.form)
          || !Array.isArray(config?.fieldMap) || !Array.isArray(config.fieldCatalog)) return false
        // Settings already check the field map against the catalogue. Check both here for slot 1.
        for (const { id, index } of verified.requiredFields) {
          if (!config.fieldCatalog.some(field => field?.id === id && field.required === true)
            || (!forSettings && !config.fieldMap.some(field => field?.target === id && field.required === true))) {
            onMissingRequired?.(index)
            return false
          }
        }
        return config.fieldMap.every(field => {
          if (typeof field?.target !== 'string') return false
          const control = verified.controlsByFieldId.get(field.target)
          return control !== undefined && field.type === (control === 'number' ? 'number' : 'string')
        }) && config.fieldCatalog.every(field =>
          typeof field?.id === 'string' && typeof field.control === 'string' && verified.controlsByFieldId.get(field.id) === field.control)
      } catch { return false }
    },
    // Issue #7066, host only: did this owner's latest successful candidate test (pair + form read), within the
    // save window, use exactly this material for this application? Nothing from the browser claims it.
    hasVerifiedConnection(actor: YidaConnectionTestActor, input: { appType: string; material: Readonly<{ appKey: string; appSecret: string; systemToken: string; userId: string }>
      operation?: 'save' | 'replace'; commandId?: string }): boolean {
      const verified = active?.verifiedConnection
      if (!verified || terminal || active?.closed) return false
      try {
        const age = elapsedSince(verified.at)
        if (age < 0 || age > YIDA_CONNECTION_TEST_SAVE_WINDOW_MS) return false
        if (verified.addCommandId !== undefined) {
          if (input.operation !== 'save' || input.commandId !== verified.addCommandId || !savedEnabled() || !formFieldsEnabled()) return false
          enabled()
        }
        const operator = captureActor(actor)
        return verified.fingerprint === connectionFingerprint(operator, input.appType, input.material)
      } catch { return false }
    },
    // Display bit for the saved-connection picker (issue #7066); every saved-mode test rechecks it twice.
    savedConnectionsEnabled(): boolean { return savedEnabled() && typeof resolveSaved === 'function' },
    // Values-free display bit for a reply the caller already authorized. Same exact-literal source as
    // enabled(); never throws and is never authority: every test() rechecks enabled() twice.
    connectionTestEnabled(): boolean {
      let value: unknown
      try { value = readEnablement() } catch { return false }
      if (value === 'true') return true
      consumeRejection(value)
      return false
    },
    // Same rule for the form-definition read (ADR addendum 2026-11-23): display bit only, never authority.
    formFieldsReadEnabled(): boolean { return formFieldsEnabled() },
    deactivate() { ++generation; return active ? drain(active) : Promise.resolve() },
    stop() { if (terminalDrain) return terminalDrain; terminal = true; ++generation; return terminalDrain = active ? drain(active) : Promise.resolve() },
  })
}
