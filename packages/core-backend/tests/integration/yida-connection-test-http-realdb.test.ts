// Owner-run YiDa 测试连接 (ADR adr-yida-connection-test-20261028), positive path on real PostgreSQL:
// a fresh synthetic schema (migrations 090-096 + the live-ACL tables), the actual server anchor
// provisioner, live ACL, RC transaction, host runtime, plugin probe and router over loopback HTTP.
// The authenticated principal is injected after the route's own JWT position (the real JWT boundary
// for this path is proved in yida-host-connection-test-realdb.test.ts); the DingTalk fetch is an
// in-process synthetic sink, so no socket leaves the process. Every value is synthetic.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import express from 'express'
import { Pool, type PoolClient } from 'pg'
import winston from 'winston'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { YIDA_SUBJECT_ENSURE } from '../utils/yida-subject-version'
import { lockYidaInitializationSlot, provisionYidaInitializationAnchor, type YidaInitializationDatabase } from '../../src/integration/yida-initialization-bootstrap'
import { createYidaConnectionTestRuntime, type YidaConnectionTestRuntimeBinding } from '../../src/integration/yida-connection-test-runtime'
import { createYidaInitializationRuntime, type YidaInitializationRuntimeBinding } from '../../src/integration/yida-initialization-runtime'
import { createYidaSavedConnectionResolver, createYidaSavedConnectionRuntime, type YidaSavedConnectionMaterial } from '../../src/integration/yida-saved-connection-runtime'
import { createYidaOwnerRuntime, type YidaOwnerRuntimeBinding } from '../../src/integration/yida-owner-runtime'
import { checkYidaSetting, createYidaTargetSettings } from '../../src/integration/yida-target-settings'
import type { YidaSheetSourceDependencies } from '../../src/integration/yida-sheet-source'
import { createYidaSourceBindingReauthorizer, createYidaSourceReauthorizationHostDependencies } from '../../src/integration/yida-source-reauthorization-host'
import { YIDA_GENERATED_LAYOUT_UP_SQL } from '../../src/db/migrations/zzzz20261108120000_create_integration_yida_generated_layout'
import { YIDA_ACK_BUSINESS_TIMEZONE_UP_SQL } from '../../src/db/migrations/zzzz20261126202000_pin_yida_ack_business_timezone'
import { YIDA_TARGET_SETTINGS_UP_SQL } from '../../src/db/migrations/zzzz20261215110000_create_integration_yida_target_settings'
import { YIDA_MATERIAL_REVIEWS_DOWN_SQL, YIDA_MATERIAL_REVIEWS_UP_SQL } from '../../src/db/migrations/zzzz20261217120000_create_integration_yida_material_reviews'
import { YIDA_TARGET_REANCHORS_UP_SQL } from '../../src/db/migrations/zzzz20261227210000_create_integration_yida_target_reanchors'
import { YIDA_CONFIG_ACTIONS_DOWN_SQL, YIDA_CONFIG_ACTIONS_UP_SQL } from '../../src/db/migrations/zzzz20261228100000_create_integration_yida_config_actions'
import { createYidaSetupDraftRuntime } from '../../src/integration/yida-setup-draft-runtime'
import { YIDA_TARGET_EDIT_DRAFTS_DOWN_SQL, YIDA_TARGET_EDIT_DRAFTS_UP_SQL } from '../../src/db/migrations/zzzz20261230100000_create_integration_yida_target_edit_drafts'
import { YIDA_TARGET_SETTING_CLOSED_REASON_DOWN_SQL, YIDA_TARGET_SETTING_CLOSED_REASON_UP_SQL } from '../../src/db/migrations/zzzz20261229100000_add_integration_yida_target_setting_closed_reason'
import { YIDA_SEND_RETRY_EVENTS_UP_SQL } from '../../src/db/migrations/zzzz20261215120000_create_integration_yida_send_retry_events'
import { YIDA_MULTI_TARGET_UP_SQL } from '../../src/db/migrations/zzzz20261103130000_add_integration_yida_multi_target_slots'
import { YIDA_SAVED_CONNECTIONS_UP_SQL } from '../../src/db/migrations/zzzz20261204100000_create_integration_yida_saved_connections'
import { YIDA_SAVED_CONNECTION_ORGANIZATION_UP_SQL } from '../../src/db/migrations/zzzz20261205100000_allow_integration_yida_saved_connection_without_organization'
import { YIDA_OWNER_HTTP_PREFIX as PREFIX } from '../../src/integration/yida-owner-http-observation'
import { createIntegrationYidaOwnerRouter, yidaOwnerJsonOnlyMiddleware, yidaOwnerNoStoreMiddleware,
  type YidaOwnerHttpPort } from '../../src/routes/integration-yida-owner'
import { correlationIdMiddleware } from '../../src/middleware/correlation'
import { Logger } from '../../src/core/logger'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'

const root = path.resolve(__dirname, '..', '..', '..', '..')
const requireCjs = createRequire(import.meta.url)
const importNative = requireCjs('../utils/yida-native-module-import.cjs') as (url: string) => Promise<Record<string, unknown>>
// Literal on purpose: never imported from the exchange module.
const DINGTALK_OAUTH_ENDPOINT = 'https://api.dingtalk.com/v1.0/oauth2/accessToken'
const DINGTALK_FIELDS_ENDPOINT = 'https://api.dingtalk.com/v1.0/yida/forms/formFields'
const secondForm = 'FORM-SYNTHETIC-B'
const secondFields = [{ fieldId: 'textField_proj02', label: '项目号', componentName: 'TextField' }]
const owner = Object.freeze({ actorId: 'synthetic-probe-owner', tenantId: 'synthetic-probe-tenant', workspaceId: null })
const secondAdmin = Object.freeze({ ...owner, actorId: 'synthetic-probe-second-admin' })
const otherCommand = '99999999-9999-4999-8999-999999999999'
// Invisible test characters are built from code units at run time, so the source holds neither a raw
// invisible character nor an escape that an editor could rewrite into one.
const codeUnit = (code: number) => String.fromCharCode(code)
const pair = () => ({ appKey: 'synthetic-probe-app-key', appSecret: 'synthetic-probe-app-secret' })
const ident = (value: string) => { if (!/^[a-z][a-z0-9_]*$/u.test(value)) throw new Error('OWNED_SCHEMA_REQUIRED'); return `"${value}"` }
type Row = Record<string, unknown>
type Result = { status: number; headers: Record<string, string | string[] | undefined>; body: Row }

it('sentinel: connection-test real-DB proof requires EXPECT_DB=1 and a dedicated DATABASE_URL', () => {
  expect(process.env.EXPECT_DB).toBe('1')
  expect(Boolean(process.env.DATABASE_URL)).toBe(true)
})
const realdb = process.env.EXPECT_DB === '1' && process.env.DATABASE_URL ? describe : describe.skip
realdb('YiDa connection test — anchor owner, live ACL, one synthetic token exchange, no write (real PG)', () => {
  let pool: Pool, admin: PoolClient, schema = '', ddl: string, server: Server | undefined
  let createProbeBinding: () => YidaConnectionTestRuntimeBinding
  let createInitBinding: (options: { security: { encrypt(v: string): Promise<string>; decrypt(v: string): Promise<string> } }) => YidaInitializationRuntimeBinding
  let example: () => { config: unknown; text: string }
  let principal: { actorId: string; tenantId: string } = owner
  let enablement: unknown = 'false', tokenOutcome: 'ok' | 'reject' | 'unreachable' | 'lose-read' = 'ok'
  const components = Array.from({ length: 5 }, (_, i) => ({
    fieldId: 'textField_col' + i, label: '列' + (i + 1), componentName: 'TextField', required: i === 0,
  }))
  const columns = ['projectNo', 'componentCode', 'componentName', 'specification', 'material']
    .map((source, i) => ({ fieldId: 'source' + i, source }))
  const qty = { fieldId: 'numberField_qty', label: '数量', componentName: 'NumberField', required: true }
  // #7366: one multi-choice component, fed by the sheet's plain `memo` column through a value mapping.
  const flags = { fieldId: 'checkboxField_flags', label: '标记', componentName: 'CheckboxField', required: true }
  const fields = [...columns.map(c => ({ id: c.fieldId, type: 'string' })), { id: 'plmQty', type: 'number' },
    { id: 'source5', type: 'string' }, { id: 'source6', type: 'string' },
    { id: 'memo', type: 'string' }, { id: 'line', type: 'string', property: { stockPreparation: { key: true } } }]
  const delivered: Row[] = []
  let editSwitch = 'false'
  let multi = false, readable = true, sheetLive = true
  let controls = components, loseReceipt = false, reviewExport = true, ownerSend = true
  let observeSourceLocks: (() => Promise<void>) | undefined
  let afterTargetVerification: (() => Promise<void>) | undefined
  let beforeCommit: (() => Promise<void>) | undefined
  let duringTokenExchange: (() => Promise<void>) | undefined
  let beforeReviewLock: (() => Promise<void>) | undefined
  let hiddenAtReview: string | undefined
  const sheetId = 'synthetic-sheet'
  const sheet: YidaSheetSourceDependencies = {
    async resolveAccess() { return { userId: principal.actorId, isAdminRole: false, canRead: true, canExport: true, live: sheetLive,
      bounded: false, capabilities: {} } },
    async resolveProjectSheet(_req, id) { return id === sheetId ? { projectNo: 'project' } : null },
    async loadFields() { return fields },
    async readableFieldIds() { return new Set(fields.filter(f => f.id !== 'line' || readable).map(f => f.id)) },
    async loadView(id) {
      if (id !== 'synthetic-view') return null
      return { sheetId, filterInfo: (await admin.query('SELECT filter_info FROM meta_views WHERE id=$1', [id])).rows[0].filter_info }
    },
    async loadRecords() { throw new Error('MUST_NEVER_EXPAND_SELECTION') },
    async loadRecord(id, recordId) { return (await admin.query('SELECT id,data FROM meta_records WHERE sheet_id=$1 AND id=$2', [id, recordId])).rows },
    async loadSelectedRecords(id, ids) {
      // Deliberately not in request order. The projection must match each result by record ID.
      return (await admin.query('SELECT id,data FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[]) ORDER BY id', [id, ids])).rows
    },
    async readableRecordIds(_sheet, _user, _role, ids) { return new Set(ids.filter(id => id !== 'blocked')) },
    filter: { parse: value => value, leaves: () => [{ fieldId: 'source0' }], prune: node => node,
      evaluate: (_node, check) => check({ fieldId: 'source0' }), leafMatches: (_type, value) => value === 'project',
      effectiveType: field => field.type },
  }
  // Re-run the production binding checks against the real registry, view and locked record.
  // This synthetic schema supplies field/row rights and the authority facts normally returned by D21.
  const reauthorizeSourceBinding = createYidaSourceBindingReauthorizer({
    ...createYidaSourceReauthorizationHostDependencies(),
    async lockAuthority(trx, input) {
      await beforeReviewLock?.()
      const result = await trx.query('SELECT data FROM meta_records WHERE sheet_id=$1 AND id=$2 FOR SHARE',
        [input.sheetId, input.recordId])
      const row = result.rows[0] as Row | undefined
      return { permissionCodes: [], isAdmin: false, record: row
        ? { recordId: input.recordId, sheetId: input.sheetId, data: row.data, deletedAt: null } : null }
    },
    async resolveSheetAccess() { return { canRead: true, canExport: reviewExport, live: sheetLive, bounded: false, capabilities: {} } },
    loadFields: (_trx, id) => sheet.loadFields(id),
    async readableFieldIds(_trx, ...args) {
      const allowed = new Set(await sheet.readableFieldIds(...args))
      if (hiddenAtReview) allowed.delete(hiddenAtReview)
      return allowed
    },
    readableRecordIds: (_trx, ...args) => sheet.readableRecordIds(...args),
  })
  let savedEnabled = false
  const fieldReads: URL[] = []
  const stops: Array<() => Promise<void>> = [], sql: string[] = [], tokenBodies: Row[] = [], foreignFetch: string[] = []
  const logs: Array<Record<PropertyKey, unknown>> = []
  let logSpy: ReturnType<typeof vi.spyOn>
  // L4 refuses unless ENCRYPTION_KEY / ENCRYPTION_SALT pass the production checks in every NODE_ENV,
  // and this suite's setup configures neither: beforeAll sets explicit synthetic material for the whole file
  // (only the POST /initialization case needs it; L3 without keys is covered by yida-host-connection-test-realdb).
  let savedEncryption: Array<[string, string | undefined]> = []
  let unreadableMaterial: string | undefined
  const security = Object.freeze({ async encrypt(value: string) { return 'enc:' + Buffer.from(value).toString('base64') },
    async decrypt(value: string) {
      if (value === unreadableMaterial) throw new Error('SYNTHETIC_MATERIAL_UNREADABLE')
      return Buffer.from(value.slice(4), 'base64').toString()
    } })
  const syntheticFetch = (async (url: unknown, init?: RequestInit) => {
    const endpoint = new URL(String(url))
    if (savedEnabled && endpoint.origin + endpoint.pathname === DINGTALK_FIELDS_ENDPOINT
      && init?.method === 'GET' && init.redirect === 'error' && init.body == null
      && new Headers(init.headers).get('x-acs-dingtalk-access-token') === 'synthetic-probe-access-token') {
      fieldReads.push(endpoint)
      return new Response(JSON.stringify({ success: true, result: (multi ? controls : secondFields).map(field => ({ ...field, behavior: 'NORMAL' })) }))
    }
    if (multi && String(url) === 'https://api.dingtalk.com/v1.0/yida/forms/instances' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      delivered.push({ form: body.formUuid, values: JSON.parse(body.formDataJson) })
      if (loseReceipt) throw new TypeError('synthetic receipt lost')
      return new Response(JSON.stringify({ result: 'synthetic-instance' }), { status: 201 })
    }
    if (String(url) !== DINGTALK_OAUTH_ENDPOINT || init?.method !== 'POST' || init.redirect !== 'error') { foreignFetch.push('unexpected'); throw new Error('SYNTHETIC_UNEXPECTED_FETCH') }
    tokenBodies.push(JSON.parse(String(init.body)) as Row)
    await duringTokenExchange?.()
    if (tokenOutcome === 'reject') return new Response('{"code":"synthetic-invalid-client"}', { status: 401 })
    if (tokenOutcome === 'unreachable') throw new TypeError('synthetic fetch failed')
    if (tokenOutcome === 'lose-read') readable = false
    return new Response(JSON.stringify({ accessToken: 'synthetic-probe-access-token', expireIn: 7200 }), { status: 200 })
  }) as typeof fetch
  const database: YidaInitializationDatabase = { async transaction<T>(work: (trx: Queryable) => Promise<T>) {
    const client = await pool.connect(); let committed = false
    try {
      await client.query(`SET search_path TO ${ident(schema)}`)
      await client.query("SET statement_timeout = '10s'")
      await client.query('BEGIN'); sql.push('BEGIN')
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      const result = await work({ async query(text, params) { sql.push(text); const r = await client.query(multi ? text.replaceAll('public.', ident(schema) + '.') : text, params); return { rows: r.rows, rowCount: r.rowCount } } })
      await beforeCommit?.()
      await client.query('COMMIT'); committed = true; sql.push('COMMIT')
      return result
    } catch (error) { if (!committed) await client.query('ROLLBACK'); throw error } finally { client.release() }
  } }
  async function counts() {
    const tables = (await admin.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1
      AND starts_with(table_name, 'integration_yida_') ORDER BY table_name`, [schema])).rows as Array<{ name: string }>
    const result: Record<string, number> = {}
    for (const { name } of tables) result[name] = Number((await admin.query(`SELECT count(*) AS count FROM ${ident(name)}`)).rows[0].count)
    return result
  }
  async function start() {
    const savedSwitch = () => savedEnabled ? 'true' : 'false'
    const multiSwitch = () => multi ? 'true' : 'false'
    const readSetupDraftsEnablement = () => editSwitch
    const drafts = createYidaSetupDraftRuntime({ database, security, readEnablement: readSetupDraftsEnablement })
    const shared = { database, readSetupDraftsEnablement, readMultiTargetEnablement: multiSwitch, readSavedConnectionsEnablement: savedSwitch, readFormFieldsEnablement: savedSwitch,
      resolveSavedConnection: createYidaSavedConnectionResolver(security) }
    const probeRuntime = createYidaConnectionTestRuntime({ ...shared, fetch: syntheticFetch, readEnablement: () => enablement,
      verifyBinding: (trx, scope, targetRef) => initRuntime.verifyBinding(trx, scope, targetRef) })
    const probeRegistration = await probeRuntime.createPluginCapability().activate(createProbeBinding())
    const savedRuntime = createYidaSavedConnectionRuntime({ database, security, readEnablement: savedSwitch,
      hasVerifiedConnection: (actor, input) => probeRuntime.hasVerifiedConnection(actor, input) })
    const initRuntime: ReturnType<typeof createYidaInitializationRuntime> = createYidaInitializationRuntime({ ...shared, security,
      hasVerifiedFormRead: (actor, input, missing) => probeRuntime.hasVerifiedFormRead(actor, input, false, missing),
      saveFromInitialized: savedRuntime.saveFromInitializedInTransaction })
    const initRegistration = await initRuntime.createPluginCapability().activate(createInitBinding({ security }))
    stops.push(() => probeRuntime.stop(), () => probeRegistration.stop(), () => initRuntime.stop(), () => initRegistration.stop())
    // The integration setup silences info; this one request logger runs at info like production.
    const level = process.env.LOG_LEVEL; process.env.LOG_LEVEL = 'info'
    const requestLog = new Logger('SyntheticProbeRequestLog')
    if (level === undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL = level
    const app = express()
    app.use(correlationIdMiddleware)
    app.use((req, _res, next) => { requestLog.info(`${req.method} ${req.path}`); next() })
    app.use(PREFIX, yidaOwnerNoStoreMiddleware, yidaOwnerJsonOnlyMiddleware, express.json({ limit: '64kb', strict: true }))
    // The authenticated principal, injected where the host's JWT middleware would have set it.
    app.use((req, _res, next) => { Object.assign(req, { user: { id: principal.actorId }, authenticatedTenantId: principal.tenantId }); next() })
    let send = { sendEnabled: () => false } as unknown as YidaOwnerHttpPort
    if (multi) {
      const lib = path.join(root, 'plugins/plugin-integration-core/lib')
      const createBinding = (await importNative(pathToFileURL(path.join(lib, 'yida-owner-runtime-factory.mjs')).href))
        .createYidaOwnerRuntimeBinding as (deps: unknown) => YidaOwnerRuntimeBinding
      type Query = (text: string, params?: unknown[]) => Promise<unknown[]>
      const db = requireCjs(path.join(lib, 'db.cjs')).createDb({ database: {
        query: (text: string, params?: unknown[]) => database.transaction(async trx => (await trx.query(text, params)).rows),
        transaction: (work: (trx: { query: Query }) => Promise<unknown>) =>
          database.transaction(trx => work({ query: async (text, params) => (await trx.query(text, params)).rows })),
      } })
      const runtime = createYidaOwnerRuntime({ database, security, fetch: syntheticFetch, readEnablement: () => ownerSend ? multiSwitch() : 'false',
        readMultiTargetEnablement: multiSwitch, checkSetting: checkYidaSetting,
        reauthorizeSourceBinding: async () => {
          await observeSourceLocks?.()
          return Object.freeze(readable ? { authorized: true } : { authorized: false, code: 'FIELD' })
        } })
      const registration = await runtime.createPluginCapability().activate(createBinding({ db, security }))
      stops.push(() => runtime.stop(), () => registration.stop())
      send = runtime
    }
    app.use(PREFIX, createIntegrationYidaOwnerRouter(send, initRuntime, probeRuntime, sheet, undefined, savedRuntime, drafts,
      createYidaTargetSettings({ database, security, readSetupDraftsEnablement, reauthorizeSourceBinding, enabled: () => multi, resolveSavedConnection: shared.resolveSavedConnection,
        async verifyTargetConnection(actor, input, options) {
          const verified = await initRuntime.verifyTargetConnection(actor, input, options)
          await afterTargetVerification?.()
          return verified
        },
        hasVerifiedFormRead: (actor, input) => probeRuntime.hasVerifiedFormRead(actor, input, true) })))
    server = createServer(app)
    await new Promise<void>(resolve => server!.listen({ port: 0, host: '127.0.0.1' }, () => resolve()))
    return { initRuntime }
  }
  function http(method: string, suffix: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> {
    const address = server?.address()
    if (!address || typeof address === 'string') throw new Error('SYNTHETIC_LISTENER_REQUIRED')
    const raw = body === undefined ? undefined : JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port: address.port, path: PREFIX + suffix, method, agent: false,
        headers: { ...(raw === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) }), ...headers } }, res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.from(chunk)))
        res.once('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Row }))
      })
      req.setTimeout(15000, () => req.destroy(new Error('SYNTHETIC_HTTP_TIMEOUT')))
      req.once('error', reject); req.end(raw)
    })
  }
  const probe = (commandId: unknown, headers?: Record<string, string>) =>
    http('POST', '/initialization/connection-test', { commandId, mode: 'candidate', material: pair() }, headers)
  function data(result: Result, status: number): Row {
    expect(result.status).toBe(status); expect(result.headers['cache-control']).toBe('no-store')
    expect(Object.keys(result.body).sort()).toEqual(['data', 'ok'])
    return result.body.data as Row
  }
  function denied(result: Result, status: number, code: string) {
    expect(result.status).toBe(status); expect(result.headers['cache-control']).toBe('no-store')
    expect(result.body).toEqual({ ok: false, error: { code } })
  }
  // #7250 starts with one legacy target. The connection picker and field read are enabled only after the seal.
  async function initializedTarget(withOrganization = true) {
    const { commandId } = await provisionYidaInitializationAnchor({ database }, { ownerId: owner.actorId, tenantId: owner.tenantId })
    await start()
    const source = example()
    data(await http('POST', '/initialization', { commandId,
      material: { ...pair(), systemToken: 'synthetic-probe-system-token', userId: 'synthetic-probe-user' },
      draft: { config: source.config, rowsText: source.text, allocation: { mode: 'original' } },
      attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-probe-review',
        ...(withOrganization ? { organizationId: 'synthetic-probe-org' } : {}), executionIdentity: 'synthetic-probe-user' },
    }), 201)
    savedEnabled = true
    enablement = 'true'
    return { commandId, name: '合成应用连接', confirm: true }
  }
  const importConnection = (body: Row) => http('POST', '/connections/from-initialized', body)
  async function changeCredentials(slot: number, replacement?: YidaSavedConnectionMaterial) {
    const lib = path.join(root, 'plugins/plugin-integration-core/lib')
    const store = await importNative(pathToFileURL(path.join(lib, 'yida-approved-target-store.mjs')).href)
    const identity = { tenantId: owner.tenantId, workspaceId: null, fixedOwnerId: owner.actorId, actingUserId: owner.actorId }
    const material = replacement ?? { appKey: 'synthetic-next-key', appSecret: randomUUID(), systemToken: randomUUID(), userId: 'synthetic-next-user' }
    await database.transaction(async trx => {
      await lockYidaInitializationSlot(trx)
      const { rows } = await trx.query('SELECT target_ref,credential_ref FROM integration_yida_approved_target WHERE slot=$1', [slot])
      const change = { commandId: randomUUID(), targetRef: rows[0].target_ref, credentialRef: rows[0].credential_ref,
        expectedGeneration: 1, material, executionIdentity: material.userId, organizationId: 'synthetic-probe-org' }
      const createWriter = store.createInternalYidaTargetReanchorWriter as (options: { security: typeof security }) =>
        (trx: Queryable, principal: typeof identity, request: typeof change) => Promise<unknown>
      expect(await createWriter({ security })(trx, identity, change)).toMatchObject({ targetRef: change.targetRef, credentialGeneration: 2 })
    })
  }
  const readSecondForm = (commandId: string, connectionId: unknown, appType = 'synthetic_stock_app') =>
    http('POST', '/initialization/connection-test', { commandId, mode: 'saved', connectionId, form: { appType, formUuid: secondForm } })
  // A stable snapshot verifies that existing rows have not been replaced or updated. No sealed bytes in diagnostics.
  async function sealedTargetSnapshot() {
    return (await admin.query(`SELECT a.slot, md5(row_to_json(a)::text) AS target, md5(row_to_json(i)::text) AS initialization,
      md5(row_to_json(m)::text) AS material FROM integration_yida_approved_target a
      JOIN integration_yida_initializations i ON i.target_ref=a.target_ref
      JOIN integration_yida_credential_materials m ON m.credential_ref=a.credential_ref ORDER BY a.slot`)).rows
  }
  beforeAll(async () => {
    savedEncryption = ['ENCRYPTION_KEY', 'ENCRYPTION_SALT'].map(key => [key, process.env[key]])
    process.env.ENCRYPTION_KEY = 'synthetic-probe-encryption-key-0123456789abcdef'
    process.env.ENCRYPTION_SALT = 'synthetic-probe-encryption-salt-0123456789abcdef'
    const lib = path.join(root, 'plugins/plugin-integration-core/lib')
    createProbeBinding = requireCjs(path.join(lib, 'yida-connection-probe.cjs')).createYidaConnectionProbeBinding
    createInitBinding = (await importNative(pathToFileURL(path.join(lib, 'yida-initialization-producer.mjs')).href)).createYidaInitializationBinding as typeof createInitBinding
    example = (await importNative(pathToFileURL(path.join(lib, 'yida-static-plan.mjs')).href)).createYidaProtocolExample as typeof example
    ddl = ['090_create_integration_yida_delivery_ledger.sql', '091_create_integration_yida_create_fence.sql',
      '092_create_integration_yida_credential_materials.sql', '093_create_integration_yida_draft_plans.sql',
      '094_create_integration_yida_approved_target.sql', '095_create_integration_yida_send_approvals.sql',
      '096_create_integration_yida_initialization.sql'].map(name => readFileSync(path.join(root, 'packages/core-backend/migrations', name), 'utf8')).join('\n')
    // Source binding (design baseline v2.3 §7.2): migration zzzz20261106110300 exactly as its up() executes.
    ddl += '\n' + ((await import(pathToFileURL(path.join(root,
      'packages/core-backend/src/db/migrations/zzzz20261106110300_add_integration_yida_source_binding.ts')).href)) as
      { YIDA_SOURCE_BINDING_UP_SQL: string }).YIDA_SOURCE_BINDING_UP_SQL
    ddl += '\n' + [YIDA_MULTI_TARGET_UP_SQL, YIDA_SAVED_CONNECTIONS_UP_SQL, YIDA_SAVED_CONNECTION_ORGANIZATION_UP_SQL].join('\n')
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8, connectionTimeoutMillis: 5000, application_name: 'yida_connection_test_synthetic' })
    admin = await pool.connect()
    logSpy = vi.spyOn(winston.transports.Console.prototype, 'log').mockImplementation(function (info: Record<PropertyKey, unknown>, callback: () => void) {
      logs.push({ ...info }); callback()
    } as never)
  }, 30000)
  beforeEach(async () => {
    schema = 'yida_connection_test_' + randomUUID().replaceAll('-', '')
    await admin.query(`CREATE SCHEMA ${ident(schema)}`); await admin.query(`SET search_path TO ${ident(schema)}`)
    await admin.query(`CREATE TABLE user_roles(user_id text,role_id text);
      CREATE TABLE subject_authorization_versions(subject_id text PRIMARY KEY,version bigint NOT NULL DEFAULT 1,updated_at timestamptz DEFAULT now());
      CREATE TABLE role_permissions(role_id text,permission_code text);
      CREATE TABLE user_permissions(user_id text,permission_code text);
      CREATE TABLE users(id text PRIMARY KEY,role text,is_active boolean,activation_status text,permissions jsonb);
      CREATE TABLE user_orgs(user_id text,org_id text,is_active boolean);
      CREATE TABLE org_isolation_rules(rule text,mode text);
      CREATE TABLE user_home_org(user_id text,org_id text);
      CREATE TABLE user_namespace_admissions(user_id text,namespace text,enabled boolean)`)
    await admin.query(ddl)
    await admin.query(YIDA_TARGET_REANCHORS_UP_SQL)
    await admin.query(YIDA_CONFIG_ACTIONS_UP_SQL)
    for (const actor of [owner, secondAdmin]) {
      await admin.query("INSERT INTO users VALUES($1,'admin',true,'activated','[]')", [actor.actorId])
      await admin.query("INSERT INTO user_roles VALUES($1,'admin')", [actor.actorId])
      await admin.query('INSERT INTO user_orgs VALUES($1,$2,true)', [actor.actorId, owner.tenantId])
    }
    sql.length = 0; tokenBodies.length = 0; foreignFetch.length = 0; logs.length = 0
    editSwitch = 'false'
    principal = owner; enablement = 'false'; tokenOutcome = 'ok'
    controls = components; loseReceipt = false; reviewExport = true; ownerSend = true
    savedEnabled = false; fieldReads.length = 0; multi = false; readable = true; sheetLive = true; delivered.length = 0
  }, 30000)
  afterEach(async () => {
    unreadableMaterial = undefined
    observeSourceLocks = undefined
    afterTargetVerification = undefined
    beforeCommit = undefined
    beforeReviewLock = undefined
    duringTokenExchange = undefined
    hiddenAtReview = undefined
    for (const stop of stops.splice(0)) await stop()
    if (server) { const owned = server; server = undefined; owned.closeAllConnections(); await new Promise<void>(resolve => owned.close(() => resolve())) }
    expect(foreignFetch).toEqual([])
    if (schema) { await admin.query(`DROP SCHEMA ${ident(schema)} CASCADE`); schema = '' }
  }, 30000)
  afterAll(async () => {
    try { logSpy?.mockRestore(); admin?.release(); await pool?.end() } catch { /* best effort */ }
    finally { for (const [key, value] of savedEncryption) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
  }, 30000)

  it('switch OFF: the GET carries no connectionTestEnabled key and the probe is 403 DISABLED before any transaction', async () => {
    const anchor = await provisionYidaInitializationAnchor({ database }, { ownerId: owner.actorId, tenantId: owner.tenantId })
    await start()
    const off = data(await http('GET', '/initialization'), 200)
    expect(off).toMatchObject({ commandId: anchor.commandId, status: 'ready' })
    // Absent, not false: an older cached bundle with the closed pre-test key set keeps working.
    expect(Object.keys(off).sort()).toEqual(['canSend', 'commandId', 'draft', 'externalWriteAttempted', 'sendEnabled', 'status', 'tokenIssued'])
    const before = await counts(); sql.length = 0
    for (const value of ['false', 'TRUE', ' true', '1']) { enablement = value; denied(await probe(anchor.commandId), 403, 'YIDA_CONNECTION_TEST_DISABLED') }
    expect(sql).toEqual([]); expect(tokenBodies).toEqual([]); expect(await counts()).toEqual(before)
  })

  it('anchor owner before initialization: one exchange with exactly the pasted pair, after COMMIT, and no row anywhere', async () => {
    const anchor = await provisionYidaInitializationAnchor({ database }, { ownerId: owner.actorId, tenantId: owner.tenantId })
    await start(); enablement = 'true'
    expect(data(await http('GET', '/initialization'), 200)).toMatchObject({ status: 'ready', sendEnabled: false, connectionTestEnabled: true })
    const before = await counts(); sql.length = 0
    const result = data(await probe(anchor.commandId), 200)
    expect(result).toEqual({ commandId: anchor.commandId, mode: 'candidate', outcome: 'ok', tokenIssued: true,
      tokenRetained: false, externalWriteAttempted: false, canSend: false })
    expect(tokenBodies).toEqual([pair()])
    expect(sql.filter(text => text === 'BEGIN')).toHaveLength(1); expect(sql.at(-1)).toBe('COMMIT')
    expect(sql.filter(text => /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/u.test(text))).toEqual([YIDA_SUBJECT_ENSURE])
    expect(await counts()).toEqual(before)
    expect(JSON.stringify(result).includes('synthetic-probe-access-token')).toBe(false)
  })

  it('upstream_rejected and unreachable come back as classes; a second click inside the cooldown is THROTTLED', async () => {
    const anchor = await provisionYidaInitializationAnchor({ database }, { ownerId: owner.actorId, tenantId: owner.tenantId })
    await start(); enablement = 'true'
    tokenOutcome = 'reject'
    expect(data(await probe(anchor.commandId), 200)).toMatchObject({ outcome: 'upstream_rejected', tokenIssued: false })
    denied(await probe(anchor.commandId), 429, 'YIDA_CONNECTION_TEST_THROTTLED')
    await new Promise(resolve => setTimeout(resolve, 5100))
    tokenOutcome = 'unreachable'
    expect(data(await probe(anchor.commandId), 200)).toMatchObject({ outcome: 'unreachable', tokenIssued: false })
    expect(tokenBodies).toHaveLength(2)
  }, 30000)

  it('another live administrator, a revoked role, another tenant and a wrong commandId never reach an exchange', async () => {
    const anchor = await provisionYidaInitializationAnchor({ database }, { ownerId: owner.actorId, tenantId: owner.tenantId })
    await start(); enablement = 'true'
    const before = await counts()
    principal = secondAdmin; denied(await probe(anchor.commandId), 403, 'YIDA_CONNECTION_TEST_DENIED')
    principal = { ...owner, tenantId: 'synthetic-probe-other-tenant' }; denied(await probe(anchor.commandId), 403, 'YIDA_CONNECTION_TEST_DENIED')
    principal = owner; denied(await probe(otherCommand), 409, 'YIDA_CONNECTION_TEST_CONFLICT')
    await admin.query('DELETE FROM user_roles WHERE user_id=$1', [owner.actorId])
    await admin.query("UPDATE users SET role='user' WHERE id=$1", [owner.actorId])
    denied(await probe(anchor.commandId), 403, 'YIDA_CONNECTION_TEST_DENIED')
    expect(tokenBodies).toEqual([]); expect(await counts()).toEqual(before)
  })

  it('once the slot is initialized, a candidate probe is CONFLICT with no exchange; the POST 201 carries the bit', async () => {
    const anchor = await provisionYidaInitializationAnchor({ database }, { ownerId: owner.actorId, tenantId: owner.tenantId })
    await start(); enablement = 'true'
    const source = example()
    const made = data(await http('POST', '/initialization', { commandId: anchor.commandId,
      material: { ...pair(), systemToken: 'synthetic-probe-system-token', userId: 'synthetic-probe-user' },
      draft: { config: source.config, rowsText: source.text, allocation: { mode: 'original' } },
      attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-probe-review', organizationId: 'synthetic-probe-org', executionIdentity: 'synthetic-probe-user' } }), 201)
    expect(made).toMatchObject({ status: 'initialized', connectionTestEnabled: true, sendEnabled: false })
    expect(made).not.toHaveProperty('credentialGeneration')
    const sealed = await counts()
    denied(await probe(anchor.commandId), 409, 'YIDA_CONNECTION_TEST_CONFLICT')
    expect(tokenBodies).toEqual([]); expect(await counts()).toEqual(sealed)
  })

  const candidate = { mode: 'candidate', purpose: 'add-connection',
    material: { appKey: 'synthetic-candidate-key', appSecret: 'synthetic-candidate-secret' },
    form: { appType: 'synthetic_stock_app', formUuid: secondForm, systemToken: 'synthetic-candidate-token', userId: 'synthetic-candidate-user' } }
  const testAnother = (commandId: string) => http('POST', '/initialization/connection-test', { commandId, ...candidate })
  const targetHeaders = { 'X-MetaSheet-Yida-Targets-Version': '2' }

  it('reports the current generation and allows another explicit connection test, but keeps import tied to the original credentials', async () => {
    multi = true
    const input = await initializedTarget()
    const status = () => http('GET', '/initialization')
    const list = () => http('GET', '/targets')
    const first = data(await status(), 200), [target] = data(await list(), 200).targets as Row[]
    expect(first.status).toBe('initialized')
    expect(target.slot).toBe(1)
    expect(first).not.toHaveProperty('credentialGeneration')
    expect(target).not.toHaveProperty('credentialGeneration')
    expect(first).not.toHaveProperty('credentialChangedAt')
    expect(target).not.toHaveProperty('credentialChangedAt')
    expect(data(await testAnother(input.commandId), 200)).toMatchObject({ outcome: 'ok', formRead: { outcome: 'ok' } })

    const [original] = await sealedTargetSnapshot()
    await changeCredentials(1)
    const changed = await counts()
    expect(changed).toMatchObject({ integration_yida_target_reanchors: 1, integration_yida_saved_connections: 0 })
    const { rows } = await admin.query<{ updated_at: Date }>('SELECT updated_at FROM integration_yida_credential_materials')
    const credentialChangedAt = rows[0].updated_at.toISOString()
    expect(data(await status(), 200)).toEqual({ ...first, credentialGeneration: 2, credentialChangedAt })
    expect(data(await list(), 200).targets).toEqual([{ ...target, credentialGeneration: 2, credentialChangedAt }])
    principal = secondAdmin
    denied(await importConnection(input), 403, 'YIDA_INITIALIZATION_DENIED')
    denied(await testAnother(input.commandId), 403, 'YIDA_CONNECTION_TEST_DENIED')
    principal = owner
    denied(await importConnection({ ...input, commandId: otherCommand }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    denied(await importConnection(input), 409, 'YIDA_INITIALIZATION_IMPORT_CREDENTIALS_CHANGED')
    denied(await probe(input.commandId), 409, 'YIDA_CONNECTION_TEST_CONFLICT')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      expect(data(await testAnother(input.commandId), 200)).toMatchObject({ outcome: 'ok', formRead: { outcome: 'ok' } })
    } finally { clock.mockRestore() }
    expect(tokenBodies).toEqual([candidate.material, candidate.material])
    expect(fieldReads.map(url => Object.fromEntries(url.searchParams))).toEqual([candidate.form, candidate.form])
    expect(await counts()).toEqual(changed)
    expect(await sealedTargetSnapshot()).toMatchObject([{ target: original.target, initialization: original.initialization }])
    expect(delivered).toEqual([])
  })

  it('does not accept or disclose a generation ahead of the last authenticated change', async () => {
    multi = true
    const input = await initializedTarget()
    await changeCredentials(1)
    await admin.query('UPDATE integration_yida_credential_materials SET generation=3')
    const before = await counts()
    denied(await http('GET', '/initialization'), 503, 'YIDA_INITIALIZATION_UNAVAILABLE')
    const status = data(await http('GET', '/initialization', undefined, targetHeaders), 200)
    expect(status).toMatchObject({ status: 'initialized', credentialUnavailable: true, multiTargetEnabled: true })
    expect(status).not.toHaveProperty('credentialGeneration')
    expect(status).not.toHaveProperty('credentialChangedAt')
    const [target] = data(await http('GET', '/targets', undefined, targetHeaders), 200).targets as Row[]
    expect(target).toMatchObject({ slot: 1, credentialUnavailable: true })
    expect(target).not.toHaveProperty('credentialGeneration')
    expect(target).not.toHaveProperty('credentialChangedAt')
    denied(await importConnection(input), 503, 'YIDA_INITIALIZATION_UNAVAILABLE')
    denied(await testAnother(input.commandId), 409, 'YIDA_CONNECTION_TEST_CONFLICT')
    expect(tokenBodies).toEqual([])
    expect(fieldReads).toEqual([])
    expect(await counts()).toEqual(before)
  })

  async function managedTarget(withQuantity = false, withChoice = false) {
    multi = true
    if (withQuantity) controls = [...components, qty]
    if (withChoice) controls = [...components, flags]
    const mappedColumns = withQuantity ? [...columns, { fieldId: 'plmQty', source: 'quantity' }]
      : withChoice ? [...columns, { fieldId: 'memo', source: 'memo' }] : columns
    await admin.query(readFileSync(path.join(root, 'packages/core-backend/migrations/087_create_integration_stock_prep_project_target.sql'), 'utf8'))
    await admin.query(YIDA_TARGET_SETTINGS_UP_SQL.replaceAll('public.', ident(schema) + '.'))
    await admin.query(YIDA_TARGET_SETTING_CLOSED_REASON_UP_SQL.replaceAll('public.', ident(schema) + '.'))
    await admin.query(YIDA_SEND_RETRY_EVENTS_UP_SQL)
    await admin.query(YIDA_MATERIAL_REVIEWS_UP_SQL.replaceAll('public.', ident(schema) + '.'))
    await admin.query(YIDA_GENERATED_LAYOUT_UP_SQL)
    await admin.query(YIDA_ACK_BUSINESS_TIMEZONE_UP_SQL)
    await admin.query(`CREATE TABLE meta_views(id text PRIMARY KEY,sheet_id text,filter_info jsonb);
      CREATE TABLE meta_records(id text PRIMARY KEY,sheet_id text,data jsonb,version integer NOT NULL DEFAULT 1);
      CREATE TABLE sheet_permission_versions(sheet_id text PRIMARY KEY,version bigint NOT NULL DEFAULT 1,updated_at timestamptz DEFAULT now())`)
    await admin.query(`INSERT INTO integration_stock_prep_project_target(id,tenant_id,project_no,sheet_id,object_id)
      VALUES('reg',$1,'project',$2,'synthetic-object')`, [owner.tenantId, sheetId])
    const viewId = 'synthetic-view'
    await admin.query(`INSERT INTO meta_views VALUES($1,$2,'{"conjunction":"and","conditions":[{"fieldId":"source0","operator":"is","value":"project"}]}')`, [viewId, sheetId])
    const values = ['project', 'drawing', 'part', 'spec', 'material', ...(withQuantity ? [10] : withChoice ? ['F1'] : [])]
    for (const id of ['shown', 'second', 'excluded', 'blocked']) {
      await admin.query('INSERT INTO meta_records(id,sheet_id,data) VALUES($1,$2,$3::jsonb)', [id, sheetId, JSON.stringify({
        line: withQuantity && id === 'shown'
          ? JSON.stringify({ projectNo: 'project', componentSourceId: 'private-part', parentSourceId: null, path: ['private-part'] })
          : 'private-' + id,
        ...Object.fromEntries(mappedColumns.map((c, i) => [c.fieldId, i === 0 && id === 'excluded' ? 'other' : values[i]])),
      })])
    }
    const initial = await initializedTarget()
    const old = await sealedTargetSnapshot()
    const { connectionId, appType } = data(await importConnection(initial), 200)
    data(await readSecondForm(initial.commandId, connectionId), 200)
    const fieldCatalog = controls.map(f => (f === flags ? { id: f.fieldId, control: 'checkbox', required: true, options: ['x', 'y', 'z'],
      selection: { mode: 'map', entries: [{ from: 'F1', values: ['y', 'x'] }, { from: 'F2', values: ['z'] }] } }
      : { id: f.fieldId, control: f.componentName === 'NumberField' ? 'number' : 'text', required: true }))
    const fieldMap = mappedColumns.map((c, i) => ({ source: c.source, target: fieldCatalog[i].id,
      type: c.source === 'quantity' ? 'number' : 'string', required: true }))
    const config = { version: 2, kind: 'yida-form-protocol-static', intent: 'create', target: { appType, formUuid: secondForm },
      businessKey: ['idempotencyKey'], emptyKeyFields: [], fieldCatalog, fieldMap }
    const example = { ...Object.fromEntries(mappedColumns.map((c, i) => [c.source, values[i]])), idempotencyKey: 'synthetic-registration' }
    const created = data(await http('POST', '/targets', { connectionId, commandId: randomUUID(),
      draft: { config, rowsText: JSON.stringify([example]), allocation: { mode: 'original' } },
      attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-review' } }), 201)
    const targetRef = (created.registered as Row).targetRef
    const settings = { sheetId, targetRef, viewId, config, columns: mappedColumns, connectionId, enabled: true, name: '合成 B' }
    const save = { ...settings, expectedVersion: 0, confirmRequired: true }
    const post = (op: string, body: Row) => http('POST', '/target-settings/' + op, body)
    const list = () => post('list', { sheetId })
    const prepare = (recordId: string, version = 1) => post('draft', { sheetId, targetRef, version, recordId })
    async function addTarget(formUuid: string) {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
      try {
        data(await http('POST', '/initialization/connection-test', { commandId: initial.commandId, connectionId, mode: 'saved',
          form: { appType, formUuid } }), 200)
        const thirdConfig = { ...config, target: { appType, formUuid } }
        const third = data(await http('POST', '/targets', { connectionId, commandId: randomUUID(),
          draft: { config: thirdConfig, rowsText: JSON.stringify([example]), allocation: { mode: 'original' } },
          attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-third' } }), 201)
        expect(third.targets).toHaveLength(3)
        const thirdRef = (third.registered as Row).targetRef
        data(await post('save', { ...save, targetRef: thirdRef, config: thirdConfig, name: '合成 C' }), 200)
        return { thirdRef, thirdConfig }
      } finally { clock.mockRestore() }
    }
    return { commandId: initial.commandId, old, appType, targetRef, settings, config, fieldMap, fieldCatalog, example, values, save, post, list, prepare, addTarget }
  }

  async function editableTarget() {
    // Upgrade with an initialized slot, a saved connection and a registered second form.
    const current = await managedTarget()
    await admin.query(YIDA_TARGET_EDIT_DRAFTS_UP_SQL.replaceAll('public.', ident(schema) + '.'))
    editSwitch = 'true'
    const registrationId = data(await current.post('edit-drafts', { sheetId, kind: 'list' }), 200).registrationId
    expect(registrationId).toBe('reg')
    const edit = (body: Row) => current.post('edit-drafts', { sheetId, ...(body.kind === 'list' ? {} : { registrationId }), ...body })
    const draft = { ...current.config.target, name: '合成编辑', viewId: '', enabled: true, reviewRef: 'synthetic-review',
      connectionId: current.settings.connectionId, baseVersion: 0, rows: [] }
    const write = { kind: 'save', targetRef: current.targetRef, expectedVersion: 0, draft }
    const drafts = async () => data(await edit({ kind: 'list' }), 200).drafts as Row[]
    return { ...current, registrationId, edit, write, drafts }
  }

  it('removes pending and registered edits on project deletion and rejects the old window after recreation', async () => {
    const { edit, write, post, save, registrationId } = await editableTarget()
    const pending = { ...write, targetRef: '' }
    const { version } = data(await edit(pending), 200)
    data(await edit(write), 200)
    await admin.query('DELETE FROM integration_stock_prep_project_target WHERE tenant_id=$1 AND sheet_id=$2', [owner.tenantId, sheetId])
    expect((await counts()).integration_yida_target_edit_drafts).toBe(0)
    await admin.query(`INSERT INTO integration_stock_prep_project_target(id,tenant_id,project_no,sheet_id,object_id)
      VALUES('new-reg',$1,'project',$2,'synthetic-object')`, [owner.tenantId, sheetId])
    const fresh = data(await edit({ kind: 'list' }), 200)
    expect(fresh).toEqual({ registrationId: 'new-reg', drafts: [] })
    for (const body of [pending, { ...pending, expectedVersion: version }, write, { kind: 'discard', targetRef: '', expectedVersion: version }]) {
      expect((await edit(body)).status).toBe(409)
    }
    expect((await post('save', { ...save, registrationId, expectedDraftVersion: 0 })).status).toBe(409)
    expect(Number(data(await edit({ ...pending, registrationId: fresh.registrationId }), 200).version)).toBeGreaterThan(Number(version))
  }, 30000)

  it('upgrades an initialized site, keeps the prior settings format and only drops an empty edit table', async () => {
    const { edit, write, drafts, save, post, targetRef, registrationId } = await editableTarget()
    const down = YIDA_TARGET_EDIT_DRAFTS_DOWN_SQL.replaceAll('public.', ident(schema) + '.')
    const grants = await admin.query(`SELECT 1 FROM pg_class c,
      LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      WHERE c.oid='integration_yida_target_edit_drafts'::regclass AND a.grantee=0`)
    expect(grants.rows).toHaveLength(0)
    const { version } = data(await edit(write), 200)
    await expect(admin.query(`INSERT INTO integration_yida_target_edit_drafts SELECT * FROM integration_yida_target_edit_drafts`))
      .rejects.toMatchObject({ code: '23505' })
    await expect(admin.query("UPDATE integration_yida_target_edit_drafts SET target_ref=$1", [randomUUID()]))
      .rejects.toMatchObject({ code: '23503' })
    await expect(admin.query("UPDATE integration_yida_target_edit_drafts SET payload_encrypted='plain'")).rejects.toMatchObject({ code: '23514' })
    await expect(admin.query(down)).rejects.toMatchObject({ code: '55000' })
    editSwitch = 'false'
    denied(await edit({ kind: 'list' }), 404, 'NOT_FOUND')
    data(await post('save', save), 200)
    editSwitch = 'true'
    expect(await drafts()).toMatchObject([{ version, draft: { baseVersion: 0 } }])
    denied(await edit({ ...write, expectedVersion: version }), 409, 'YIDA_SETUP_DRAFT_CONFLICT')
    const rebased = await post('save', { ...save, registrationId, expectedVersion: 1, expectedDraftVersion: version })
    expect(rebased.body).toMatchObject({ error: { message: '请刷新页面后重试。' } })
    data(await edit({ kind: 'discard', targetRef, expectedVersion: version }), 200)
    await admin.query(down)
    editSwitch = 'false'
    expect(data(await post('save', { ...save, expectedVersion: 1 }), 200)).toMatchObject({ version: 2 })
  })

  it('serializes two windows and consumes only the observed version with the committed setting and its one audit', async () => {
    const { post, save, edit, write, drafts, list, registrationId } = await editableTarget()
    const race = await Promise.all([edit(write), edit(write)])
    expect(race.map(r => r.status).sort()).toEqual([200, 409])
    const first = Number((await drafts())[0].version)
    const newer = { ...write.draft, name: '另一窗口' }
    afterTargetVerification = async () => {
      afterTargetVerification = undefined
      expect(data(await edit({ ...write, expectedVersion: first, draft: newer }), 200)).toEqual({ version: first + 1 })
    }
    const stale = await post('save', { ...save, registrationId, expectedDraftVersion: first })
    expect(stale.status).toBe(409)
    expect(stale.body).toMatchObject({ error: { message: '请刷新页面后重试。' } })
    expect(data(await list(), 200)).toEqual({ settings: [] })
    const latest = { ...save, registrationId, expectedDraftVersion: first + 1, reread: 'failed' }
    await admin.query("ALTER TABLE integration_yida_config_actions ADD CONSTRAINT block_save CHECK (action <> 'save_setting')")
    expect((await post('save', latest)).status).toBe(503)
    expect(await drafts()).toMatchObject([{ version: first + 1, draft: newer }])
    expect(data(await list(), 200)).toEqual({ settings: [] })
    await admin.query('ALTER TABLE integration_yida_config_actions DROP CONSTRAINT block_save')
    expect(data(await post('save', latest), 200)).toMatchObject({ enabled: false, version: 1, closedReason: 'FORM_READ_REQUIRED' })
    expect(await drafts()).toEqual([])
    expect((await post('save', latest)).status).toBe(409)
    denied(await edit(write), 409, 'YIDA_SETUP_DRAFT_CONFLICT')
    const actions = await admin.query(`SELECT action FROM integration_yida_config_actions
      WHERE action IN ('save_setting','discard_setup_draft','save_setup_draft') ORDER BY created_at`)
    expect(actions.rows.map(row => row.action)).toEqual(['save_setup_draft', 'save_setup_draft', 'save_setting'])
    expect(delivered).toEqual([])
  }, 30000)

  it('keeps the registration and its pending edit together across interruption and retry', async () => {
    const { commandId, appType, config, example, save, edit, write, drafts, post, registrationId } = await editableTarget()
    const formUuid = 'FORM-SYNTHETIC-C', connectionId = save.connectionId
    const third = { ...config, target: { appType, formUuid } }
    const register = { connectionId, commandId: randomUUID(),
      draft: { config: third, rowsText: JSON.stringify([example]), allocation: { mode: 'original' } },
      attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-review' } }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      data(await http('POST', '/initialization/connection-test', { commandId, connectionId, mode: 'saved',
        form: { appType, formUuid } }), 200)
      const pending = { ...write, targetRef: '', draft: { ...write.draft, formUuid } }
      const { version } = data(await edit(pending), 200)
      const observed = { ...register, sheetId, registrationId, expectedDraftVersion: version }
      for (const body of [register, { ...observed, registrationId: undefined }, { ...observed, registrationId: 'previous' },
        { ...observed, expectedDraftVersion: 0 }]) {
        const refused = await http('POST', '/targets', body)
        expect(refused.status).toBe(409)
        expect(refused.body).toMatchObject({ error: { message: '请刷新页面后重试。' } })
      }
      // The preliminary sheet lookup still reports the active project while the transaction sees the archive.
      await admin.query("UPDATE integration_stock_prep_project_target SET status='archived',archived_at=now() WHERE id='reg'")
      expect((await http('POST', '/targets', observed)).status).toBe(409)
      expect((await counts()).integration_yida_target_registrations).toBe(1)
      expect((await edit({ ...pending, expectedVersion: version })).status).toBe(409)
      expect((await edit({ kind: 'discard', targetRef: '', expectedVersion: version })).status).toBe(409)
      expect((await post('save', { ...save, registrationId, expectedDraftVersion: 0 })).status).toBe(409)
      await admin.query("UPDATE integration_stock_prep_project_target SET status='active',archived_at=NULL WHERE id='reg'")
      expect(await drafts()).toMatchObject([{ version, targetRef: '' }])
      await expect(admin.query('INSERT INTO integration_yida_target_edit_drafts SELECT * FROM integration_yida_target_edit_drafts'))
        .rejects.toMatchObject({ code: '23505' })
      await admin.query(`ALTER TABLE integration_yida_target_edit_drafts ADD CONSTRAINT pending_only CHECK (target_ref IS NULL)`)
      expect((await http('POST', '/targets', observed)).status).toBe(503)
      expect(await drafts()).toMatchObject([{ version, targetRef: '' }])
      expect((await counts()).integration_yida_target_registrations).toBe(1)
      await admin.query('ALTER TABLE integration_yida_target_edit_drafts DROP CONSTRAINT pending_only')
      // An archive needs a non-key update lock. A foreign key alone would let it through.
      let checked = false
      beforeCommit = async () => {
        await expect(admin.query("SELECT id FROM integration_stock_prep_project_target WHERE id='reg' FOR NO KEY UPDATE NOWAIT"))
          .rejects.toMatchObject({ code: '55P03' })
        checked = true
      }
      expect((await http('POST', '/targets', observed)).status).toBe(201)
      beforeCommit = undefined
      expect(checked).toBe(true)
      // Resume using only fresh lists, without any data from the registration reply.
      const targets = data(await http('GET', '/targets'), 200).targets as Row[]
      const targetRef = targets.find(row => row.formUuid === formUuid)!.targetRef
      expect(await drafts()).toEqual([{ version, targetRef, draft: pending.draft, connectionRevoked: false }])
      expect((await http('POST', '/targets', { ...observed, commandId: randomUUID() })).status).toBe(409)
      expect((await counts()).integration_yida_target_registrations).toBe(2)
      data(await post('save', { ...save, registrationId, config: third, targetRef, expectedDraftVersion: version }), 200)
      expect(await drafts()).toEqual([])
      expect(delivered).toEqual([])
    } finally { clock.mockRestore() }
  }, 30000)

  it('shares the fixed owner scope with the current operator and ages only this tenant', async () => {
    const { edit, write, drafts, targetRef, post, save, registrationId } = await editableTarget()
    const original = data(await edit(write), 200)
    const read = { kind: 'list' }
    sheetLive = false
    for (const body of [read, write, { kind: 'discard', targetRef, expectedVersion: original.version }]) {
      denied(await edit(body), 403, 'YIDA_INITIALIZATION_DENIED')
    }
    sheetLive = true
    principal = secondAdmin
    denied(await edit(read), 403, 'YIDA_INITIALIZATION_DENIED')
    await admin.query("INSERT INTO role_permissions VALUES ('operators','admin:yida-operate')")
    await admin.query("INSERT INTO user_roles VALUES ($1,'operators')", [secondAdmin.actorId])
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      expect(await drafts()).toMatchObject([original])
      const discard = { kind: 'discard', targetRef, expectedVersion: original.version }
      data(await edit(discard), 200)
      data(await edit(discard), 200)
      const second = data(await edit(write), 200)
      expect(Number(second.version)).toBeGreaterThan(Number(original.version))
      denied(await edit(discard), 409, 'YIDA_SETUP_DRAFT_CONFLICT')
      const actions = await admin.query(`SELECT owner_id, operator_id, action FROM integration_yida_config_actions
        WHERE operator_id=$1 ORDER BY created_at`, [secondAdmin.actorId])
      expect(actions.rows).toEqual(['discard_setup_draft', 'save_setup_draft'].map(action =>
        ({ owner_id: owner.actorId, operator_id: secondAdmin.actorId, action })))
      await admin.query(`INSERT INTO integration_yida_target_edit_drafts (tenant_id,owner_id,sheet_id,target_ref,version,payload_encrypted)
        SELECT 'synthetic-other',owner_id,sheet_id,target_ref,version,payload_encrypted FROM integration_yida_target_edit_drafts`)
      expect(await drafts()).toMatchObject([second])
      await admin.query("UPDATE integration_yida_target_edit_drafts SET updated_at=NOW()-INTERVAL '31 days'")
      const expired = await post('save', { ...save, registrationId, expectedDraftVersion: second.version })
      expect(expired.body).toMatchObject({ error: { message: '请刷新页面后重试。' } })
      expect(await drafts()).toEqual([])
      expect((await admin.query('SELECT tenant_id FROM integration_yida_target_edit_drafts')).rows).toEqual([{ tenant_id: 'synthetic-other' }])
      expect(Number(data(await edit(write), 200).version)).toBeGreaterThan(Number(second.version))
      await admin.query("DELETE FROM user_roles WHERE role_id='operators'")
      expect((await edit(read)).status).toBe(403)
    } finally { vi.unstubAllEnvs() }
  })

  const roleHeaders = { 'X-MetaSheet-Yida-Owner-Role-Version': '1' }
  const activity = () => http('GET', '/owner-activity', undefined, roleHeaders)

  it('keeps the closed reason outside the definition, blocks an old enable and refuses rollback until verified', async () => {
    const { post, save, settings } = await managedTarget()
    const down = YIDA_TARGET_SETTING_CLOSED_REASON_DOWN_SQL.replaceAll('public.', ident(schema) + '.')
    expect(data(await post('save', { ...save, reread: 'failed' }), 200)).toMatchObject({ enabled: false, version: 1 })
    const definition = { name: settings.name, config: settings.config, columns: settings.columns,
      connectionId: settings.connectionId, viewId: settings.viewId }
    const stored = () => admin.query('SELECT definition, enabled, closed_reason FROM integration_yida_target_settings')
    expect((await stored()).rows).toEqual([{ definition, enabled: false, closed_reason: 'FORM_READ_REQUIRED' }])
    await expect(admin.query('UPDATE integration_yida_target_settings SET enabled=true')).rejects.toMatchObject({ code: '23514' })
    await expect(admin.query("UPDATE integration_yida_target_settings SET closed_reason='unknown'")).rejects.toMatchObject({ code: '23514' })
    await expect(admin.query(down)).rejects.toThrow('YIDA_TARGET_SETTING_CLOSED_REASONS_PRESENT')
    expect(data(await post('save', { ...save, expectedVersion: 1 }), 200)).toMatchObject({ enabled: true, version: 2 })
    await admin.query(down)
    await admin.query(YIDA_TARGET_SETTING_CLOSED_REASON_UP_SQL.replaceAll('public.', ident(schema) + '.'))
    expect((await stored()).rows).toEqual([{ definition, enabled: true, closed_reason: null }])
  })

  it('records only committed setting versions in both modes and refuses changes, truncation and a destructive down', async () => {
    const { post, save, targetRef } = await managedTarget()
    const state = (enabled: boolean, expectedVersion: number) => post('state', { sheetId, targetRef, expectedVersion, enabled })
    const actions = async () => (await admin.query(`SELECT * FROM integration_yida_config_actions
      WHERE target_ref=$1 ORDER BY created_at, id`, [targetRef])).rows
    data(await post('save', save), 200)
    denied(await state(false, 2), 409, 'YIDA_INITIALIZATION_CONFLICT')
    await admin.query("ALTER TABLE integration_yida_config_actions ADD CONSTRAINT block_log CHECK (action <> 'disable_setting')")
    expect((await state(false, 1)).status).toBe(503)
    await admin.query('ALTER TABLE integration_yida_config_actions DROP CONSTRAINT block_log')
    expect((await actions()).map(row => row.action)).toEqual(['register_target', 'save_setting'])
    data(await state(false, 1), 200)
    await admin.query("INSERT INTO role_permissions VALUES ('operators','admin:yida-operate')")
    await admin.query("INSERT INTO user_roles VALUES ($1,'operators')", [secondAdmin.actorId])
    principal = secondAdmin
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      data(await state(true, 2), 200)
      const rows = await actions()
      expect(rows.slice(1)).toEqual(['save_setting', 'disable_setting', 'enable_setting'].map((action, i) => ({
        id: expect.any(String), created_at: expect.any(Date), tenant_id: owner.tenantId, owner_id: owner.actorId,
        operator_id: i === 2 ? secondAdmin.actorId : owner.actorId, action, target_ref: targetRef,
        result_version: i + 1, command_id: null, connection_id: null, outcome: 'committed', run_updated_at: null,
      })))
      for (const statement of ["UPDATE integration_yida_config_actions SET operator_id='different'",
        'DELETE FROM integration_yida_config_actions', 'TRUNCATE integration_yida_config_actions']) {
        await expect(admin.query(statement)).rejects.toThrow('YIDA_SEND_APPROVAL_IMMUTABLE')
      }
      await expect(admin.query(YIDA_CONFIG_ACTIONS_DOWN_SQL)).rejects.toThrow('YIDA_CONFIG_ACTIONS_PRESENT')
      expect(await actions()).toEqual(rows)
    } finally { vi.unstubAllEnvs() }
  })

  async function initializeActivity() {
    await initializedTarget()
    await admin.query(`ALTER TABLE users ADD COLUMN name text, ADD COLUMN username text, ADD COLUMN email text, ADD COLUMN mobile text;
      CREATE TABLE user_login_aliases(user_id text, normalized_value text);
      CREATE TABLE directory_accounts(id uuid, external_user_id text, open_id text, union_id text);
      CREATE TABLE directory_account_links(local_user_id text, directory_account_id uuid)`)
  }

  it('uses the initialization slot lock and a plain SELECT on the immutable activity anchor', async () => {
    await initializeActivity()
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      sql.length = 0
      data(await activity(), 200)
      const anchor = sql.findIndex(text => text.includes('FROM integration_yida_initialization_anchor'))
      expect(sql[anchor - 1]).toContain('pg_advisory_xact_lock(')
      expect(sql[anchor]).not.toMatch(/\bFOR\b/iu)
    } finally { vi.unstubAllEnvs() }
  })

  it('masks account, directory and login identifiers in both operator names and the roster', async () => {
    await initializeActivity()
    const account = randomUUID()
    await admin.query("INSERT INTO role_permissions VALUES ('operators','admin:yida-operate')")
    await admin.query("INSERT INTO user_roles VALUES ($1,'operators')", [owner.actorId])
    await admin.query("UPDATE users SET username='user1', email='user@example.test', mobile='12345678' WHERE id=$1", [owner.actorId])
    await admin.query("INSERT INTO user_login_aliases VALUES ($1,'alias1')", [owner.actorId])
    await admin.query("INSERT INTO directory_accounts VALUES ($1,'external1','open1','union1'),($2,'external2',NULL,NULL)", [account, randomUUID()])
    await admin.query('INSERT INTO directory_account_links SELECT $1, id FROM directory_accounts', [owner.actorId])
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      for (const name of [owner.actorId, account, 'external1', 'external2', 'open1', 'union1',
        ' USER1 ', 'user@example.test', '1234-5678', 'alias1', '登记人']) {
        await admin.query('UPDATE users SET name=$1 WHERE id=$2', [name, owner.actorId])
        const operatorName = name === '登记人' ? name : null
        expect(data(await activity(), 200)).toEqual({ isMember: true, members: [operatorName ?? '未命名成员'],
          entries: [{ occurredAt: expect.any(String), operatorName, action: 'initialize', form: '表单 1', started: false }] })
      }
    } finally { vi.unstubAllEnvs() }
  })

  it('gates the roster, role hint and last 100 tenant actions independently of send and multi-target', async () => {
    await initializeActivity()
    await admin.query("UPDATE users SET name=CASE WHEN id=$1 THEN '登记人' ELSE '接班人' END", [owner.actorId])
    const status = () => http('GET', '/initialization', undefined, roleHeaders)
    const oldStatus = data(await status(), 200)
    expect(oldStatus).not.toHaveProperty('ownerRoleEnabled')
    denied(await activity(), 404, 'NOT_FOUND')
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      denied(await http('GET', '/owner-activity'), 404, 'NOT_FOUND')
      denied(await http('GET', '/owner-activity', undefined, { 'X-MetaSheet-Yida-Owner-Role-Version': '2' }), 404, 'NOT_FOUND')
      denied(await http('GET', '/owner-activity', undefined, { ...roleHeaders, 'X-Tenant-Id': 'other' }), 400, 'YIDA_OWNER_HTTP_INPUT')
      const cached = await http('GET', '/initialization')
      denied(cached, 403, 'YIDA_INITIALIZATION_DENIED')
      expect(cached.headers['x-yida-owner-reason']).toBeUndefined()
      const blocked = await status()
      denied(blocked, 403, 'YIDA_INITIALIZATION_DENIED')
      expect(blocked.headers['x-yida-owner-reason']).toBe('YIDA_OWNER_MEMBERSHIP_REQUIRED')
      const initial = { occurredAt: expect.any(String), operatorName: '登记人', action: 'initialize', form: '表单 1', started: false }
      await admin.query('DELETE FROM subject_authorization_versions WHERE subject_id=$1', [owner.actorId])
      expect(data(await activity(), 200)).toEqual({ isMember: false, members: [], entries: [initial] })
      expect((await admin.query('SELECT 1 FROM subject_authorization_versions WHERE subject_id=$1', [owner.actorId])).rows).toEqual([])

      // An active integration administrator with a direct grant may not read it.
      principal = secondAdmin
      await admin.query("DELETE FROM user_roles WHERE user_id=$1", [principal.actorId])
      await admin.query("UPDATE users SET role='user' WHERE id=$1", [principal.actorId])
      await admin.query("INSERT INTO user_roles VALUES ($1,'integration_admin')", [principal.actorId])
      await admin.query("INSERT INTO user_namespace_admissions VALUES ($1,'integration',true)", [principal.actorId])
      await admin.query("INSERT INTO user_permissions VALUES ($1,'integration:admin'),($1,'admin:yida-operate')", [principal.actorId])
      denied(await activity(), 403, 'YIDA_OWNER_MEMBERSHIP_REQUIRED')
      await admin.query("INSERT INTO role_permissions VALUES ('operators','admin:yida-operate'),('backup','admin:yida-operate')")
      await admin.query("INSERT INTO user_roles VALUES ($1,'operators'),($1,'backup')", [principal.actorId])
      expect(data(await status(), 200)).toEqual({ ...oldStatus, ownerRoleEnabled: true })
      expect(data(await http('GET', '/initialization'), 200)).toEqual(oldStatus)
      expect(data(await activity(), 200)).toEqual({ isMember: true, members: ['接班人'], entries: [initial] })
      await admin.query("UPDATE users SET name='新姓名' WHERE id=$1", [owner.actorId])
      await admin.query("INSERT INTO user_roles VALUES ($1,'operators')", [owner.actorId])
      const renamed = data(await activity(), 200)
      expect(renamed.members).toEqual(expect.arrayContaining(['接班人', '新姓名']))
      expect(renamed.entries).toEqual([{ ...initial, operatorName: '新姓名' }])
      await admin.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1', [owner.actorId])
      expect(data(await activity(), 200)).toEqual({ isMember: true, members: ['接班人'], entries: [{ ...initial, operatorName: null }] })
      await admin.query(`INSERT INTO integration_yida_config_actions
        (id,tenant_id,owner_id,operator_id,action,result_version,outcome,created_at)
        SELECT v,$1,$2,$3,'save_setup_draft',1,'committed','epoch' FROM unnest($4::text[]) v`,
      [owner.tenantId, owner.actorId, secondAdmin.actorId, Array.from({ length: 101 }, () => randomUUID())])
      await admin.query(`INSERT INTO integration_yida_config_actions
        (id,tenant_id,owner_id,operator_id,action,result_version,outcome)
        VALUES ($1,'another-tenant',$2,$2,'discard_setup_draft',1,'committed')`, [randomUUID(), secondAdmin.actorId])
      const page = data(await activity(), 200).entries as Row[]
      expect(page).toHaveLength(100)
      expect(page.every(item => item.action === 'save_setup_draft' && item.operatorName === '接班人'
        && Date.parse(String(item.occurredAt)) > 0 && item.form === null)).toBe(true)
      await admin.query("INSERT INTO user_orgs VALUES ($1,'another-tenant',true)", [secondAdmin.actorId])
      principal = { ...secondAdmin, tenantId: 'another-tenant' }
      denied(await activity(), 403, 'YIDA_INITIALIZATION_DENIED')
      principal = secondAdmin
      await admin.query("DELETE FROM user_roles WHERE role_id IN ('operators','backup')")
      denied(await activity(), 403, 'YIDA_OWNER_MEMBERSHIP_REQUIRED')
    } finally { vi.unstubAllEnvs() }
  })

  it.each([1, 2])('isolates revoked slot %i while keeping the original list, settings and new registrations', async slot => {
    const { commandId, targetRef, save, post, list, addTarget } = await managedTarget()
    const saved = data(await post('save', save), 200)
    const before = data(await http('GET', '/targets'), 200)
    const targets = before.targets as Row[]
    const { command } = await reviewedItem(targetRef, 'shown')
    const { grantId } = data(await http('POST', '/approvals', command), 201)
    await admin.query(`UPDATE integration_yida_credential_materials SET status='revoked',material_encrypted=NULL
      WHERE credential_ref=(SELECT credential_ref FROM integration_yida_approved_target WHERE slot=$1)`, [slot])
    expect(data(await http('GET', '/targets'), 200)).toEqual(before)
    expect(data(await http('GET', '/targets', undefined, targetHeaders), 200).targets).toEqual(
      targets.map(t => t.slot === slot ? { ...t, credentialUnavailable: true } : t))
    expect(data(await list(), 200)).toEqual({ settings: [saved] })
    const update = await post('save', { ...save, expectedVersion: 1 })
    if (slot === 1) {
      expect(data(update, 200)).toEqual({ ...saved, version: 2 })
    } else {
      expect(data(update, 200)).toEqual({ ...saved, version: 2, enabled: false, closedReason: 'TARGET_CREDENTIAL_UNAVAILABLE' })
      denied(await readSecondForm(commandId, save.connectionId), 409, 'YIDA_CONNECTION_TEST_CONFLICT')
      denied(await testAnother(commandId), 409, 'YIDA_CONNECTION_TEST_CONFLICT')
      denied(await http('POST', '/submissions', { grantId, submissionId: randomUUID() }), 503, 'YIDA_OWNER_RUNTIME_UNAVAILABLE')
      expect(tokenBodies).toHaveLength(1)
      expect(delivered).toEqual([])
    }
    const { thirdRef } = await addTarget('FORM-SYNTHETIC-C')
    expect(data(await list(), 200).settings).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetRef, version: 2 }), expect.objectContaining({ targetRef: thirdRef, version: 1 }),
    ]))
    if (slot === 1) {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 12000)
      try {
        expect(data(await testAnother(commandId), 200)).toMatchObject({ formRead: { outcome: 'ok' } })
      } finally { clock.mockRestore() }
    }
  })

  it('stores a closed setting if a current target credential cannot be opened, then accepts a verified edit', async () => {
    const { post, save, settings, prepare } = await managedTarget()
    const result = await admin.query(`SELECT m.material_encrypted FROM integration_yida_credential_materials m
      JOIN integration_yida_approved_target t USING(credential_ref) WHERE t.slot=2`)
    unreadableMaterial = result.rows[0].material_encrypted
    expect(data(await post('save', save), 200)).toEqual({
      ...settings, version: 1, enabled: false, closedReason: 'TARGET_CREDENTIAL_UNAVAILABLE',
    })
    denied(await prepare('shown'), 409, 'YIDA_INITIALIZATION_CONFLICT')
    unreadableMaterial = undefined
    expect(data(await post('save', { ...save, expectedVersion: 1 }), 200)).toEqual({ ...settings, version: 2 })
    expect(delivered).toEqual([])
  })

  it('keeps a different organization disabled even when credentials also differ and the read succeeded', async () => {
    const { commandId, appType, settings, save, post, list } = await managedTarget()
    const material = { ...candidate.material, systemToken: candidate.form.systemToken, userId: candidate.form.userId }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      expect(data(await testAnother(commandId), 200)).toMatchObject({ formRead: { outcome: 'ok' } })
      const { connectionId } = data(await http('POST', '/connections', { name: '不同组织', appType,
        organizationId: 'synthetic-other-org', material }), 201)
      const closed = { ...settings, connectionId, version: 1, enabled: false, closedReason: 'ORGANIZATION_MISMATCH' }
      expect(data(await post('save', { ...save, connectionId }), 200)).toEqual(closed)
      expect(data(await list(), 200)).toEqual({ settings: [closed] })
      expect(delivered).toEqual([])
    } finally { clock.mockRestore() }
  })

  it('persists settings after a fresh form read with the current generation-2 connection', async () => {
    const { commandId, appType, settings, save, post, list } = await managedTarget()
    const material = { ...candidate.material, systemToken: candidate.form.systemToken, userId: candidate.form.userId }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      data(await testAnother(commandId), 200)
      const { connectionId } = data(await http('POST', '/connections', { name: '合成新连接', appType,
        organizationId: 'synthetic-probe-org', material }), 201)
      await changeCredentials(2, material)
      clock.mockReturnValue(Date.now() + 6000)
      expect(data(await readSecondForm(commandId, connectionId), 200)).toMatchObject({ formRead: { outcome: 'ok' } })
      data(await post('save', { ...save, connectionId }), 200)
      expect(data(await list(), 200)).toEqual({ settings: [{ ...settings, connectionId, version: 1 }] })
    } finally { clock.mockRestore() }
  })

  it('requires a fresh read for a replaced saved connection even if the same material was supplied', async () => {
    const { commandId, save, post, settings, list } = await managedTarget()
    // A second process has independently tested the same synthetic material. Use the
    // saved-connection writer and actual row locks without replacing this process's proof.
    const writer = createYidaSavedConnectionRuntime({ database, security, readEnablement: () => 'true',
      hasVerifiedConnection: (actor, input) => actor.actorId === owner.actorId && input.operation === 'replace'
        && input.commandId === commandId && input.appType === settings.config.target.appType })
    await writer.replace(owner, save.connectionId, { expectedVersion: 1,
      material: { ...pair(), systemToken: 'synthetic-probe-system-token', userId: 'synthetic-probe-user' } })
    denied(await post('save', save), 409, 'YIDA_INITIALIZATION_FORM_READ_REQUIRED')
    expect(data(await list(), 200)).toEqual({ settings: [] })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      expect(data(await readSecondForm(commandId, save.connectionId), 200)).toMatchObject({ formRead: { outcome: 'ok' } })
      expect(data(await post('save', { ...save, reread: 'retry' }), 200)).toEqual({ ...settings, version: 1 })
    } finally { clock.mockRestore() }
  })

  it('rechecks a concurrent rotation and sends with the registered material after a single read and save retry', async () => {
    const { commandId, targetRef, save, post, list, settings } = await managedTarget()
    // The saved connection and field read remain valid. Commit a real change in the gap between transactions.
    afterTargetVerification = () => changeCredentials(2)
    const response = await post('save', save)
    denied(response, 409, 'YIDA_INITIALIZATION_CONFLICT')
    expect(response.headers['x-yida-setting-reason']).toBe('YIDA_SETTING_CONNECTION_CHANGED')
    const [first, second] = data(await http('GET', '/targets'), 200).targets as Row[]
    expect(first).not.toHaveProperty('credentialGeneration')
    expect(second).toMatchObject({ slot: 2, targetRef, credentialGeneration: 2 })
    expect(data(await list(), 200)).toEqual({ settings: [] })
    expect(await counts()).toMatchObject({ integration_yida_target_settings: 0, integration_yida_target_reanchors: 1 })
    expect(delivered).toEqual([])
    afterTargetVerification = undefined
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      expect(data(await readSecondForm(commandId, save.connectionId), 200)).toMatchObject({ formRead: { outcome: 'ok' } })
      expect(data(await post('save', { ...save, reread: 'retry' }), 200)).toEqual({
        ...settings, enabled: true, version: 1, notice: 'CREDENTIAL_MISMATCH',
      })
      expect(data(await list(), 200)).toEqual({ settings: [{ ...settings, version: 1 }] })
      expect(tokenBodies.at(-1)?.appKey).toBe(pair().appKey)
    } finally { clock.mockRestore() }
    const { command } = await reviewedItem(targetRef, 'shown')
    const { grantId } = data(await http('POST', '/approvals', command), 201)
    expect(data(await http('POST', '/submissions', { grantId, submissionId: randomUUID() }), 200)).toMatchObject({ status: 'acknowledged' })
    expect(tokenBodies.at(-1)?.appKey).toBe('synthetic-next-key')
    expect(delivered.map(item => item.form)).toEqual([secondForm])
  }, 30000)

  it('requires a new read after expiry, another operator’s read or a restart, with just one committed save each', async () => {
    const { commandId, save, post, list } = await managedTarget()
    const again = () => readSecondForm(commandId, save.connectionId)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15 * 60_000 + 1)
    try {
      const saveAfterRead = async (expectedVersion: number) => {
        const input = { ...save, expectedVersion }
        denied(await post('save', input), 409, 'YIDA_INITIALIZATION_FORM_READ_REQUIRED')
        expect(data(await again(), 200)).toMatchObject({ formRead: { outcome: 'ok' } })
        expect(data(await post('save', { ...input, reread: 'retry' }), 200))
          .toMatchObject({ enabled: true, version: expectedVersion + 1 })
      }
      await saveAfterRead(0)
      await admin.query("INSERT INTO role_permissions VALUES ('operators','admin:yida-operate')")
      await admin.query("INSERT INTO user_roles VALUES ($1,'operators')", [secondAdmin.actorId])
      principal = secondAdmin
      vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
      clock.mockReturnValue(Date.now() + 6000)
      expect(data(await again(), 200)).toMatchObject({ formRead: { outcome: 'ok' } })
      principal = owner
      vi.unstubAllEnvs()
      denied(await again(), 429, 'YIDA_CONNECTION_TEST_THROTTLED')
      clock.mockReturnValue(Date.now() + 6000)
      await saveAfterRead(1)
      for (const stop of stops.splice(0)) await stop()
      const owned = server!
      owned.closeAllConnections()
      await new Promise<void>(resolve => owned.close(() => resolve()))
      await start()
      await saveAfterRead(2)
      expect(data(await list(), 200)).toMatchObject({ settings: [{ version: 3, enabled: true }] })
      expect((await admin.query("SELECT result_version FROM integration_yida_config_actions WHERE action='save_setting' ORDER BY result_version"))
        .rows.map(row => row.result_version)).toEqual([1, 2, 3])
      expect(delivered).toEqual([])
    } finally { clock.mockRestore(); vi.unstubAllEnvs() }
  }, 30000)

  it('preserves a different registered key mapping disabled, then clears the reason on a verified edit', async () => {
    const { commandId, save, post, list } = await managedTarget()
    const [first] = data(await http('GET', '/targets'), 200).targets as Row[]
    const targetRef = first.targetRef
    const original = example().config as {
      target: { appType: string; formUuid: string }
      fieldCatalog: Array<{ id: string; control: string; required: boolean }>
      fieldMap: Array<{ source: string; target: string }>
    }
    // Both destinations are present, editable text fields. Only one is in the registered key.
    const fieldCatalog = [...original.fieldCatalog.slice(0, 8), { id: 'alternate', control: 'text', required: false }]
    const config = { ...original, fieldCatalog, fieldMap: original.fieldMap.slice(0, 8) }
    const input = { ...save, targetRef, config, columns: config.fieldMap.map(({ source }, i) =>
      ({ source, fieldId: i === 7 ? 'plmQty' : 'source' + i })) }
    controls = fieldCatalog.map(field => ({ fieldId: field.id, label: field.id, required: field.required,
      componentName: field.control === 'number' ? 'NumberField' : 'TextField' }))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      data(await http('POST', '/initialization/connection-test', { commandId, connectionId: save.connectionId,
        mode: 'saved', form: config.target }), 200)
      // parentCode is optional at registration, so moving it does not drop any required mapping.
      const different = { ...config, fieldMap: config.fieldMap.map(m => m.source === 'parentCode' ? { ...m, target: 'alternate' } : m) }
      const saved = data(await post('save', { ...input, config: different }), 200)
      expect(saved).toMatchObject({ config: different, enabled: false, version: 1, closedReason: 'KEY_MISMATCH' })
      expect(data(await list(), 200)).toEqual({ settings: [saved] })
      denied(await post('state', { sheetId, targetRef, expectedVersion: 1, enabled: true }), 409, 'YIDA_INITIALIZATION_CONFLICT')
      denied(await post('draft', { sheetId, targetRef, version: 1, recordId: 'shown' }), 409, 'YIDA_INITIALIZATION_CONFLICT')
      const corrected = data(await post('save', { ...input, expectedVersion: 1 }), 200)
      expect(corrected).toMatchObject({ config, enabled: true, version: 2 })
      expect(corrected).not.toHaveProperty('closedReason')
      expect(delivered).toEqual([])
    } finally { clock.mockRestore() }
  })

  it('blocks prior approvals, pending sends and new drafts when a changed form disables an active setting', async () => {
    const { targetRef, post, save, prepare, commandId } = await managedTarget()
    data(await post('save', save), 200)
    const first = await reviewedItem(targetRef, 'shown')
    const second = await reviewedItem(targetRef, 'second')
    const { grantId } = data(await http('POST', '/approvals', first.command), 201)
    controls = components.slice(1)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      data(await readSecondForm(commandId, save.connectionId), 200)
      const input = { ...save, expectedVersion: 1, name: '改过的配置' }
      denied(await post('save', input), 409, 'YIDA_INITIALIZATION_FORM_READ_REQUIRED')
      const saved = data(await post('save', { ...input, reread: 'retry' }), 200)
      expect(saved).toMatchObject({ version: 2, name: input.name, config: save.config, enabled: false, closedReason: 'FORM_READ_REQUIRED' })
      const stale = await post('save', { ...input, reread: 'changed' })
      expect(stale.headers['x-yida-setting-reason']).toBe('YIDA_SETTING_CHANGED')
      expect((await prepare('shown', 2)).status).toBe(409)
      expect((await http('POST', '/approvals', second.command)).status).toBe(409)
      denied(await http('POST', '/submissions', { grantId, submissionId: randomUUID() }), 503, 'YIDA_OWNER_RUNTIME_UNAVAILABLE')
      expect((await counts()).integration_yida_send_admissions).toBe(0)
      expect(delivered).toEqual([])
    } finally { clock.mockRestore() }
  }, 30000)

  it('#7251: registers B, saves its five fields, intersects one selected row, invalidates stale grants and retries B only', async () => {
    const { old, appType, targetRef, settings, config, fieldMap, fieldCatalog, values, save, post, list, prepare, addTarget } = await managedTarget()
    expect(data(await list(), 200)).toEqual({ settings: [] })
    denied(await post('save', { ...save, confirmRequired: false }), 400, 'YIDA_OWNER_HTTP_INPUT')
    denied(await post('save', { ...save, config: { ...config, fieldMap: fieldMap.slice(1) } }), 400, 'YIDA_INITIALIZATION_INPUT')
    denied(await post('save', { ...save, config: { ...config, target: { appType, formUuid: 'other' } } }), 409, 'YIDA_INITIALIZATION_APP_MISMATCH')
    const weakened = fieldCatalog.map(item => ({ ...item, required: false }))
    denied(await post('save', { ...save, config: { ...config, fieldCatalog: weakened } }), 409, 'YIDA_INITIALIZATION_FORM_READ_REQUIRED')
    const results = await Promise.all([post('save', save), post('save', save)])
    expect(results.map(response => response.status).sort()).toEqual([200, 409])
    expect(data(await list(), 200)).toEqual({ settings: [{ ...settings, version: 1 }] })
    principal = secondAdmin
    denied(await list(), 403, 'YIDA_INITIALIZATION_DENIED')
    principal = owner
    // Soft deletion retains rows and settings. Even their owner must not see, edit or prepare them.
    sheetLive = false
    denied(await list(), 403, 'YIDA_INITIALIZATION_DENIED')
    denied(await post('save', { ...save, expectedVersion: 1 }), 403, 'YIDA_INITIALIZATION_DENIED')
    denied(await post('state', { sheetId, targetRef, enabled: false, expectedVersion: 1 }), 403, 'YIDA_INITIALIZATION_DENIED')
    denied(await prepare('shown'), 403, 'YIDA_INITIALIZATION_DENIED')
    sheetLive = true
    expect(data(await list(), 200)).toEqual({ settings: [{ ...settings, version: 1 }] })
    expect(data(await prepare('excluded'), 200)).toEqual({ matched: false, draft: null })
    for (const row of ['blocked', 'missing']) denied(await prepare(row), 403, 'YIDA_SHEET_SOURCE_DENIED')
    readable = false
    expect((await prepare('shown')).status).toBe(400)
    readable = true
    const select = async (version = 1) => {
      const draft = data(await prepare('shown', version), 200).draft as Row
      return { operationId: draft.operationId, rowKey: (draft.rows as Row[])[0].rowKey, targetRef }
    }
    const approve = (selected: Row) => http('POST', '/approvals', { ...selected, confirmationId: randomUUID(), acknowledgeOnce: true })
    const selected = await select()
    const preview = data(await http('POST', '/preview', selected), 200)
    expect(preview.payload).toEqual(Object.fromEntries(components.map((c, i) => [c.fieldId, values[i]])))
    expect(delivered).toEqual([])
    await admin.query(`UPDATE meta_records SET data=data || '{"source2":"edited"}' WHERE id='shown'`)
    expect((await approve(selected)).status).toBe(409)
    const next = await select()
    expect(next.operationId).not.toBe(selected.operationId)
    const stale = data(await approve(next), 201)
    const state = (enabled: boolean, expectedVersion: number) => post('state', { sheetId, targetRef, expectedVersion, enabled })
    expect(data(await state(false, 1), 200)).toMatchObject({ version: 2, enabled: false })
    expect((await prepare('shown', 2)).status).toBe(409)
    const send = (grantId: unknown) => http('POST', '/submissions', { grantId, submissionId: randomUUID() })
    // The private send port masks admission refusals. Verify no grant was consumed and no request left.
    denied(await send(stale.grantId), 503, 'YIDA_OWNER_RUNTIME_UNAVAILABLE')
    expect((await counts()).integration_yida_send_admissions).toBe(0)
    expect(data(await state(true, 2), 200)).toMatchObject({ version: 3, enabled: true })
    expect((await approve(next)).status).toBe(409)
    const current = await select(3)
    // Disabling the setting blocks use of the old grant but does not revoke its reservation.
    denied(await approve(current), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    expect(data(await http('POST', '/approvals/' + stale.grantId + '/revoke', {}), 200)).toMatchObject({ revoked: true })
    const live = data(await approve(current), 201)
    expect(delivered).toEqual([])
    tokenOutcome = 'reject'
    expect(data(await send(live.grantId), 200)).toMatchObject({ status: 'prepared', retryAvailable: true, externalWriteAttempted: false })
    expect(data(await http('GET', '/approvals/' + String(live.grantId)), 200)).toMatchObject({ retryAvailable: true })
    tokenOutcome = 'ok'
    const retry = { grantId: live.grantId, submissionId: randomUUID(), acknowledgeOnce: true }
    const retried = data(await http('POST', '/submissions/retry', retry), 200)
    expect(retried).toMatchObject({ status: 'acknowledged', externalWriteAttempted: true })
    expect(data(await http('POST', '/submissions/retry', retry), 200)).toMatchObject({ status: 'acknowledged', reused: true })
    expect(delivered).toEqual([{ form: secondForm, values: { ...(preview.payload as Row), textField_col2: 'edited' } }])
    expect(await sealedTargetSnapshot()).toEqual(old)
    // A changed view, mapping or state never grants permission to repeat a successful create.
    const edited = { ...save, expectedVersion: 3, name: '合成 B 修订',
      columns: columns.map((c, i) => ({ ...c, fieldId: columns[[0, 1, 2, 4, 3][i]].fieldId })) }
    expect(data(await post('save', edited), 200)).toMatchObject({ version: 4, columns: edited.columns })
    expect((await approve(await select(4))).status).toBe(409)
    const { thirdRef, thirdConfig } = await addTarget('FORM-SYNTHETIC-C')
    data(await state(false, 4), 200)
    expect(data(await list(), 200).settings).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetRef, version: 5, enabled: false, columns: edited.columns }),
      expect.objectContaining({ targetRef: thirdRef, version: 1, enabled: true, config: thirdConfig }),
    ]))
    expect(delivered).toHaveLength(1)
    expect(await sealedTargetSnapshot()).toEqual(old)
  }, 30000)

  it('#7366: a managed target with a mapped multi-choice field drafts its row, previews and approves the mapped list and sends it once', async () => {
    const { targetRef, save, post, prepare, values } = await managedTarget(false, true)
    data(await post('save', save), 200)
    // The setting as the dialog saves it: one sheet value per row, mapped to a list of options.
    const draft = data(await prepare('shown'), 200).draft as Row
    const selected = { operationId: draft.operationId, rowKey: (draft.rows as Row[])[0].rowKey, targetRef }
    const preview = data(await http('POST', '/preview', selected), 200)
    expect(preview.payload).toEqual({ ...Object.fromEntries(components.map((c, i) => [c.fieldId, values[i]])), [flags.fieldId]: ['y', 'x'] })
    const grant = data(await http('POST', '/approvals', { ...selected, confirmationId: randomUUID(), acknowledgeOnce: true }), 201)
    expect(delivered).toEqual([])
    const submission = { grantId: grant.grantId, submissionId: randomUUID() }
    expect(data(await http('POST', '/submissions', submission), 200)).toMatchObject({ status: 'acknowledged', reused: false })
    expect(data(await http('POST', '/submissions', submission), 200)).toMatchObject({ status: 'acknowledged', reused: true })
    expect(delivered).toEqual([{ form: secondForm, values: preview.payload }])
    // A sheet value with no matching option blocks its row before any draft or audit row is written. It is not an outage:
    // one fixed 422, the same on every retry, and neither the answer nor the log holds the cell value.
    await admin.query(`UPDATE meta_records SET data=data || '{"memo":"SYN-F9"}' WHERE id='second'`)
    const before = await counts()
    logs.length = 0
    for (const attempt of [1, 2]) {
      const refused = await prepare('second')
      denied(refused, 422, 'YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED')
      expect(JSON.stringify(refused.body).includes('SYN-F9'), String(attempt)).toBe(false)
    }
    expect(logs.length).toBeGreaterThan(0)
    expect(inspect(logs, { depth: null, colors: false, getters: false }).includes('SYN-F9')).toBe(false)
    // An empty cell (cleared in the grid, null or never filled) in the required field: also a fixed 422, the same when
    // another column is empty too. The answer names no column, row or value.
    for (const change of [`data || '{"memo":""}'`, `data || '{"memo":null}'`, `data - 'memo'`, `data || '{"memo":"SYN-F9","source3":""}'`]) {
      await admin.query(`UPDATE meta_records SET data=${change} WHERE id='second'`)
      const refused = await prepare('second')
      denied(refused, 422, 'YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY')
      expect(JSON.stringify(refused.body)).not.toMatch(/memo|source3|second|SYN-F9/u)
    }
    await admin.query(`UPDATE meta_records SET data=data || '{"source3":"spec"}' WHERE id='second'`)
    expect(await counts()).toEqual(before)
    expect(delivered).toHaveLength(1)
    // Corrected in the sheet, the same row is drafted.
    await admin.query(`UPDATE meta_records SET data=data || '{"memo":"F2"}' WHERE id='second'`)
    expect((data(await prepare('second'), 200).draft as Row).rowCount).toBe(1)
  }, 30000)

  async function reviewedItem(targetRef: unknown, recordId: string) {
    const draft = data(await http('POST', '/target-settings/draft', { sheetId, targetRef, version: 1, recordId }), 200).draft as Row
    const selection = { operationId: draft.operationId, rowKey: (draft.rows as Row[])[0].rowKey, targetRef }
    const { planDigest, rowPayloadDigest } = data(await http('POST', '/preview', selection), 200)
    return { selection, command: { ...selection, planDigest, rowPayloadDigest, confirmationId: randomUUID(), acknowledgeOnce: true } }
  }

  async function submittedMaterial(unknownReceipt = false) {
    const { targetRef, post, save, addTarget } = await managedTarget(true)
    data(await post('save', save), 200)
    const scope = { sheetId, targetRef, version: 1 }
    const { command } = await reviewedItem(targetRef, 'shown')
    const { grantId } = data(await http('POST', '/approvals', command), 201)
    loseReceipt = unknownReceipt
    const send = data(await http('POST', '/submissions', { grantId, submissionId: randomUUID() }), 200)
    expect(send.status).toBe(unknownReceipt ? 'outcome_unknown' : 'acknowledged')
    expect(delivered).toEqual([{ form: secondForm, values: expect.objectContaining({ [qty.fieldId]: 10 }) }])
    const history = async (overrides: Row = {}) => {
      const input = { ...scope, recordIds: ['shown'], ...overrides }
      const result = data(await post('history', input), 200)
      expect(result).toMatchObject({ sheetId, targetRef: input.targetRef, version: input.version })
      return result.items as Row[]
    }
    const edit = (value: number) => admin.query(`UPDATE meta_records SET version=version+1,
      data=data || jsonb_build_object('plmQty',$1::integer) WHERE id='shown'`, [value])
    const review = (item: Row) => ({ ...scope, recordId: 'shown', ledgerId: item.ledgerId,
      reviewToken: item.reviewToken, confirmReviewed: true })
    return { scope, post, save, addTarget, history, edit, review }
  }

  it('material review: compares delivered quantity per target, records one receipt and never reopens the create fence', async () => {
    const { scope, post, addTarget, history, edit, review } = await submittedMaterial()
    const { thirdRef } = await addTarget('FORM-SYNTHETIC-C')
    const exchanges = tokenBodies.length
    const before = await counts()
    ownerSend = false
    const [sent, other, skipped] = await history({ recordIds: ['shown', 'second', 'excluded'] })
    expect(sent).toEqual({ recordId: 'shown', sourceKind: 'plm', ledgerId: expect.any(String), status: 'acknowledged',
      updatedAt: expect.any(String), settingVersion: 1, comparison: 'unchanged', changes: [], reviewToken: null, reviewedAt: null })
    expect(other).toMatchObject({ recordId: 'second', sourceKind: 'sheet', ledgerId: null, status: 'unsubmitted', comparison: 'none' })
    expect(skipped).toMatchObject({ recordId: 'excluded', ledgerId: null, status: 'filtered', reviewToken: null })
    await edit(12)
    const [change] = await history()
    expect(change).toEqual({ ...sent, comparison: 'changed', changes: [{ fieldId: 'plmQty', before: 10, after: 12 }],
      reviewToken: expect.stringMatching(/^[a-f0-9]{64}$/u) })
    expect(await history({ targetRef: thirdRef })).toEqual([expect.objectContaining({
      recordId: 'shown', ledgerId: null, status: 'unsubmitted', comparison: 'none', changes: [], reviewToken: null })])
    expect(await counts()).toEqual(before)
    const command = review(change)
    denied(await post('review', { ...command, targetRef: thirdRef }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    const results = await Promise.all([post('review', command), post('review', command)])
    const receipt = data(results[0], 200)
    expect(receipt).toEqual({ ...scope, item: { ...change, comparison: 'reviewed', reviewToken: null, reviewedAt: expect.any(String) } })
    expect(data(results[1], 200)).toEqual(receipt)
    expect(await history()).toEqual([receipt.item])
    expect(await counts()).toEqual({ ...before, integration_yida_material_reviews: 1 })
    expect((await admin.query('SELECT ledger_id,actor_id,setting_version,record_version FROM integration_yida_material_reviews')).rows)
      .toEqual([{ ledger_id: sent.ledgerId, actor_id: owner.actorId, setting_version: 1, record_version: 2 }])
    await expect(admin.query('DELETE FROM integration_yida_material_reviews')).rejects.toThrow('YIDA_SEND_APPROVAL_IMMUTABLE')
    await expect(admin.query(YIDA_MATERIAL_REVIEWS_DOWN_SQL.replaceAll('public.', ident(schema) + '.')))
      .rejects.toThrow('YIDA_MATERIAL_REVIEWS_PRESENT')
    ownerSend = true
    // A fresh draft may be produced, but the original reservation still prohibits creating a duplicate.
    const draft = data(await post('draft', { ...scope, recordId: 'shown' }), 200).draft as Row
    denied(await http('POST', '/preview', { operationId: draft.operationId, rowKey: (draft.rows as Row[])[0].rowKey,
      targetRef: scope.targetRef }), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    await edit(13)
    const [next] = await history()
    expect(next).toMatchObject({ comparison: 'changed', changes: [{ fieldId: 'plmQty', before: 10, after: 13 }], reviewedAt: null })
    denied(await post('review', command), 409, 'YIDA_INITIALIZATION_CONFLICT')
    // Returning to the previously reviewed value still names a different record revision.
    await edit(12)
    const [again] = await history()
    expect(again.comparison).toBe('changed')
    expect(again.reviewToken).not.toBe(change.reviewToken)
    denied(await post('review', command), 409, 'YIDA_INITIALIZATION_CONFLICT')
    expect(delivered).toHaveLength(1)
    expect(tokenBodies).toHaveLength(exchanges)
    const output = inspect(logs, { depth: null, colors: false, getters: false })
    for (const value of [String(change.reviewToken), 'private-part', 'synthetic-instance']) expect(output.includes(value)).toBe(false)
  }, 30000)

  it('material review: rejects stale, over-broad and unauthorized requests before recording a review', async () => {
    const { scope, post, history, edit, review } = await submittedMaterial()
    await edit(12)
    const input = { ...scope, recordIds: ['shown'] }
    const [item] = await history()
    const command = review(item)
    const before = await counts()
    const [unassociated] = data(await http('GET', '/targets'), 200).targets as Row[]
    expect(unassociated.slot).toBe(1)
    denied(await post('history', { ...input, targetRef: unassociated.targetRef }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    denied(await post('review', { ...command, targetRef: unassociated.targetRef }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    for (const recordIds of [[], ['shown', 'shown'], Array.from({ length: 21 }, (_, i) => String(i))]) {
      denied(await post('history', { ...scope, recordIds }), 400, 'YIDA_OWNER_HTTP_INPUT')
    }
    for (const id of ['blocked', 'missing']) {
      denied(await post('history', { ...scope, recordIds: ['shown', id] }), 403, 'YIDA_SHEET_SOURCE_DENIED')
    }
    denied(await post('review', { ...command, confirmReviewed: false }), 400, 'YIDA_OWNER_HTTP_INPUT')
    denied(await post('review', { ...command, changes: [] }), 400, 'YIDA_OWNER_HTTP_INPUT')
    for (const overrides of [{ reviewToken: 'f'.repeat(64) }, { recordId: 'second' }, { ledgerId: randomUUID() }, { version: 2 }]) {
      denied(await post('review', { ...command, ...overrides }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    }
    await admin.query("INSERT INTO user_orgs VALUES($1,'other',true)", [owner.actorId])
    for (const actor of [secondAdmin, { ...owner, tenantId: 'other' }]) {
      principal = actor
      denied(await post('history', input), 403, 'YIDA_INITIALIZATION_DENIED')
      denied(await post('review', command), 403, 'YIDA_INITIALIZATION_DENIED')
    }
    principal = owner
    sheetLive = false
    denied(await post('history', input), 403, 'YIDA_INITIALIZATION_DENIED')
    denied(await post('review', command), 403, 'YIDA_INITIALIZATION_DENIED')
    sheetLive = true
    // The initial read still allows export but the in-transaction authority no longer does.
    reviewExport = false
    denied(await post('history', input), 403, 'YIDA_INITIALIZATION_DENIED')
    denied(await post('review', command), 403, 'YIDA_INITIALIZATION_DENIED')
    reviewExport = true
    hiddenAtReview = 'plmQty'
    denied(await post('history', input), 403, 'YIDA_INITIALIZATION_DENIED')
    denied(await post('review', command), 403, 'YIDA_INITIALIZATION_DENIED')
    expect(await counts()).toEqual(before)
    expect(delivered).toHaveLength(1)
    await admin.query(YIDA_MATERIAL_REVIEWS_DOWN_SQL.replaceAll('public.', ident(schema) + '.'))
    expect((await counts()).integration_yida_material_reviews).toBeUndefined()
  }, 30000)

  it('material review: ignores unmapped edits, hides filtered deliveries and keeps distinct source keys separate', async () => {
    const { scope, history, edit } = await submittedMaterial()
    const [original] = await history()
    hiddenAtReview = 'memo'
    await admin.query(`UPDATE meta_records SET version=version+1,data=data || '{"memo":"unmapped"}' WHERE id='shown'`)
    expect(await history()).toEqual([original])
    expect(original).toMatchObject({ comparison: 'unchanged', changes: [], reviewToken: null })
    await admin.query(`UPDATE meta_records SET version=version+1,data=data || '{"source0":"other"}' WHERE id='shown'`)
    expect(await history()).toEqual([{ recordId: 'shown', sourceKind: 'sheet', ledgerId: null, status: 'filtered',
      updatedAt: null, settingVersion: 1, comparison: 'none', changes: [], reviewToken: null, reviewedAt: null }])
    // Two distinct material identities have occupied the same table record. Only the new one is comparable.
    await admin.query(`UPDATE meta_records SET version=version+1,
      data=data || '{"source0":"project","line":"manual:part-two","plmQty":20}' WHERE id='shown'`)
    const { command } = await reviewedItem(scope.targetRef, 'shown')
    const { grantId } = data(await http('POST', '/approvals', command), 201)
    expect(data(await http('POST', '/submissions', { grantId, submissionId: randomUUID() }), 200).status).toBe('acknowledged')
    await edit(21)
    const items = await history()
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ sourceKind: 'sheet', comparison: 'changed', changes: [{ fieldId: 'plmQty', before: 20, after: 21 }] })
    expect(items[1]).toMatchObject({ ledgerId: original.ledgerId, comparison: 'unavailable', changes: [], reviewToken: null })
    expect(items[0].ledgerId).not.toBe(items[1].ledgerId)
    expect(delivered).toHaveLength(2)
  }, 30000)

  it('material review: rechecks the locked row and never projects old values through a different mapping', async () => {
    const { scope, post, save, history, edit, review } = await submittedMaterial()
    await edit(12)
    const [item] = await history()
    const command = review(item)
    // Simulate a second editor committing after the grid read and before in-transaction reauthorization.
    beforeReviewLock = async () => { await edit(13) }
    denied(await post('review', command), 409, 'YIDA_INITIALIZATION_CONFLICT')
    beforeReviewLock = undefined
    expect(await history()).toMatchObject([{ comparison: 'changed', changes: [{ fieldId: 'plmQty', before: 10, after: 13 }] }])
    const remapped = save.columns.map(column => ({ ...column,
      fieldId: column.fieldId === 'source1' ? 'source2' : column.fieldId === 'source2' ? 'source1' : column.fieldId }))
    data(await post('save', { ...save, expectedVersion: 1, columns: remapped, enabled: false }), 200)
    denied(await post('history', { ...scope, recordIds: ['shown'] }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    denied(await post('review', command), 409, 'YIDA_INITIALIZATION_CONFLICT')
    expect(await history({ version: 2 })).toEqual([{ ...item, comparison: 'unavailable', changes: [], reviewToken: null }])
    denied(await post('review', { ...command, version: 2 }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    expect(await counts()).toMatchObject({ integration_yida_material_reviews: 0, integration_yida_delivery_ledger: 1 })
    expect(delivered).toHaveLength(1)
  }, 30000)

  it('material review: an unknown receipt cannot be confirmed as a reviewed change', async () => {
    const { post, history, edit, review } = await submittedMaterial(true)
    await edit(12)
    const [unknown] = await history()
    expect(unknown).toMatchObject({ status: 'outcome_unknown', reviewToken: null, reviewedAt: null })
    denied(await post('review', { ...review(unknown), reviewToken: 'f'.repeat(64) }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    expect(await counts()).toMatchObject({ integration_yida_material_reviews: 0, integration_yida_delivery_ledger: 1 })
    expect(delivered).toHaveLength(1)
  }, 30000)

  it('#7251/#7279: a reloaded page finds the authorization of a failed delivery and keeps its single retry', async () => {
    const { targetRef, post, save } = await managedTarget(true)
    data(await post('save', save), 200)
    const scope = { sheetId, targetRef, version: 1 }
    const read = async (headers: Record<string, string>) => (data(await http('POST', '/target-settings/history',
      { ...scope, recordIds: ['shown'] }, headers), 200).items as Row[])
    const history = () => read({ 'X-MetaSheet-Yida-History-Version': '2' })
    const { command } = await reviewedItem(targetRef, 'shown')
    const { grantId } = data(await http('POST', '/approvals', command), 201)
    // An authorization alone is not a delivery and must not be listed.
    expect(await history()).toEqual([expect.objectContaining({ ledgerId: null, status: 'unsubmitted' })])
    tokenOutcome = 'reject'
    expect(data(await http('POST', '/submissions', { grantId, submissionId: randomUUID() }), 200))
      .toMatchObject({ status: 'prepared', retryAvailable: true })
    tokenOutcome = 'ok'
    const before = await counts()
    const [item] = await history()
    expect(item).toEqual({ recordId: 'shown', sourceKind: 'plm', ledgerId: expect.any(String), status: 'prepared',
      updatedAt: expect.any(String), settingVersion: 1, comparison: 'none', changes: [], reviewToken: null, reviewedAt: null, grantId })
    expect(await counts()).toEqual(before)
    // A page from before this field parses with a closed key set and must keep working.
    expect((await read({}))[0]).not.toHaveProperty('grantId')
    // Any later edit of the row rules the retry out, and the list says so instead of offering it.
    const stored = (await admin.query('SELECT data FROM meta_records WHERE id=$1', ['shown'])).rows[0].data
    await admin.query("UPDATE meta_records SET data=data || '{\"unmappedNote\":\"edited\"}'::jsonb WHERE id=$1", ['shown'])
    expect((await history())[0]).toMatchObject({ grantId, sourceChanged: true })
    await admin.query('UPDATE meta_records SET data=$2 WHERE id=$1', ['shown', stored])
    expect((await history())[0]).toEqual(item)
    // Nothing from the previous page is needed: the listed number alone leads to the server's decision.
    expect(data(await http('GET', '/approvals/' + String(item.grantId)), 200))
      .toMatchObject({ retryAvailable: true, delivery: { id: item.ledgerId } })
    const retry = (submissionId: string) => http('POST', '/submissions/retry', { grantId: item.grantId, submissionId, acknowledgeOnce: true })
    expect(data(await retry(randomUUID()), 200)).toMatchObject({ status: 'acknowledged', externalWriteAttempted: true })
    // The one retry is used up. Submission refusals are masked by the route; what matters is that nothing is sent.
    expect((await retry(randomUUID())).status).toBeGreaterThanOrEqual(400)
    const [sent] = await history()
    expect(sent).toMatchObject({ ledgerId: item.ledgerId, status: 'acknowledged' })
    expect(sent).not.toHaveProperty('grantId')
    expect(delivered).toHaveLength(1)
  }, 30000)

  it('a superseded admission remains in history without a usable retry or a second token exchange', async () => {
    const { targetRef, post, save } = await managedTarget(true)
    data(await post('save', save), 200)
    const { command } = await reviewedItem(targetRef, 'shown')
    const { grantId } = data(await http('POST', '/approvals', command), 201)
    const original = { grantId, submissionId: randomUUID() }
    const unused = await reviewedItem(targetRef, 'second')
    const old = data(await http('POST', '/approvals', unused.command), 201)
    tokenOutcome = 'reject'
    expect(data(await http('POST', '/submissions', original), 200)).toMatchObject({ status: 'prepared', retryAvailable: true })
    tokenOutcome = 'ok'
    // Direct writer fixture isolates the generation check from the rotation action's expiry guard.
    await changeCredentials(2)
    const before = await counts(), attempts = tokenBodies.length
    expect(data(await http('POST', '/approvals', unused.command), 201))
      .toMatchObject({ grantId: old.grantId, status: 'expired', remainingAttempts: 0, reused: true })
    // Neither reservation may be bypassed by changing the credentials.
    denied(await http('POST', '/preview', unused.selection), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    denied(await http('POST', '/approvals', { ...command, confirmationId: randomUUID() }), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    const observed = data(await http('GET', '/approvals/' + String(grantId)), 200)
    expect(observed).toMatchObject({ approval: { status: 'admitted', remainingAttempts: 0 }, delivery: { status: 'prepared' } })
    expect(observed).not.toHaveProperty('retryAvailable')
    const [item] = data(await http('POST', '/target-settings/history', { sheetId, targetRef, version: 1, recordIds: ['shown'] },
      { 'X-MetaSheet-Yida-History-Version': '2' }), 200).items as Row[]
    expect(item).toMatchObject({ ledgerId: (observed.delivery as Row).id, status: 'prepared' })
    expect(item).not.toHaveProperty('grantId')
    expect((await http('POST', '/submissions', original)).status).toBeGreaterThanOrEqual(400)
    expect((await http('POST', '/submissions/retry', { grantId, submissionId: randomUUID(), acknowledgeOnce: true })).status)
      .toBeGreaterThanOrEqual(400)
    expect(await counts()).toEqual(before)
    expect(tokenBodies).toHaveLength(attempts)
    expect(delivered).toEqual([])
  }, 30000)

  it('recovers committed owner confirmations across role activation without accepting an old preview for a new approval', async () => {
    const { targetRef, post, save } = await managedTarget()
    data(await post('save', save), 200)
    const { command } = await reviewedItem(targetRef, 'shown')
    const { selection } = await reviewedItem(targetRef, 'second')
    const manual = { ...selection, confirmationId: randomUUID(), acknowledgeOnce: true }
    const approve = (body: Row) => http('POST', '/approvals', body, roleHeaders)
    const grant = data(await approve(command), 201)
    const other = data(await approve(manual), 201)
    const before = await counts()
    await admin.query("INSERT INTO role_permissions VALUES ('operators','admin:yida-operate')")
    await admin.query("INSERT INTO user_roles VALUES ($1,'operators')", [owner.actorId])
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      expect(data(await approve(command), 201)).toEqual({ ...grant, reused: true })
      expect(data(await approve(manual), 201)).toEqual({ ...other, reused: true })
      for (const invalid of [{ ...command, rowPayloadDigest: '0'.repeat(64) },
        { ...command, confirmationId: randomUUID() }, { ...manual, confirmationId: randomUUID() }]) {
        denied(await approve(invalid), 409, 'YIDA_SEND_APPROVAL_PREVIEW_STALE')
      }
      readable = false
      for (const replay of [command, manual]) denied(await approve(replay), 409, 'YIDA_SEND_APPROVAL_CONFLICT')
      expect(await counts()).toEqual(before)
    } finally { vi.unstubAllEnvs() }
  }, 30000)

  it('#7279: two rows and two targets get independent, replay-safe approvals and only send on explicit submission', async () => {
    const { targetRef, post, save, addTarget } = await managedTarget()
    data(await post('save', save), 200)
    const extraForm = 'FORM-SYNTHETIC-C'
    const { thirdRef } = await addTarget(extraForm)
    const exchanges = tokenBodies.length
    const items = []
    for (const target of [targetRef, thirdRef]) {
      for (const recordId of ['shown', 'second']) items.push(await reviewedItem(target, recordId))
    }
    expect((await admin.query('SELECT subject_id, version::int FROM subject_authorization_versions')).rows)
      .toEqual([{ subject_id: owner.actorId, version: 1 }])
    const approve = (command: Row) => http('POST', '/approvals', command)
    const { selection, command } = items[0]
    const badPlan = { ...command, planDigest: '0'.repeat(64) }
    const badRow = { ...command, rowPayloadDigest: 'f'.repeat(64) }
    for (const invalid of [badPlan, badRow, { ...command, targetRef: thirdRef }]) {
      denied(await approve(invalid), 409, 'YIDA_SEND_APPROVAL_CONFLICT')
    }
    expect((await counts()).integration_yida_send_approvals).toBe(0)
    const pair = await Promise.all([approve(command), approve(command)])
    const grants = pair.map(reply => data(reply, 201))
    expect(grants.map(g => g.reused).sort()).toEqual([false, true])
    expect(grants[0]).toEqual({ ...grants[1], reused: grants[0].reused })
    expect(grants[0]).toMatchObject({ ...selection, remainingAttempts: 1, maxAttempts: 1 })
    expect(Number(grants[0].expiresAt) - Number(grants[0].approvedAt)).toBe(900000)
    for (const invalid of [badPlan, badRow, { ...command, ttlMs: 1000 }]) {
      denied(await approve(invalid), 409, 'YIDA_SEND_APPROVAL_CONFLICT')
    }
    denied(await approve({ ...command, confirmationId: randomUUID() }), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    denied(await http('POST', '/preview', selection), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    const ready = [grants[0]]
    for (const item of items.slice(1)) ready.push(data(await approve(item.command), 201))
    expect(new Set(ready.map(g => g.grantId)).size).toBe(4)
    expect(await counts()).toMatchObject({ integration_yida_send_approvals: 4, integration_yida_send_approval_audit: 4,
      integration_yida_send_admissions: 0, integration_yida_delivery_ledger: 0 })
    expect(tokenBodies).toHaveLength(exchanges)
    expect(delivered).toEqual([])
    for (const { grantId } of ready) {
      const submission = { grantId, submissionId: randomUUID() }
      expect(data(await http('POST', '/submissions', submission), 200)).toMatchObject({ status: 'acknowledged', reused: false })
      expect(data(await http('POST', '/submissions', submission), 200)).toMatchObject({ status: 'acknowledged', reused: true })
    }
    expect(delivered.map(item => item.form)).toEqual([secondForm, secondForm, extraForm, extraForm])
    expect(await counts()).toMatchObject({ integration_yida_send_approvals: 4, integration_yida_send_approval_audit: 8,
      integration_yida_send_admissions: 4, integration_yida_delivery_ledger: 4 })
    expect(data(await approve(command), 201)).toMatchObject({ grantId: ready[0].grantId, status: 'admitted', remainingAttempts: 0, reused: true })
    denied(await http('POST', '/preview', selection), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
  }, 30000)

  it('#7066: revocation leaves target material untouched, but saving with the revoked connection disables the setting', async () => {
    const { targetRef, post, save } = await managedTarget()
    data(await post('save', save), 200)
    expect(data(await http('POST', `/connections/${save.connectionId}/revoke`, { expectedVersion: 1 }), 200))
      .toEqual({ connectionId: save.connectionId, revoked: true })
    const { command } = await reviewedItem(targetRef, 'shown')
    const grant = data(await http('POST', '/approvals', command), 201)
    expect(delivered).toEqual([])
    expect(data(await http('POST', '/submissions', { grantId: grant.grantId, submissionId: randomUUID() }), 200))
      .toMatchObject({ status: 'acknowledged' })
    expect(delivered.map(item => item.form)).toEqual([secondForm])
    expect(data(await post('save', { ...save, expectedVersion: 1 }), 200))
      .toMatchObject({ version: 2, enabled: false, closedReason: 'CONNECTION_REVOKED' })
    expect(data(await post('save', { ...save, expectedVersion: 2, connectionId: randomUUID() }), 200))
      .toMatchObject({ version: 3, enabled: false, closedReason: 'CONNECTION_REVOKED' })
  }, 30000)
  it('#7279: a live grant reserves this target and business key across operations until revoked or expired', async () => {
    const { targetRef, post, save } = await managedTarget()
    data(await post('save', save), 200)
    await admin.query(`UPDATE meta_records SET data=data || '{"line":"private-shown","source2":"another"}' WHERE id='second'`)
    const first = await reviewedItem(targetRef, 'shown')
    const second = await reviewedItem(targetRef, 'second')
    expect(second.selection.operationId).not.toBe(first.selection.operationId)
    const previous = data(await http('POST', '/approvals', first.command), 201)
    const legacy = { ...second.selection, confirmationId: randomUUID(), acknowledgeOnce: true }
    denied(await http('POST', '/approvals', legacy), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    denied(await http('POST', '/approvals', second.command), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    denied(await http('POST', '/preview', second.selection), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    expect((await counts()).integration_yida_send_approvals).toBe(1)
    expect(data(await http('POST', '/approvals/' + previous.grantId + '/revoke', {}), 200)).toMatchObject({ revoked: true })
    expect(data(await http('POST', '/approvals', first.command), 201)).toMatchObject({ status: 'revoked', reused: true })
    data(await http('POST', '/preview', second.selection), 200)
    const single = data(await http('POST', '/approvals', legacy), 201)
    expect(single).toMatchObject({ status: 'approved', reused: false })
    expect(data(await http('POST', '/approvals', legacy), 201)).toEqual({ ...single, reused: true })
    denied(await http('POST', '/approvals', { ...first.command, confirmationId: randomUUID() }), 409, 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED')
    expect((await counts()).integration_yida_send_approvals).toBe(2)
    expect(data(await http('POST', '/approvals/' + single.grantId + '/revoke', {}), 200)).toMatchObject({ revoked: true })
    expect(data(await http('POST', '/approvals', second.command), 201)).toMatchObject({ status: 'approved', reused: false })
    expect(delivered).toEqual([])
  }, 30000)

  it('#7279: holds the view but leaves the record to the D21 version lock order on every source check', async () => {
    const { targetRef, post, save } = await managedTarget()
    data(await post('save', save), 200)
    // Probe the real locks from another session at entry to the synthetic D21 authority.
    const observed: Array<{ viewLocked: boolean; recordLocked: boolean }> = []
    async function locked(query: string) {
      try {
        const result = await admin.query(query)
        if (result.rows.length !== 1) throw new Error('synthetic row missing')
        return false
      } catch (error) {
        if ((error as { code?: string }).code === '55P03') return true
        throw error
      }
    }
    observeSourceLocks = async () => {
      observed.push({
        viewLocked: await locked("SELECT id FROM meta_views WHERE id='synthetic-view' FOR UPDATE NOWAIT"),
        recordLocked: await locked("SELECT id FROM meta_records WHERE id='shown' FOR NO KEY UPDATE NOWAIT"),
      })
    }
    const { command } = await reviewedItem(targetRef, 'shown')
    expect(observed).toHaveLength(1)
    const grant = data(await http('POST', '/approvals', command), 201)
    expect(observed).toHaveLength(2)
    expect(data(await http('POST', '/approvals', command), 201)).toMatchObject({ grantId: grant.grantId, reused: true })
    expect(observed).toHaveLength(3)
    expect(data(await http('POST', '/submissions', { grantId: grant.grantId, submissionId: randomUUID() }), 200))
      .toMatchObject({ status: 'acknowledged' })
    expect(observed.length).toBeGreaterThanOrEqual(5) // admission and execution
    for (const observation of observed) expect(observation).toEqual({ viewLocked: true, recordLocked: false })
    expect(delivered).toHaveLength(1)
  }, 30000)

  it('stops an already admitted send when the setting is saved disabled during token exchange', async () => {
    const { targetRef, post, save, list } = await managedTarget()
    data(await post('save', save), 200)
    const { command } = await reviewedItem(targetRef, 'shown')
    const { grantId } = data(await http('POST', '/approvals', command), 201)
    duringTokenExchange = async () => {
      duringTokenExchange = undefined
      data(await post('save', { ...save, expectedVersion: 1, reread: 'failed' }), 200)
    }
    denied(await http('POST', '/submissions', { grantId, submissionId: randomUUID() }), 503, 'YIDA_OWNER_RUNTIME_UNAVAILABLE')
    expect(data(await list(), 200)).toMatchObject({ settings: [{ version: 2, enabled: false, closedReason: 'FORM_READ_REQUIRED' }] })
    expect((await counts()).integration_yida_send_admissions).toBe(1)
    expect(delivered).toEqual([])
  }, 30000)

  it('#7279: losing source access during token exchange stops delivery without refunding the consumed attempt', async () => {
    const { targetRef, post, save } = await managedTarget()
    data(await post('save', save), 200)
    const { command } = await reviewedItem(targetRef, 'shown')
    const { grantId } = data(await http('POST', '/approvals', command), 201)
    const submission = { grantId, submissionId: randomUUID() }
    const exchanges = tokenBodies.length
    tokenOutcome = 'lose-read'
    denied(await http('POST', '/submissions', submission), 503, 'YIDA_OWNER_RUNTIME_UNAVAILABLE')
    expect(readable).toBe(false)
    readable = true
    tokenOutcome = 'ok'
    const replay = data(await http('POST', '/submissions', submission), 200)
    expect(replay).toMatchObject({ status: 'prepared', reused: true, externalWriteAttempted: false })
    expect(replay.retryAvailable).not.toBe(true)
    expect(tokenBodies).toHaveLength(exchanges + 1)
    expect(delivered).toEqual([])
    expect(await counts()).toMatchObject({ integration_yida_send_approvals: 1, integration_yida_send_approval_audit: 2,
      integration_yida_send_admissions: 1, integration_yida_delivery_ledger: 1 })
  }, 30000)

  it('#7279: changed sources and lost read permission block affected items before confirmation, replay or send', async () => {
    const { targetRef, post, save } = await managedTarget()
    data(await post('save', save), 200)
    const first = await reviewedItem(targetRef, 'shown')
    const second = await reviewedItem(targetRef, 'second')
    const approve = (command: Row) => http('POST', '/approvals', command)
    readable = false
    denied(await http('POST', '/preview', first.selection), 409, 'YIDA_SEND_APPROVAL_CONFLICT')
    denied(await approve(first.command), 409, 'YIDA_SEND_APPROVAL_CONFLICT')
    readable = true
    await admin.query(`UPDATE meta_records SET data=data || '{"source2":"updated"}' WHERE id='shown'`)
    denied(await approve(first.command), 409, 'YIDA_SEND_APPROVAL_CONFLICT')
    const grant = data(await approve(second.command), 201)
    readable = false
    denied(await approve(second.command), 409, 'YIDA_SEND_APPROVAL_CONFLICT')
    denied(await http('POST', '/submissions', { grantId: grant.grantId, submissionId: randomUUID() }), 503, 'YIDA_OWNER_RUNTIME_UNAVAILABLE')
    readable = true
    expect(data(await approve(second.command), 201)).toEqual({ ...grant, reused: true })
    data(await post('state', { sheetId, targetRef, enabled: false, expectedVersion: 1 }), 200)
    denied(await approve(second.command), 409, 'YIDA_SEND_APPROVAL_CONFLICT')
    expect(await counts()).toMatchObject({ integration_yida_send_approvals: 1, integration_yida_send_approval_audit: 1,
      integration_yida_send_admissions: 0, integration_yida_delivery_ledger: 0 })
    expect(delivered).toEqual([])
  }, 30000)

  it('#7250: concurrent confirmations import slot 1 once, then the saved connection reads only the fields of form B', async () => {
    const input = await initializedTarget()
    const before = await counts(), original = await sealedTargetSnapshot()
    expect(original.map(row => row.slot)).toEqual([1])
    expect(before).toMatchObject({ integration_yida_saved_connections: 0, integration_yida_target_registrations: 0 })
    const status = data(await http('GET', '/initialization'), 200)
    expect(status).toMatchObject({ status: 'initialized', sendEnabled: false, savedConnectionsEnabled: true })
    const [first, second] = await Promise.all([importConnection(input), importConnection(input)])
    const connection = data(first, 200)
    expect(connection).toEqual({ connectionId: expect.any(String), name: input.name, appType: 'synthetic_stock_app',
      organizationId: 'synthetic-probe-org', appKeyHint: 'sy***ey', executorHint: 'sy***er', version: 1 })
    expect(data(second, 200)).toEqual(connection)
    expect(data(await importConnection(input), 200)).toEqual(connection)
    denied(await importConnection({ ...input, name: '另一条连接' }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    expect(data(await http('GET', '/connections'), 200)).toEqual({ connections: [connection] })
    const afterImport = { ...before, integration_yida_saved_connections: 1, integration_yida_config_actions: before.integration_yida_config_actions + 1 }
    expect(await counts()).toEqual(afterImport)
    const actions = await admin.query(`SELECT operator_id,connection_id,result_version,command_id
      FROM integration_yida_config_actions WHERE action='create_connection'`)
    expect(actions.rows).toEqual([{ operator_id: owner.actorId, connection_id: connection.connectionId, result_version: 1, command_id: input.commandId }])
    expect(tokenBodies).toEqual([]); expect(fieldReads).toEqual([])
    const result = data(await readSecondForm(input.commandId, connection.connectionId), 200)
    expect(result).toEqual({ commandId: input.commandId, mode: 'saved', outcome: 'ok', tokenIssued: true,
      tokenRetained: false, externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok',
        fields: secondFields.map(field => ({ ...field, parentId: null })) } })
    expect(tokenBodies).toEqual([pair()])
    expect(fieldReads.map(url => Object.fromEntries(url.searchParams))).toEqual([{ appType: connection.appType,
      formUuid: secondForm, systemToken: 'synthetic-probe-system-token', userId: 'synthetic-probe-user' }])
    expect(data(await http('GET', '/initialization'), 200)).toEqual(status)
    expect(await sealedTargetSnapshot()).toEqual(original)
    expect(await counts()).toEqual(afterImport)
    await changeCredentials(1)
    // Neither a replay nor a different name reveals that a connection was already imported.
    denied(await importConnection(input), 409, 'YIDA_INITIALIZATION_IMPORT_CREDENTIALS_CHANGED')
    denied(await importConnection({ ...input, name: '另一条连接' }), 409, 'YIDA_INITIALIZATION_IMPORT_CREDENTIALS_CHANGED')
    expect(data(await http('GET', '/connections'), 200)).toEqual({ connections: [connection] })
    const output = inspect(logs, { depth: null, colors: false, getters: false })
    for (const value of [...Object.values(pair()), 'synthetic-probe-system-token', 'synthetic-probe-user', 'synthetic-probe-access-token'])
      expect(output.includes(value)).toBe(false)
  })

  it('#7250: the anchor owner must explicitly confirm, and a different admin, tenant or application cannot import or reuse', async () => {
    const input = await initializedTarget(false)
    const before = await counts()
    for (const extra of [{ confirm: false }, { appType: 'APP_OTHER' }, { material: pair() }, { userId: 'different-executor' }])
      denied(await importConnection({ ...input, ...extra }), 400, 'YIDA_OWNER_HTTP_INPUT')
    denied(await importConnection({ ...input, commandId: otherCommand }), 409, 'YIDA_INITIALIZATION_CONFLICT')
    const otherTenant = { ...owner, tenantId: 'synthetic-probe-other-tenant' }
    // The owner belongs to both tenants, so the second tenant reaches the anchor scope check.
    await admin.query('INSERT INTO user_orgs VALUES($1,$2,true)', [owner.actorId, otherTenant.tenantId])
    for (const actor of [secondAdmin, otherTenant]) {
      principal = actor
      denied(await importConnection(input), 403, 'YIDA_INITIALIZATION_DENIED')
    }
    principal = owner
    await admin.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [owner.actorId, owner.tenantId])
    denied(await importConnection(input), 403, 'YIDA_INITIALIZATION_DENIED')
    await admin.query('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2', [owner.actorId, owner.tenantId])
    expect(await counts()).toEqual(before)
    const connection = data(await importConnection(input), 200)
    expect(connection).not.toHaveProperty('organizationId')
    for (const actor of [secondAdmin, otherTenant]) {
      principal = actor
      denied(await readSecondForm(input.commandId, connection.connectionId), 403, 'YIDA_CONNECTION_TEST_DENIED')
    }
    principal = owner
    denied(await readSecondForm(input.commandId, connection.connectionId, 'APP_OTHER'), 409, 'YIDA_CONNECTION_TEST_APP_MISMATCH')
    data(await http('POST', `/connections/${connection.connectionId}/revoke`, { expectedVersion: 1 }), 200)
    denied(await importConnection(input), 409, 'YIDA_INITIALIZATION_CONFLICT')
    denied(await readSecondForm(input.commandId, connection.connectionId), 409, 'YIDA_CONNECTION_TEST_CONNECTION_REVOKED')
    expect(data(await http('GET', '/connections'), 200)).toEqual({ connections: [] })
    expect(await counts()).toEqual({ ...before, integration_yida_saved_connections: 1,
      integration_yida_config_actions: before.integration_yida_config_actions + 2 })
    expect(tokenBodies).toEqual([]); expect(fieldReads).toEqual([])
  })

  it('without a server anchor the probe is UNAVAILABLE; the actual Logger stays values-free on this path', async () => {
    await start(); enablement = 'true'
    denied(await probe(randomUUID(), { 'x-correlation-id': 'PRIVATE_PROBE_CORRELATION_CANARY' }), 503, 'YIDA_CONNECTION_TEST_UNAVAILABLE')
    expect(tokenBodies).toEqual([])
    await provisionYidaInitializationAnchor({ database }, { ownerId: owner.actorId, tenantId: owner.tenantId })
    const anchor = (await admin.query('SELECT command_id FROM integration_yida_initialization_anchor')).rows[0].command_id as string
    expect(data(await probe(anchor, { 'x-correlation-id': 'PRIVATE_PROBE_CORRELATION_CANARY' }), 200).outcome).toBe('ok')
    await new Promise(resolve => setImmediate(resolve))
    const mine = logs.filter(entry => entry.context === 'SyntheticProbeRequestLog')
    expect(mine.length).toBeGreaterThanOrEqual(2)
    for (const entry of mine) expect(entry.message).toBe('YIDA_OWNER_HTTP_INFO')
    const output = inspect(logs, { depth: null, colors: false, getters: false })
    for (const value of [...Object.values(pair()), 'synthetic-probe-access-token', 'PRIVATE_PROBE_CORRELATION_CANARY', 'connection-test', anchor])
      expect(output.includes(value)).toBe(false)
  })

  it('a pasted line break, padding, control or invisible format character in appKey/appSecret/systemToken is 400 before any transaction, exchange or row', async () => {
    const anchor = await provisionYidaInitializationAnchor({ database }, { ownerId: owner.actorId, tenantId: owner.tenantId })
    await start(); enablement = 'true'
    const source = example(), full = { ...pair(), systemToken: 'synthetic-probe-system-token', userId: 'synthetic-probe-user' }
    const seal = (material: Row) => http('POST', '/initialization', { commandId: anchor.commandId, material,
      draft: { config: source.config, rowsText: source.text, allocation: { mode: 'original' } },
      attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-probe-review', organizationId: 'synthetic-probe-org', executionIdentity: full.userId } })
    const before = await counts(); sql.length = 0
    expect(before.integration_yida_initializations).toBe(0); expect(before.integration_yida_credential_materials).toBe(0)
    for (const [key, value] of [['appKey', full.appKey + '\r\n'], ['appSecret', ' ' + full.appSecret], ['appSecret', full.appSecret + '\u00a0'],
      ['appKey', 'synthetic-probe\tapp-key']] as const) {
      denied(await http('POST', '/initialization/connection-test', { commandId: anchor.commandId, mode: 'candidate', material: { ...pair(), [key]: value } }), 400, 'YIDA_OWNER_HTTP_INPUT')
    }
    for (const [key, value] of [['appKey', full.appKey + '\n'], ['appSecret', '\t' + full.appSecret], ['systemToken', full.systemToken + '\r\n'],
      ['systemToken', '\u3000' + full.systemToken], ['systemToken', 'synthetic-probe\u0000system-token']] as const) {
      denied(await seal({ ...full, [key]: value }), 400, 'YIDA_OWNER_HTTP_INPUT')
    }
    // Invisible format characters survive trim() (judge J-F1): without this rule a zero-width space after
    // systemToken was sealed for good and a bidi embedding before appKey was exchanged as sent.
    denied(await seal({ ...full, systemToken: `${full.systemToken}${codeUnit(0x200b)}` }), 400, 'YIDA_OWNER_HTTP_INPUT')
    denied(await http('POST', '/initialization/connection-test', { commandId: anchor.commandId, mode: 'candidate',
      material: { ...pair(), appKey: `${codeUnit(0x202a)}${full.appKey}` } }), 400, 'YIDA_OWNER_HTTP_INPUT')
    // Refused before any transaction, exchange, crypto or write; the slot is still empty and ready.
    expect(sql).toEqual([]); expect(tokenBodies).toEqual([]); expect(await counts()).toEqual(before)
    expect(data(await http('GET', '/initialization'), 200)).toMatchObject({ commandId: anchor.commandId, status: 'ready', draft: null })
    // Nothing was stamped: the same pair without padding is tested at once with exactly one exchange.
    expect(data(await probe(anchor.commandId), 200).outcome).toBe('ok')
    expect(tokenBodies).toEqual([pair()]); expect(await counts()).toEqual(before)
  })
})
