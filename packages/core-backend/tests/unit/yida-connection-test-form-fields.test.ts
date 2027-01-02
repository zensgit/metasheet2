import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import type { Request, Response } from 'express'
import winston from 'winston'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithRequestContext } from '../../src/context/request-context'
import {
  createYidaConnectionTestRuntime, YIDA_CONNECTION_TEST_RESULT_LOG, type YidaConnectionTestInput, type YidaConnectionTestRuntimeBinding,
} from '../../src/integration/yida-connection-test-runtime'
import type { YidaInitializationDatabase } from '../../src/integration/yida-initialization-bootstrap'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { createIntegrationYidaOwnerRouter, yidaOwnerNoStoreMiddleware,
  type YidaConnectionTestHttpPort, type YidaInitializationHttpPort, type YidaOwnerHttpPort } from '../../src/routes/integration-yida-owner'
import { YIDA_OWNER_HTTP_PREFIX as PREFIX } from '../../src/integration/yida-owner-http-observation'
import { YIDA_SUBJECT_ENSURE, YIDA_SUBJECT_SHARE } from '../utils/yida-subject-version'

// ADR adr-yida-connection-test-20261028, addendum 2026-11-23: the form-definition read inside the same
// 测试连接 click, behind INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED. CONTROL/QUERY CONTRACT ONLY: a synthetic
// query model, the actual plugin probe binding over an injected fetch, and the actual Express router with fake
// ports. No PostgreSQL, socket or credential; every identifier below is synthetic.
type Row = Record<string, unknown>
const requireCjs = createRequire(import.meta.url)
const { createYidaConnectionProbeBinding } = requireCjs(path.resolve(__dirname, '../../../../plugins/plugin-integration-core/lib/yida-connection-probe.cjs')) as {
  createYidaConnectionProbeBinding(): YidaConnectionTestRuntimeBinding
}
// Literals on purpose: never imported from the plugin.
const DINGTALK_OAUTH_ENDPOINT = 'https://api.dingtalk.com/v1.0/oauth2/accessToken'
const FORM_FIELDS = 'https://api.dingtalk.com/v1.0/yida/forms/formFields'
const actor = Object.freeze({ actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null })
const commandId = '00000000-0000-4000-8000-000000000001'
const form = () => ({ appType: 'APP_SYNTHETIC01', formUuid: 'FORM-SYNTHETIC-01', systemToken: 'synthetic-system-token', userId: 'synthetic-user' })
const pair = { appKey: 'synthetic-app', appSecret: 'synthetic-secret' }
const input = (overrides: Row = {}): YidaConnectionTestInput => ({ commandId, mode: 'candidate',
  material: { ...pair }, form: form(), ...overrides } as YidaConnectionTestInput)
const tokenResponse = () => new Response(JSON.stringify({ accessToken: 'synthetic-access-token', expireIn: 7200 }), { status: 200 })
const definitionsResponse = () => new Response(JSON.stringify({ success: true, result: [
  { fieldId: 'textField_proj01', label: '项目号', componentName: 'TextField', behavior: 'NORMAL' },
  { fieldId: 'numberField_qty01', label: '数量', componentName: 'NumberField', behavior: 'NORMAL' },
] }), { status: 200 })

function fixture(options: { enablement?: unknown; formEnablement?: unknown; savedEnablement?: string; binding?: YidaConnectionTestRuntimeBinding
  respondDefinitions?: () => Response; respondToken?: () => Response; beforeCommit?: () => void } = {}) {
  let formEnablement: unknown = Object.hasOwn(options, 'formEnablement') ? options.formEnablement : 'true'
  let transactions = 0
  const query: Queryable['query'] = vi.fn(async (text: string, params?: unknown[]) => {
    let rows: Row[] = []
    const user = params?.[0]
    if (text.includes('transaction_isolation')) rows = [{ isolation: 'read committed' }]
    else if (text === YIDA_SUBJECT_ENSURE) rows = []
    else if (text === YIDA_SUBJECT_SHARE) rows = [{ subject_id: params?.[0], version: '1' }]
    else if (text.includes('pg_current_xact_id')) rows = [{ xid: 'synthetic-stable-xid' }]
    else if (text.includes('pg_advisory_xact_lock')) rows = [{}]
    else if (/FROM user_roles\b/u.test(text)) rows = [{ role_id: 'admin' }]
    else if (/FROM role_permissions\b|FROM user_permissions\b/u.test(text)) rows = []
    else if (/FROM users\b/u.test(text)) rows = [{ id: user, role: 'admin', is_active: true, activation_status: 'activated', permissions: [] }]
    else if (/FROM user_orgs\b/u.test(text)) rows = [{ user_id: user, org_id: params?.[1], is_active: true }]
    else if (/FROM user_namespace_admissions\b/u.test(text)) rows = []
    else if (text.includes('FROM integration_yida_initialization_anchor')) rows = [{ slot: 1, command_id: commandId, owner_id: actor.actorId, tenant_id: actor.tenantId, workspace_id: null }]
    else if (text.includes('FROM integration_yida_initializations')) rows = []
    else if (text.includes('FROM integration_yida_approved_target')) rows = []
    else throw new Error('Unexpected synthetic query')
    return { rows, rowCount: rows.length }
  })
  const database: YidaInitializationDatabase = { async transaction<T>(work: (trx: Queryable) => Promise<T>) {
    transactions++
    const result = await work({ query })
    options.beforeCommit?.()
    return result
  } }
  const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = []
  const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), init })
    if (String(url) === DINGTALK_OAUTH_ENDPOINT) return (options.respondToken ?? tokenResponse)()
    return (options.respondDefinitions ?? definitionsResponse)()
  }) as unknown as typeof globalThis.fetch
  const runtime = createYidaConnectionTestRuntime({ database, fetch,
    readEnablement: () => Object.hasOwn(options, 'enablement') ? options.enablement : 'true',
    readFormFieldsEnablement: () => formEnablement, readSavedConnectionsEnablement: () => options.savedEnablement ?? 'false' })
  return { runtime, fetchCalls, binding: options.binding ?? createYidaConnectionProbeBinding(),
    setFormEnablement(value: unknown) { formEnablement = value }, get transactions() { return transactions } }
}
async function active(options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options)
  await f.runtime.createPluginCapability().activate(f.binding)
  return f
}
const rejected = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code: `YIDA_CONNECTION_TEST_${code}` })
const base = (outcome = 'ok') => ({ commandId, mode: 'candidate', outcome, tokenIssued: outcome === 'ok',
  tokenRetained: false, externalWriteAttempted: false, canSend: false })

const choice = { fieldId: 'selectField_a', label: '状态', componentName: 'SelectField', parentId: null }
const badOptions: Array<[string, Row]> = [
  ['undefined', { options: undefined }], ['null', { options: null }], ['string', { options: '甲' }], ['empty', { options: Object.freeze([]) }],
  ['65 entries', { options: Object.freeze(Array.from({ length: 65 }, (_, n) => `v${n}`)) }], ['duplicate', { options: Object.freeze(['甲', '甲']) }],
  ['number', { options: Object.freeze([1]) }], ['hole', { options: Object.freeze(new Array(1)) }], ['padded', { options: Object.freeze(['甲 ']) }],
  ['too long', { options: Object.freeze(['x'.repeat(129)]) }], ['control character', { options: Object.freeze(['甲\n乙']) }],
  ['proxy', { options: new Proxy(Object.freeze(['甲']), {}) }],
  ['text control', { componentName: 'TextField', options: Object.freeze(['甲']) }], ['nested field', { parentId: 'tableField_a', options: Object.freeze(['甲']) }],
]

describe('YiDa connection test — form-definition read (runtime)', () => {
  it.each([undefined, 'false', 'TRUE', ' true', '1', true])('form switch %j: a named form is DISABLED before any transaction or fetch', async value => {
    const f = await active({ formEnablement: value })
    await rejected(f.runtime.test(actor, input()), 'DISABLED')
    expect([f.transactions, f.fetchCalls.length]).toEqual([0, 0])
    expect(f.runtime.formFieldsReadEnabled()).toBe(false)
  })
  it('the plain test is unchanged while the form switch is off: no formRead key, one exchange', async () => {
    const f = await active({ formEnablement: undefined })
    const { form: _form, ...plain } = input()
    expect(await f.runtime.test(actor, plain as YidaConnectionTestInput)).toEqual(base())
    expect(f.fetchCalls.map(call => call.url)).toEqual([DINGTALK_OAUTH_ENDPOINT])
  })
  it('switch ON: one exchange, then one GET of the fixed definitions path; the view carries fields, never the token', async () => {
    const f = await active()
    expect(f.runtime.formFieldsReadEnabled()).toBe(true)
    const result = await f.runtime.test(actor, input())
    expect(result).toEqual({ ...base(), formRead: { outcome: 'ok', fields: [
      { fieldId: 'textField_proj01', label: '项目号', componentName: 'TextField', parentId: null },
      { fieldId: 'numberField_qty01', label: '数量', componentName: 'NumberField', parentId: null },
    ] } })
    expect(Object.isFrozen(result) && Object.isFrozen(result.formRead) && Object.isFrozen(result.formRead?.fields)).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/synthetic-access-token|synthetic-system-token|synthetic-secret/u)
    expect(f.fetchCalls).toHaveLength(2)
    const read = new URL(f.fetchCalls[1].url)
    expect(read.origin + read.pathname).toBe(FORM_FIELDS)
    expect(Object.fromEntries(read.searchParams)).toEqual(form())
    expect(f.fetchCalls[1].init?.method).toBe('GET')
    expect((f.fetchCalls[1].init?.headers as Row)['x-acs-dingtalk-access-token']).toBe('synthetic-access-token')
  })
  it('carries the options of a choice field as a frozen copy; a receipt without them (older plugin) still parses', async () => {
    const definition = (props?: Row) => ({ fieldId: 'selectField_a', label: '状态', componentName: 'SelectField', behavior: 'NORMAL', ...(props ? { props } : {}) })
    const field = { fieldId: 'selectField_a', label: '状态', componentName: 'SelectField', parentId: null }
    const f = await active({ savedEnablement: 'true',
      respondDefinitions: () => Response.json({ success: true, result: [definition({ dataSource: [{ text: '甲', value: '甲' }, { value: '乙' }] })] }) })
    const read = (await f.runtime.test(actor, input())).formRead
    expect(read).toEqual({ outcome: 'ok', fields: [{ ...field, options: ['甲', '乙'] }] })
    expect(Object.isFrozen(read?.fields[0].options)).toBe(true)
    const { appType, formUuid, systemToken, userId } = form()
    const matches = (extra: Row) => f.runtime.hasVerifiedFormRead(actor, {
      commandId, material: { ...pair, systemToken, userId }, attestation: {},
      draft: { config: { target: { appType, formUuid }, fieldMap: [{ target: field.fieldId, type: 'string' }],
        fieldCatalog: [{ id: field.fieldId, control: 'select', ...extra }] } },
    }, true)
    expect(matches({ options: ['乙', '甲'] })).toBe(true)
    expect(matches({ options: ['甲', '丙'] })).toBe(false)
    expect(matches({})).toBe(false)
    const selection = { mode: 'raw' }
    expect(matches({ selection })).toBe(true)
    expect(matches({ selection, options: ['甲', '丙'] })).toBe(true)
    expect(matches({ selection, control: 'radio' })).toBe(false)
    const older = await active({ respondDefinitions: () => Response.json({ success: true, result: [definition()] }) })
    const [plain] = (await older.runtime.test(actor, input())).formRead!.fields
    expect(plain).toEqual(field)
    expect(Object.hasOwn(plain, 'options')).toBe(false)
  })
  it('only proves top-level supported controls with their observed types for initialization', async () => {
    const supported = [
      ['name', 'TextField', 'text'], ['notes', 'TextareaField', 'text'], ['quantity', 'NumberField', 'number'],
      ['priority', 'SelectField', 'select'], ['choice', 'RadioField', 'radio'],
      ['tags', 'MultiSelectField', 'multiSelect'], ['boxes', 'CheckboxField', 'checkbox'],
    ] as const
    const definitions = [
      ...supported.map(([fieldId, componentName]) => ({ fieldId, componentName, behavior: 'NORMAL', required: fieldId === 'boxes' })),
      { fieldId: 'unmappedText', componentName: 'TextField', behavior: 'NORMAL' },
      { fieldId: 'unmappedNumber', componentName: 'NumberField', behavior: 'NORMAL' },
      { fieldId: 'computed', componentName: 'FormulaField', behavior: 'NORMAL' },
      { fieldId: 'custom', componentName: '只读展示' },
      { fieldId: 'table', componentName: 'TableField', behavior: 'NORMAL', children: JSON.stringify([{ fieldId: 'child', componentName: 'TextField', behavior: 'NORMAL' }]) },
      { fieldId: 'readonly', componentName: 'TextField', behavior: 'READONLY' },
    ]
    const f = await active({ savedEnablement: 'true', respondDefinitions: () => Response.json({ success: true, result: definitions }) })
    expect((await f.runtime.test(actor, input())).formRead?.outcome).toBe('ok')

    const { appType, formUuid, systemToken, userId } = form()
    const missing = vi.fn()
    const verify = (fieldMap: Row[], fieldCatalog: Row[], settings = false) => f.runtime.hasVerifiedFormRead(actor, {
      commandId, material: { ...pair, systemToken, userId },
      draft: { config: { target: { appType, formUuid }, fieldMap, fieldCatalog } }, attestation: {},
    }, settings, missing)
    const fieldMap = supported.map(([target, , control]) => ({ target, type: control === 'number' ? 'number' : 'string', required: target === 'boxes' }))
    const fieldCatalog = supported.map(([id, , control]) => ({ id, control, required: id === 'boxes' }))
    expect(verify(fieldMap, fieldCatalog)).toBe(true)
    expect(verify(fieldMap.slice(-1), fieldCatalog.slice(-1))).toBe(true)
    expect(missing).not.toHaveBeenCalled()
    expect(verify(fieldMap.slice(0, -1), fieldCatalog.slice(0, -1))).toBe(false)
    expect(missing).toHaveBeenCalledWith(6)
    expect(verify(fieldMap, fieldCatalog.map(field => ({ ...field, required: false })))).toBe(false)
    expect(verify(fieldMap.map(field => ({ ...field, required: false })), fieldCatalog)).toBe(false)
    expect(verify(fieldMap.slice(0, -1), fieldCatalog)).toBe(false)
    // The form may expose additional writable controls that the registered mapping leaves unused.
    expect(verify(fieldMap.slice(-1), fieldCatalog.slice(-1), true)).toBe(true)
    expect(verify(fieldMap, fieldCatalog, true)).toBe(true)
    expect(verify(fieldMap, fieldCatalog.filter(field => field.id !== 'boxes'), true)).toBe(false)
    expect(verify(fieldMap, fieldCatalog.map(field => ({ ...field, required: false })), true)).toBe(false)
    expect(verify(fieldMap, fieldCatalog.map(field => field.id === 'boxes' ? { ...field, control: 'multiSelect' } : field), true)).toBe(false)
    expect(verify([{ target: 'tags', type: 'number' }], fieldCatalog, true)).toBe(false)
    expect(verify([{ target: 'quantity', type: 'string' }], fieldCatalog)).toBe(false)
    expect(verify(fieldMap, [{ id: 'priority', control: 'text' }])).toBe(false)
    for (const id of ['computed', 'custom', 'child', 'readonly', 'unread']) {
      expect(verify([{ target: id, type: 'string' }], fieldCatalog)).toBe(false)
      expect(verify(fieldMap, [{ id, control: 'text' }])).toBe(false)
    }
  })
  it('a rejected pair never reads the form; a rejected form read keeps the pair ok', async () => {
    const pair = await active({ respondToken: () => new Response('{}', { status: 401 }) })
    expect(await pair.runtime.test(actor, input())).toEqual({ ...base('upstream_rejected'), formRead: { outcome: 'not_attempted', fields: [] } })
    expect(pair.fetchCalls.map(call => call.url)).toEqual([DINGTALK_OAUTH_ENDPOINT])
    const read = await active({ respondDefinitions: () => new Response('{"code":"Forbidden"}', { status: 403 }) })
    expect(await read.runtime.test(actor, input())).toEqual({ ...base(), formRead: { outcome: 'upstream_rejected', fields: [],
      rejection: { category: 'permission_denied', httpStatus: 403, code: 'Forbidden', subcode: null } } })
  })
  // Issue #7062: the refusal reason reaches the view as a closed, values-free record.
  it.each([
    [403, { code: 'Forbidden.AccessDenied.AccessTokenPermissionDenied' }, 'permission_denied', 'Forbidden.AccessDenied.AccessTokenPermissionDenied'],
    [400, { code: 'InvalidParameter' }, 'invalid_request', 'InvalidParameter'],
    [200, { code: 'accessKeyNotMatch' }, 'invalid_request', 'accessKeyNotMatch'],
    [400, { code: 'UnknownVendorError' }, 'invalid_request', null],
    [404, {}, 'not_found', null],
    [429, { code: 'Throttling.Api' }, 'throttled', 'Throttling.Api'],
  ])('issue #7062: HTTP %i keeps its category and code in the view, never the message', async (status, fields, category, code) => {
    const f = await active({ respondDefinitions: () => new Response(JSON.stringify({ ...fields, message: 'synthetic-upstream-message' }), { status }) })
    const result = await f.runtime.test(actor, input())
    expect(result.formRead).toEqual({ outcome: 'upstream_rejected', fields: [], rejection: { category, httpStatus: status, code, subcode: null } })
    expect(Object.isFrozen(result.formRead?.rejection)).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/synthetic-upstream-message|synthetic-access-token|synthetic-system-token|synthetic-user|synthetic-secret/u)
    expect(f.fetchCalls).toHaveLength(2)
  })
  it('issue #7062: an older plugin receipt without a rejection still parses (the generic copy stays on the page)', async () => {
    const binding = Object.freeze({ createConnectionProbe: () => Object.freeze({
      async probe() { return Object.freeze({ outcome: 'ok' }) },
      async probeForm() { return Object.freeze({ outcome: 'ok', form: Object.freeze({ outcome: 'upstream_rejected' }) }) },
    }) })
    const f = await active({ binding: binding as unknown as YidaConnectionTestRuntimeBinding })
    expect(await f.runtime.test(actor, input())).toEqual({ ...base(), formRead: { outcome: 'upstream_rejected', fields: [] } })
  })
  it.each([
    ['path traversal appType', { ...form(), appType: 'APP/../x' }],
    ['query in formUuid', { ...form(), formUuid: 'FORM?x=1' }],
    ['padded systemToken', { ...form(), systemToken: 'synthetic-system-token ' }],
    ['control in userId', { ...form(), userId: 'synthetic\nuser' }],
    ['extra key', { ...form(), organizationId: 'x' }],
    ['missing userId', { appType: 'APP_A', formUuid: 'FORM-A', systemToken: 'x' }],
  ])('%s is INPUT before any transaction or fetch', async (_name, bad) => {
    const f = await active()
    await rejected(f.runtime.test(actor, input({ form: bad })), 'INPUT')
    expect([f.transactions, f.fetchCalls.length]).toEqual([0, 0])
  })
  it('the form switch turned off after authorization stops the run before the exchange', async () => {
    let f: ReturnType<typeof fixture> | undefined
    f = await active({ beforeCommit: () => f?.setFormEnablement('false') })
    await rejected(f.runtime.test(actor, input()), 'DISABLED')
    expect(f.transactions).toBe(1)
    expect(f.fetchCalls).toHaveLength(0)
  })
  it('a plugin probe without probeForm is INACTIVE for a named form and never fetches', async () => {
    const binding = Object.freeze({ createConnectionProbe: () => Object.freeze({ async probe() { return Object.freeze({ outcome: 'ok' }) } }) })
    const f = await active({ binding: binding as unknown as YidaConnectionTestRuntimeBinding })
    await rejected(f.runtime.test(actor, input()), 'INACTIVE')
    expect(f.fetchCalls).toHaveLength(0)
  })
  it.each([
    ['token-bearing receipt', { outcome: 'ok', accessToken: 'x', form: Object.freeze({ outcome: 'not_attempted' }) }],
    ['ok form without fields', { outcome: 'ok', form: Object.freeze({ outcome: 'ok' }) }],
    ['fields on a failed read', { outcome: 'ok', form: Object.freeze({ outcome: 'upstream_rejected', fields: Object.freeze([]) }) }],
    ['form read after a rejected pair', { outcome: 'upstream_rejected', form: Object.freeze({ outcome: 'upstream_rejected' }) }],
    ['field with an extra key', { outcome: 'ok', form: Object.freeze({ outcome: 'ok', fields: Object.freeze([Object.freeze({ fieldId: 'textField_a', label: '', componentName: 'TextField', parentId: null, value: 'x' })]) }) }],
    ...badOptions.map(([name, extra]) => [`options: ${name}`, { outcome: 'ok', form: Object.freeze({ outcome: 'ok',
      fields: Object.freeze([Object.freeze({ ...choice, ...extra })]) }) }] as [string, Row]),
    ['options that are not frozen', { outcome: 'ok', form: Object.freeze({ outcome: 'ok', fields: Object.freeze([Object.freeze({ ...choice, options: ['甲'] })]) }) }],
    ['unfrozen form', { outcome: 'ok', form: { outcome: 'not_attempted' } }],
    ['rejection on an unreachable read', { outcome: 'ok', form: Object.freeze({ outcome: 'unreachable',
      rejection: Object.freeze({ category: 'server_error', httpStatus: 500, code: null, subcode: null }) }) }],
    ['rejection with an unknown category', { outcome: 'ok', form: Object.freeze({ outcome: 'upstream_rejected',
      rejection: Object.freeze({ category: 'other', httpStatus: 400, code: null, subcode: null }) }) }],
    ['rejection with free text as code', { outcome: 'ok', form: Object.freeze({ outcome: 'upstream_rejected',
      rejection: Object.freeze({ category: 'invalid_request', httpStatus: 400, code: 'user synthetic not found', subcode: null }) }) }],
    ['rejection with an extra message key', { outcome: 'ok', form: Object.freeze({ outcome: 'upstream_rejected',
      rejection: Object.freeze({ category: 'invalid_request', httpStatus: 400, code: null, subcode: null, message: 'x' }) }) }],
    ['free text as a parser reason', { outcome: 'ok', form: Object.freeze({ outcome: 'upstream_rejected', parseFailure: 'a private message',
      rejection: Object.freeze({ category: 'unexpected_response', httpStatus: 200, code: null, subcode: null }) }) }],
    ['unfrozen rejection', { outcome: 'ok', form: Object.freeze({ outcome: 'upstream_rejected',
      rejection: { category: 'invalid_request', httpStatus: 400, code: null, subcode: null } }) }],
    ['rejection with a bad status', { outcome: 'ok', form: Object.freeze({ outcome: 'upstream_rejected',
      rejection: Object.freeze({ category: 'invalid_request', httpStatus: 4000, code: null, subcode: null }) }) }],
  ])('a malformed plugin receipt (%s) is UNAVAILABLE and nothing of it reaches the view', async (_name, receipt) => {
    const binding = Object.freeze({ createConnectionProbe: () => Object.freeze({
      async probe() { return Object.freeze({ outcome: 'ok' }) },
      async probeForm() { return Object.freeze(receipt) },
    }) })
    const f = await active({ binding: binding as unknown as YidaConnectionTestRuntimeBinding })
    await rejected(f.runtime.test(actor, input()), 'UNAVAILABLE')
  })
})

// Issue #7062: the owner HTTP context rewrites ordinary log lines to YIDA_OWNER_HTTP_{LEVEL}; the result line is written
// outside it, with the server correlation id and closed outcome fields only.
describe('YiDa connection test — result log line (issue #7062)', () => {
  // Spy where every Logger level method hands its (level, message, meta) to winston, i.e. after the owner-surface
  // rewrite would have happened and independent of the test LOG_LEVEL.
  type Line = { level: unknown; message: unknown; meta: Record<string, unknown> }
  let lines: Line[]
  beforeEach(() => {
    lines = []
    vi.spyOn(winston.Logger.prototype, 'log').mockImplementation(function (this: winston.Logger, level: unknown, message: unknown, meta?: unknown) {
      lines.push({ level, message, meta: (meta ?? {}) as Record<string, unknown> })
      return this
    } as never)
  })
  afterEach(() => { vi.restoreAllMocks() })
  const CORRELATION = '6f1c2b1e-0000-4000-8000-00000000c0de'
  const inOwnerContext = <T>(work: () => Promise<T>) => runWithRequestContext({ correlationId: CORRELATION,
    privateObservationSurface: 'yida-owner-http', userId: 'synthetic-owner', tenantId: 'synthetic-tenant' }, work)
  const resultLines = () => lines.filter(line => line.message === YIDA_CONNECTION_TEST_RESULT_LOG)

  it('logs a closed parser reason only on the server, without a field ID or the response', async () => {
    const f = await active({ respondDefinitions: () => Response.json({ success: true, result: [
      { fieldId: 'synthetic_private', componentName: 'TextField' }, { fieldId: 'synthetic_private', componentName: 'TextField' },
    ] }) })
    const result = await inOwnerContext(() => f.runtime.test(actor, input()))
    expect(result.formRead).toEqual({ outcome: 'upstream_rejected', fields: [],
      rejection: { category: 'unexpected_response', httpStatus: 200, code: null, subcode: null } })
    expect(resultLines().map(line => line.meta.parseFailure)).toEqual(['duplicate_field_id'])
    expect(JSON.stringify(resultLines())).not.toContain('synthetic_private')
  })

  it('a rejected read logs category, status and code with the correlation id; no private value', async () => {
    const f = await active({ respondDefinitions: () => new Response(JSON.stringify({
      code: 'Forbidden.AccessDenied.AccessTokenPermissionDenied', message: 'synthetic-upstream-message', requestid: 'synthetic-request-id' }), { status: 403 }) })
    await inOwnerContext(() => f.runtime.test(actor, input()))
    const found = resultLines()
    expect(found).toHaveLength(1)
    expect(found[0].level).toBe('warn')
    expect(found[0].meta).toEqual({ correlation_id: CORRELATION, outcome: 'ok', formReadOutcome: 'upstream_rejected',
      rejectionCategory: 'permission_denied', upstreamHttpStatus: 403,
      upstreamCode: 'Forbidden.AccessDenied.AccessTokenPermissionDenied', upstreamSubcode: null })
    expect(lines.some(line => line.message === 'YIDA_OWNER_HTTP_WARN' || line.message === 'YIDA_OWNER_HTTP_INFO')).toBe(false)
    const text = JSON.stringify(lines)
    for (const secret of ['synthetic-upstream-message', 'synthetic-request-id', 'synthetic-access-token', 'synthetic-system-token',
      'synthetic-user', 'synthetic-app', 'synthetic-secret', 'APP_SYNTHETIC01', 'FORM-SYNTHETIC-01', 'synthetic-owner', 'synthetic-tenant']) {
      expect(text).not.toContain(secret)
    }
  })
  it('a successful read logs only counts, with mappable controls counted independently', async () => {
    const f = await active({ respondDefinitions: () => Response.json({ success: true, result: [
      { fieldId: 'observed_text', componentName: 'TextField', behavior: 'NORMAL' },
      { fieldId: 'observed_table', componentName: 'TableField', behavior: 'NORMAL' },
      { fieldId: 'observed_missing', componentName: 'RadioField' },
      { fieldId: 'observed_choice', componentName: 'SelectField', behavior: 'NORMAL', props: { dataSource: [{ value: 'synthetic-option' }] } },
      { fieldId: 'observed_hidden', componentName: 'TextField', behavior: 'HIDDEN' },
    ] }) })
    const result = await inOwnerContext(() => f.runtime.test(actor, input()))
    expect(JSON.stringify(result)).toContain('synthetic-option')
    expect(JSON.stringify(lines)).not.toContain('synthetic-option')
    const found = resultLines()
    expect(found).toHaveLength(1)
    expect(found[0].level).toBe('info')
    expect(found[0].meta).toEqual({ correlation_id: CORRELATION, outcome: 'ok', formReadOutcome: 'ok', fieldCount: 5,
      mappableFieldCount: 2, topLevelMissingBehaviorCount: 1, topLevelNonEditableCount: 1 })
  })
  it('outside a request the correlation id is null; a non-UUID correlation id is never copied', async () => {
    const f = await active({ respondDefinitions: () => new Response('{}', { status: 500 }) })
    await f.runtime.test(actor, input())
    expect(resultLines().map(line => line.meta.correlation_id)).toEqual([null])
    lines.length = 0
    const g = await active()
    await runWithRequestContext({ correlationId: 'synthetic-free-text correlation' }, () => g.runtime.test(actor, input()))
    expect(resultLines().map(line => line.meta.correlation_id)).toEqual([null])
  })
  it('a rejected pair logs outcome and not_attempted; a refusal before the exchange logs nothing', async () => {
    const pair = await active({ respondToken: () => new Response('{}', { status: 401 }) })
    await inOwnerContext(() => pair.runtime.test(actor, input()))
    expect(resultLines().map(line => [line.meta.outcome, line.meta.formReadOutcome])).toEqual([['upstream_rejected', 'not_attempted']])
    lines.length = 0
    const off = await active({ formEnablement: 'false' })
    await rejected(inOwnerContext(() => off.runtime.test(actor, input())), 'DISABLED')
    expect(resultLines()).toHaveLength(0)
  })
})

// The actual router: the `form` key exists only while the port reports the form switch ON.
const ready = () => ({ commandId, status: 'ready', draft: null, canSend: false, tokenIssued: false, externalWriteAttempted: false })
function port(result: unknown, formOn: boolean) {
  const calls: unknown[] = []
  const value: YidaConnectionTestHttpPort = {
    async test(_owner, received) { calls.push(received); return result },
    connectionTestEnabled() { return true },
    formFieldsReadEnabled() { return formOn },
  }
  return { value, calls }
}
const initPort: YidaInitializationHttpPort = { async status() { return ready() }, async initialize() { return ready() } }
async function dispatch(method: string, url: string, payload: unknown, connection: YidaConnectionTestHttpPort,
  headers: Record<string, string> = {}) {
  const req = Object.assign(new EventEmitter(), { method, url, originalUrl: PREFIX + url, headers, query: {}, body: payload,
    user: { id: actor.actorId }, authenticatedTenantId: actor.tenantId, aborted: false })
  let status = 0
  const owner = { sendEnabled: () => false } as unknown as YidaOwnerHttpPort
  const router = createIntegrationYidaOwnerRouter(owner, initPort, connection)
  const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, setHeader() {},
    status(value: number) { status = value; return this }, json(_body: unknown) {} })
  const result = await new Promise<unknown>((resolve, reject) => {
    res.json = (sent: unknown) => { res.writableEnded = true; resolve(sent) }
    yidaOwnerNoStoreMiddleware(req as unknown as Request, res as unknown as Response, () => {
      router(req as unknown as Request, res as unknown as Response, reject)
    })
  })
  return { status, result }
}
const body = (withForm = true) => ({ commandId, mode: 'candidate', material: { appKey: 'synthetic-app', appSecret: 'synthetic-secret' },
  ...(withForm ? { form: form() } : {}) })
const fields = [{ fieldId: 'textField_proj01', label: '项目号', componentName: 'TextField', parentId: null }]

describe('YiDa connection test — form-definition read (HTTP contract)', () => {
  it('switch OFF: a form key is a plain 400 before the port; the reply has no formFieldsReadEnabled key', async () => {
    const f = port(base(), false)
    expect(await dispatch('POST', '/initialization/connection-test', body(), f.value)).toEqual({ status: 400, result: { ok: false, error: { code: 'YIDA_OWNER_HTTP_INPUT' } } })
    expect(f.calls).toHaveLength(0)
    const status = await dispatch('GET', '/initialization', undefined, f.value)
    expect(status.status).toBe(200)
    expect(Object.keys((status.result as { data: Row }).data)).not.toContain('formFieldsReadEnabled')
  })
  it('switch ON: the form reaches the port, the closed view carries formRead, and the reply shows the bit', async () => {
    const f = port({ ...base(), formRead: { outcome: 'ok', fields } }, true)
    expect(await dispatch('POST', '/initialization/connection-test', body(), f.value))
      .toEqual({ status: 200, result: { ok: true, data: { ...base(), formRead: { outcome: 'ok', fields } } } })
    expect(f.calls).toEqual([body()])
    const status = await dispatch('GET', '/initialization', undefined, f.value)
    expect((status.result as { data: Row }).data.formFieldsReadEnabled).toBe(true)
  })
  it('switch ON without a form: the plain view, and a stray formRead from the port is refused', async () => {
    expect((await dispatch('POST', '/initialization/connection-test', body(false), port(base(), true).value)).result)
      .toEqual({ ok: true, data: base() })
    const stray = await dispatch('POST', '/initialization/connection-test', body(false), port({ ...base(), formRead: { outcome: 'ok', fields } }, true).value)
    expect(stray.status).toBe(503)
  })
  it.each([
    ['bad appType', { ...form(), appType: 'APP/x' }],
    ['padded systemToken', { ...form(), systemToken: ' x' }],
    ['extra key', { ...form(), extra: 1 }],
  ])('switch ON: %s is a 400 before the port', async (_name, bad) => {
    const f = port(base(), true)
    expect((await dispatch('POST', '/initialization/connection-test', { ...body(false), form: bad }, f.value)).status).toBe(400)
    expect(f.calls).toHaveLength(0)
  })
  it('issue #7062: a closed rejection passes through the router; a malformed one is refused', async () => {
    const rejection = { category: 'permission_denied', httpStatus: 403, code: 'Forbidden.AccessDenied', subcode: null }
    const view = { ...base(), formRead: { outcome: 'upstream_rejected', fields: [], rejection } }
    const current = { 'x-metasheet-yida-form-read-version': '2' }
    expect(await dispatch('POST', '/initialization/connection-test', body(), port(view, true).value, current))
      .toEqual({ status: 200, result: { ok: true, data: view } })
    const legacy = { status: 200, result: { ok: true, data: { ...base(), formRead: { outcome: 'upstream_rejected', fields: [] } } } }
    expect(await dispatch('POST', '/initialization/connection-test', body(), port(view, true).value)).toEqual(legacy)
    expect(await dispatch('POST', '/initialization/connection-test', body(), port(view, true).value,
      { 'x-metasheet-yida-form-read-version': '3' })).toEqual(legacy)
    for (const bad of [
      { ...rejection, message: 'synthetic-upstream-message' },
      { ...rejection, category: 'other' },
      { ...rejection, code: 'has space' },
      { ...rejection, httpStatus: '403' },
    ]) {
      const refused = await dispatch('POST', '/initialization/connection-test', body(),
        port({ ...base(), formRead: { outcome: 'upstream_rejected', fields: [], rejection: bad } }, true).value)
      expect(refused.status).toBe(503)
    }
    const misplaced = await dispatch('POST', '/initialization/connection-test', body(),
      port({ ...base(), formRead: { outcome: 'timeout', fields: [], rejection } }, true).value)
    expect(misplaced.status).toBe(503)
  })
  it('sends field options only to a page that asks for them; a malformed list is refused for every page', async () => {
    const view = { ...base(), formRead: { outcome: 'ok', fields: [{ ...choice, required: true, options: ['甲', '乙'] }] } }
    const without = { ...base(), formRead: { outcome: 'ok', fields: [{ ...choice, required: true }] } }
    const send = (sent: unknown, headers?: Record<string, string>) => dispatch('POST', '/initialization/connection-test', body(), port(sent, true).value, headers)
    const asks = { 'x-metasheet-yida-form-read-version': '2', 'x-metasheet-yida-form-read-options': '1' }
    expect((await send(view, asks)).result).toEqual({ ok: true, data: view })
    expect((await send(without, asks)).result).toEqual({ ok: true, data: without })
    // A page opened before the upgrade parses a closed key set.
    for (const headers of [{}, { 'x-metasheet-yida-form-read-version': '2' }, { 'x-metasheet-yida-form-read-options': 'true' }]) {
      expect((await send(view, headers)).result).toEqual({ ok: true, data: without })
    }
    for (const [name, extra] of badOptions) {
      const bad = { ...base(), formRead: { outcome: 'ok', fields: [{ ...choice, ...extra }] } }
      for (const headers of [{}, asks]) expect((await send(bad, headers)).status, name).toBe(503)
    }
  })
  it('a port view with a malformed field is refused (no field text leaks through an unchecked shape)', async () => {
    const f = port({ ...base(), formRead: { outcome: 'ok', fields: [{ ...fields[0], value: 'x' }] } }, true)
    expect((await dispatch('POST', '/initialization/connection-test', body(), f.value)).status).toBe(503)
  })
})
