// Actual native core authority + private material/readers + token client/exchange,
// runner, form transport and 088-093. Only the explicit fetch returns synthetic
// native Responses: it cannot access a network. No HTTP/JWT/full-app claim.
import { YIDA_TARGET_SETTINGS_UP_SQL } from '../../src/db/migrations/zzzz20261215110000_create_integration_yida_target_settings'
import { YIDA_TARGET_SETTING_CLOSED_REASON_UP_SQL } from '../../src/db/migrations/zzzz20261229100000_add_integration_yida_target_setting_closed_reason'
import { YIDA_CONFIG_ACTIONS_UP_SQL } from '../../src/db/migrations/zzzz20261228100000_create_integration_yida_config_actions'
import { YIDA_SAVED_CONNECTIONS_UP_SQL } from '../../src/db/migrations/zzzz20261204100000_create_integration_yida_saved_connections'
import { YIDA_ACK_BUSINESS_TIMEZONE_UP_SQL } from '../../src/db/migrations/zzzz20261126202000_pin_yida_ack_business_timezone'
import { YIDA_SEND_RETRY_EVENTS_UP_SQL, YIDA_SEND_RETRY_EVENTS_DOWN_SQL } from '../../src/db/migrations/zzzz20261215120000_create_integration_yida_send_retry_events'
import { YIDA_TARGET_REANCHORS_UP_SQL } from '../../src/db/migrations/zzzz20261227210000_create_integration_yida_target_reanchors'
import { YIDA_RECONCILIATION_GENERATION_UP_SQL } from '../../src/db/migrations/zzzz20261227220000_add_integration_yida_reconciliation_generation'
import { YIDA_MULTI_TARGET_UP_SQL } from '../../src/db/migrations/zzzz20261103130000_add_integration_yida_multi_target_slots'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { YidaOwnerActor, YidaOwnerRuntimeBinding, YidaOwnerRuntimeDependencies } from '../../src/integration/yida-owner-runtime'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import type { createYidaSendApprovalService, YidaSendApprovalMetadata } from '../../src/integration/yida-send-approval-service'

const root = path.resolve(__dirname, '..', '..', '..', '..')
const requireCjs = createRequire(import.meta.url)
const importNative = requireCjs('../utils/yida-native-module-import.cjs')
const APPROVAL = 'integration_yida_send_approvals', REVOCATION = 'integration_yida_send_revocations'
const ADMISSION = 'integration_yida_send_admissions', AUDIT = 'integration_yida_send_approval_audit'
const RETRY_EVENTS = 'integration_yida_send_retry_events'
const LEDGER = 'integration_yida_delivery_ledger', LEDGER_AUDIT = 'integration_yida_delivery_audit'
const OP = 'integration_yida_draft_operations', TARGET = 'integration_yida_approved_target'
const PIN = 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED'
// D21: every operator check first ensures the actor's subject authorization version row (an idempotent upsert of
// a version row, never a grant, admission, audit or ledger row). "No INSERT" below means no business write: only this
// exact statement is exempt, every other INSERT still fails those assertions.
const SUBJECT_VERSION_ENSURE = /^INSERT INTO subject_authorization_versions \(subject_id\) VALUES \(\$1\) ON CONFLICT \(subject_id\) DO NOTHING$/
const businessInsert = (sql: string) => /^INSERT /i.test(sql.trim()) && !SUBJECT_VERSION_ENSURE.test(sql.trim())
const proofTables = [APPROVAL, REVOCATION, ADMISSION, AUDIT, LEDGER, LEDGER_AUDIT]
type Row = Record<string, unknown>
type Context = { tenantId: string; workspaceId: null; ownerId: string }
type HostSecurity = { encrypt(value: string): Promise<string>; decrypt(value: string): Promise<string> }
type Approvals = ReturnType<typeof createYidaSendApprovalService>
type Approval = YidaSendApprovalMetadata & { reused: boolean }
type Delivery = { id: string; status: string; durable: true }
type Observation = { approval: YidaSendApprovalMetadata; delivery: Delivery | null; retryAvailable?: true }
type Handle = { context: Row; operation: Row; credentialBinding: Row
  resolveExecutionSnapshot(identity: unknown, options: { signal: AbortSignal }): Promise<Row>
  loadCredential(binding: unknown, options: { signal: AbortSignal }): Promise<Row>; close(): void }
type Authority = { approvals: Approvals; admitForExecution(input: unknown): Promise<{ approval: Approval; permit: object | null }>
  takeExecution(permit: unknown): Handle; observe(input: unknown): Promise<Observation>
  prepareDraft(input: unknown): Promise<Draft & { reused: boolean }>; preview(input: unknown): Promise<{ payload: Row }> }
type Submit = Observation & { reused: boolean; status: string; externalWriteAttempted: boolean; businessVerified: false; durable: boolean }
type Port = { submit(input: unknown, options?: { signal?: AbortSignal }): Promise<Submit>; inspect(input: unknown): Promise<Observation> }
type Database = { query(sql: string, params?: unknown[]): Promise<Row[]>
  transaction<T>(callback: (trx: Pick<Database, 'query'>) => Promise<T>): Promise<T> }
type Draft = { operationId: string; targetRef: string; rows: Array<{ rowKey: string; index: number }> }
type DraftStore = { createDraft(input: unknown): Promise<Draft> }
type MaterialStore = { create(input: unknown): Promise<{ credentialRef: string; credentialGeneration: number }>
  rotate(input: unknown): Promise<unknown>; revoke(input: unknown): Promise<unknown> }
type TargetStore = { register(input: unknown): Promise<{ targetRef: string }> }
type LedgerStore = { prepare(input: unknown): Promise<{ record: Row; reused: boolean }> }
type Input = { config: Row; rowsText: string; allocation: Row }
type Compiled = { plan: { rows: Array<{ payload: Row }> } }
type Gate = { reached: Promise<void>; release(): void }
type Latch = Gate & { enter(): void; open: Promise<void> }
type FetchDouble = { fetch: (url: string, init: RequestInit) => Promise<Response>; token: number; form: number
  requestValid: boolean; formPayload: Row | null; tokenCommitted: boolean; gateToken(): Gate; gateForm(): Gate; release(): void }
type Stage = 'admission' | 'claim' | 'other' | 'retry'
type Session = { client: PoolClient; pid: number; db: unknown; authority: Authority; draft: DraftStore
  database: YidaOwnerRuntimeDependencies['database']
  target: TargetStore; material: MaterialStore; ledger: LedgerStore; statements: string[]
  port(http: FetchDouble, enablement?: (() => unknown) | null, timeoutMs?: number): Port
  gateCommit(stage: Stage): Gate; gateRead(table: string, occurrence?: number): Gate; release(): void; loseCommit(stage: Stage): void }
type Fixture = { draft: Draft; credentialRef: string; credentialGeneration: number; targetRef: string; input: Input
  grant: Approval; request: { grantId: string; submissionId: string } }

it('sentinel: owner send proof requires EXPECT_DB=1 and a dedicated DATABASE_URL', () => {
  expect(process.env.EXPECT_DB).toBe('1')
  expect(Boolean(process.env.DATABASE_URL)).toBe(true)
})
const databaseSuite = process.env.EXPECT_DB === '1' && process.env.DATABASE_URL ? describe : describe.skip

databaseSuite('SA05 internal owner send port — actual authority and synthetic-only fetch', () => {
  let pool: Pool, owner: PoolClient, first: Session, second: Session, security: HostSecurity
  let schema = '', ddl = ''
  let createDb: (options: { database: Database }) => unknown
  let createAuthority: (options: { database: { transaction<T>(callback: (trx: Queryable) => Promise<T>): Promise<T> }
    security: HostSecurity; context: { actorId: string; tenantId: string; workspaceId: null }; primitives: unknown; sheetSource?: true; multiTarget?: true
    reauthorizeSourceBinding?: (...args: never[]) => Promise<unknown> }) => Authority
  let createPrimitives: (options: { security: HostSecurity; context: Context }) => unknown
  let createPort: (options: { db: unknown; context: Row; authority: Authority; fetch: FetchDouble['fetch']
    readEnablement?: () => unknown; timeoutMs?: number }) => Port
  let createDraft: (options: { db: unknown; security: HostSecurity; context: Context }) => DraftStore
  let createTarget: (options: { db: unknown; security: HostSecurity; context: Context }) => TargetStore
  let createMaterial: (options: { db: unknown; security: HostSecurity; context: Context }) => MaterialStore
  let createLedger: (options: { db: unknown }) => LedgerStore
  let compile: (input: Input) => Compiled
  let canonical: (input: unknown) => string
  const sessions: Session[] = [], doubles: FetchDouble[] = []
  const runtimes: Array<{ stop(): Promise<void> }> = []
  const envKeys = ['NODE_ENV', 'ENCRYPTION_KEY', 'ENCRYPTION_SALT', 'INTEGRATION_YIDA_OWNER_ROLE_ENABLED'] as const
  let savedEnv: Array<[typeof envKeys[number], string | undefined]> = []
  const context = (patch: Partial<Context> = {}): Context => ({ tenantId: 'synthetic-tenant', workspaceId: null, ownerId: 'synthetic-owner', ...patch })
  const material = () => ({ appKey: ' synthetic-owner-port-app ', appSecret: ' synthetic-owner-port-secret ',
    systemToken: ' synthetic-owner-port-system ', userId: 'synthetic-executor' })
  function input(mode = 'original', quantity = 6): Input {
    return { config: { version: 2, kind: 'yida-form-protocol-static', intent: 'create',
      target: { appType: 'synthetic_owner_app', formUuid: 'synthetic_owner_form' },
      businessKey: ['projectNo', 'lineId', 'parentCode'], emptyKeyFields: ['parentCode'],
      fieldCatalog: [
        { id: 'project', control: 'text', required: true }, { id: 'line', control: 'text', required: true },
        { id: 'parent', control: 'text', required: false }, { id: 'qty', control: 'number', required: true },
        { id: 'description', control: 'text', required: false },
      ],
      fieldMap: [
        { source: 'projectNo', target: 'project', type: 'string', required: true },
        { source: 'lineId', target: 'line', type: 'string', required: true },
        { source: 'parentCode', target: 'parent', type: 'string', required: false },
        { source: 'quantity', target: 'qty', type: 'number', required: true },
        { source: 'description', target: 'description', type: 'string', required: false },
      ],
    }, rowsText: JSON.stringify([{ projectNo: 'DEMO-P1', lineId: 'LINE-1', parentCode: null,
      quantity, description: 'synthetic owner port part' }]),
    allocation: mode === 'original' ? { mode } : { mode, projects: ['DEMO-P1', 'DEMO-P2', 'DEMO-P3'],
      projectField: 'projectNo', quantityField: 'quantity' } }
  }
  const ident = (value: string) => {
    if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error('SYNTHETIC_IDENTIFIER_REQUIRED')
    return `"${value}"`
  }
  const codeOf = (error: unknown) => error && typeof error === 'object' && 'code' in error ? String(error.code) : 'NO_FIXED_CODE'
  const outcome = async (promise: Promise<unknown>) => {
    try { await promise; return { ok: true as const } }
    catch (error) { return { ok: false as const, code: codeOf(error) } }
  }
  function assertError(error: unknown, code: string) {
    expect(codeOf(error)).toBe(code)
    expect((error as Error)?.message).toBe(code)
    expect(Object.keys(error as object).sort()).toEqual(['code', 'name'])
    expect('cause' in (error as object)).toBe(false)
  }
  async function rejected(promise: Promise<unknown>, code = 'YIDA_OWNER_SEND_UNAVAILABLE') {
    let caught: unknown
    try { await promise } catch (error) { caught = error }
    assertError(caught, code)
  }
  function rejectedSync(callback: () => unknown, code = 'YIDA_SEND_APPROVAL_CONFLICT') {
    let caught: unknown
    try { callback() } catch (error) { caught = error }
    assertError(caught, code)
  }
  const tableRows = async (table: string) => (await owner.query(`SELECT * FROM ${ident(table)} ORDER BY 1`)).rows as Row[]
  async function evidence(tables = proofTables) {
    const rows = await Promise.all(tables.map(tableRows))
    return { counts: rows.map(value => value.length), digest: createHash('sha256').update(JSON.stringify(rows)).digest('hex') }
  }
  function latch(): Latch {
    let enter!: () => void, release!: () => void
    const reached = new Promise<void>(resolve => { enter = resolve }), open = new Promise<void>(resolve => { release = resolve })
    return { reached, open, enter, release }
  }
  async function reached(gate: Gate) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try { await Promise.race([gate.reached, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('SYNTHETIC_GATE_TIMEOUT')), 5000)
    })]) } finally { clearTimeout(timer) }
  }
  // A late send phase can take longer than the latch's five-second setup budget. Observe
  // the in-flight submit itself: a terminal result before the gate must fail immediately.
  // The port's own deadline and the suite's test timeout remain in force.
  async function reachedDuringSubmit(gate: Gate, pending: ReturnType<typeof outcome>) {
    await Promise.race([
      gate.reached,
      pending.then(() => { throw new Error('SUBMIT_FINISHED_BEFORE_SYNTHETIC_GATE') }),
    ])
  }
  async function blocked(waiter: Session, holder: Session) {
    expect(waiter.pid !== holder.pid).toBe(true)
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const result = await owner.query("SELECT wait_event_type='Lock' AND $2::int=ANY(pg_blocking_pids(pid)) AS blocked FROM pg_stat_activity WHERE pid=$1", [waiter.pid, holder.pid])
      if (result.rows[0]?.blocked === true) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error('SYNTHETIC_PG_LOCK_NOT_OBSERVED')
  }
  function http(rejectToken: boolean | 'first' = false): FetchDouble {
    let tokenGate: Latch | undefined, formGate: Latch | undefined
    const value: FetchDouble = { token: 0, form: 0, requestValid: true, formPayload: null, tokenCommitted: false,
      async fetch(url, init) {
        // Fixed synthetic implementation; never calls global fetch or opens a socket.
        value.requestValid &&= init.method === 'POST' && init.redirect === 'error'
        if (url.endsWith('/v1.0/oauth2/accessToken')) {
          value.token++
          const body = JSON.parse(String(init.body)) as Row
          value.requestValid &&= body.appKey === material().appKey && body.appSecret === material().appSecret
          const rows = await tableRows(ADMISSION), ledger = await tableRows(LEDGER)
          value.tokenCommitted = rows.length === 1 && ledger.length === 1 && ledger[0].status === 'prepared'
          if (tokenGate) { tokenGate.enter(); await tokenGate.open }
          if (rejectToken === true || (rejectToken === 'first' && value.token === 1)) {
            return new Response('{"code":"synthetic-invalid-client"}', { status: 401 })
          }
          return new Response(JSON.stringify({ accessToken: 'synthetic-token', expireIn: 3600 }), { status: 200 })
        }
        if (url.endsWith('/v1.0/yida/forms/instances')) {
          value.form++
          const body = JSON.parse(String(init.body)) as Row
          value.formPayload = JSON.parse(String(body.formDataJson)) as Row
          value.requestValid &&= body.systemToken === material().systemToken && body.userId === material().userId
            && (init.headers as Record<string, string>)['x-acs-dingtalk-access-token'] === 'synthetic-token'
          if (formGate) { formGate.enter(); await formGate.open }
          return new Response(JSON.stringify({ result: 'synthetic-instance' }), { status: 201 })
        }
        throw new Error('SYNTHETIC_UNEXPECTED_FETCH')
      },
      gateToken() { tokenGate = latch(); return tokenGate }, gateForm() { formGate = latch(); return formGate },
      release() { tokenGate?.release(); formGate?.release() },
    }
    doubles.push(value); return value
  }
  // Gate 4: `budget` overrides only the send-budget verdict (null = the real primitive verdict).
  // `overrides` (slice YE): replaces named primitives of the real set (only the verdict seams the test names).
  // `switches` (D17 b): the authority's own construction bits (sheetSource), as the owner runtime hands them over, plus
  // (YD × YE stack merge) a synthetic D21 re-authorizer so a bound slot-1 row can be approved and seal the layout.
  async function session(scope = context(), budget?: { within: boolean | null; calls: number }, overrides: Row = {},
    switches: { sheetSource?: true; multiTarget?: true; reauthorizeSourceBinding?: (...args: never[]) => Promise<unknown> } = {}): Promise<Session> {
    const client = await pool.connect()
    await client.query(`SET search_path TO ${ident(schema)}`)
    await client.query("SET statement_timeout='10s'")
    await client.query("SET default_transaction_isolation='repeatable read'")
    const pid = Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
    const statements: string[] = []
    let stage: Stage = 'other', lostStage: Stage | undefined
    let commitGate: (Latch & { stage: Stage }) | undefined, readGate: (Latch & { table: string; remaining: number }) | undefined
    const query: Queryable['query'] = async (sql, params) => {
      statements.push(sql) // Shapes only. No values or driver errors retained.
      if (sql === 'BEGIN') stage = 'other'
      if (/^INSERT INTO/i.test(sql.trim()) && sql.includes(ADMISSION)) stage = 'admission'
      if (/^INSERT INTO/i.test(sql.trim()) && sql.includes(RETRY_EVENTS) && params?.includes('retry_authorized')) stage = 'retry'
      if (/^UPDATE/i.test(sql.trim()) && sql.includes(LEDGER) && params?.includes('dispatching')) stage = 'claim'
      if (readGate && /^SELECT/i.test(sql.trim()) && sql.includes(readGate.table) && --readGate.remaining === 0) {
        const held = readGate; held.enter(); await held.open
        if (readGate === held) readGate = undefined
      }
      const result = await client.query(sql, params)
      if (sql === 'COMMIT' && commitGate?.stage === stage) {
        const held = commitGate; held.enter(); await held.open
        if (commitGate === held) commitGate = undefined
      }
      return { rows: result.rows as Row[], rowCount: result.rowCount }
    }
    const database = { async transaction<T>(callback: (trx: Queryable) => Promise<T>): Promise<T> {
      await query('BEGIN')
      try {
        const result = await callback({ query }); await query('COMMIT')
        if (lostStage === stage) { lostStage = undefined; throw new Error('SYNTHETIC_COMMIT_RESPONSE_LOST') }
        return result
      } catch (error) { await query('ROLLBACK'); throw error }
    } }
    const pluginDatabase: Database = { query: async (sql, params) => (await query(sql, params)).rows,
      transaction: callback => database.transaction(trx => callback({ query: async (sql, params) => (await trx.query(sql, params)).rows })) }
    const db = createDb({ database: pluginDatabase }), config = { db, security, context: scope }
    const real = createPrimitives({ security, context: scope }) as Record<string, unknown> & { sendBudget(selection: unknown, grant: unknown): unknown }
    const primitives = { ...(budget ? { ...real, sendBudget(selection: unknown, grant: unknown) {
      budget.calls++
      const verdict = real.sendBudget(selection, grant)
      return budget.within === null ? verdict : Object.freeze({ withinBudget: budget.within })
    } } : real), ...overrides }
    const authority = createAuthority({ database, security, context: { actorId: scope.ownerId, tenantId: scope.tenantId, workspaceId: null },
      primitives, ...switches })
    const value: Session = { client, pid, db, database, authority, statements, draft: createDraft(config), target: createTarget(config),
      material: createMaterial(config), ledger: createLedger({ db }),
      port(fake, enablement = () => 'true', timeoutMs = 10000) {
        return createPort({ db, context: { ...scope, actorId: scope.ownerId }, authority, fetch: fake.fetch,
          ...(enablement === null ? {} : { readEnablement: enablement }), timeoutMs })
      }, gateCommit(heldStage) { commitGate = { ...latch(), stage: heldStage }; return commitGate },
      gateRead(table, occurrence = 1) {
        ident(table)
        if (!Number.isInteger(occurrence) || occurrence < 1) throw new Error('SYNTHETIC_GATE_OCCURRENCE_REQUIRED')
        readGate = { ...latch(), table, remaining: occurrence }; return readGate
      },
      release() { commitGate?.release(); readGate?.release() }, loseCommit(heldStage) { lostStage = heldStage },
    }
    sessions.push(value); return value
  }
  async function fixture(value = input(), ordinal = 0, ttlMs = 900000): Promise<Fixture> {
    const draft = await first.draft.createDraft(value), secret = await first.material.create({ material: material() })
    const target = await first.target.register({ operationId: draft.operationId, credentialRef: secret.credentialRef,
      credentialGeneration: secret.credentialGeneration, attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-review',
        organizationId: 'synthetic-organization', executionIdentity: 'synthetic-executor' } })
    const grant = await first.authority.approvals.approve({ operationId: draft.operationId, rowKey: draft.rows[ordinal].rowKey,
      confirmationId: 'synthetic-confirmation', ttlMs })
    return { draft, ...secret, targetRef: target.targetRef, input: value, grant,
      request: { grantId: grant.grantId, submissionId: 'synthetic-submission' } }
  }
  async function corrupt(table: string, trigger: string, column: string, value: unknown) {
    await owner.query('BEGIN')
    try {
      await owner.query(`ALTER TABLE ${ident(table)} DISABLE TRIGGER ${ident(trigger)}`)
      await owner.query(`UPDATE ${ident(table)} SET ${ident(column)}=$1`, [value])
      await owner.query(`ALTER TABLE ${ident(table)} ENABLE TRIGGER ${ident(trigger)}`)
      await owner.query('COMMIT')
    } catch (error) { await owner.query('ROLLBACK'); throw error }
  }
  async function privateHandle(f: Fixture) {
    const result = await first.authority.admitForExecution(f.request)
    expect(result.approval.reused === false && result.permit !== null).toBe(true)
    const handle = first.authority.takeExecution(result.permit)
    return { result, handle, identity: { ...handle.context, ...handle.operation }, options: { signal: new AbortController().signal } }
  }

  beforeAll(async () => {
    const lib = path.join(root, 'plugins/plugin-integration-core/lib')
    createDb = requireCjs(path.join(lib, 'db.cjs')).createDb
    createMaterial = requireCjs(path.join(lib, 'yida-credential-material-store.cjs')).createYidaCredentialMaterialStore
    createLedger = requireCjs(path.join(lib, 'yida-delivery-store.cjs')).createYidaDeliveryStore
    canonical = requireCjs(path.join(lib, 'gip-canonical-json.cjs')).stableCanonicalStringify
    createDraft = (await importNative(pathToFileURL(path.join(lib, 'yida-draft-plan-store.mjs')).href)).createYidaDraftPlanStore
    createTarget = (await importNative(pathToFileURL(path.join(lib, 'yida-approved-target-store.mjs')).href)).createYidaApprovedTargetStore
    createPrimitives = (await importNative(pathToFileURL(path.join(lib, 'yida-send-authority-primitives.mjs')).href)).createYidaSendAuthorityPrimitives
    createPort = (await importNative(pathToFileURL(path.join(lib, 'yida-owner-send-port.mjs')).href)).createYidaOwnerSendPort
    compile = (await importNative(pathToFileURL(path.join(lib, 'yida-draft-plan.mjs')).href)).compileYidaDraft
    createAuthority = (await import(pathToFileURL(path.join(root,
      'packages/core-backend/src/integration/yida-send-approval-service.ts')).href)).createInternalYidaSendExecutionAuthority
    ddl = ['090_create_integration_yida_delivery_ledger.sql', '091_create_integration_yida_create_fence.sql',
      '092_create_integration_yida_credential_materials.sql', '093_create_integration_yida_draft_plans.sql',
      '094_create_integration_yida_approved_target.sql', '095_create_integration_yida_send_approvals.sql']
      .map(name => readFileSync(path.join(root, 'packages/core-backend/migrations', name), 'utf8')).join('\n')
    // Source binding (design baseline v2.3 §7.2): migration zzzz20261106110300 exactly as its up() executes.
    ddl += '\n' + ((await import(pathToFileURL(path.join(root,
      'packages/core-backend/src/db/migrations/zzzz20261106110300_add_integration_yida_source_binding.ts')).href)) as
      { YIDA_SOURCE_BINDING_UP_SQL: string }).YIDA_SOURCE_BINDING_UP_SQL
    // P1 fix r1 (2026-11-08): the generated-layout seal table, exactly what zzzz20261108120000 up() executes (it references
    // 093 / 094). Since fix r1 the send authority reads the target's seal row for EVERY selection — v2 included — so an
    // approval in a schema without it fails closed (UNAVAILABLE); this file sends v2 drafts only and never seals.
    ddl += '\n' + ((await import(pathToFileURL(path.join(root,
      'packages/core-backend/src/db/migrations/zzzz20261108120000_create_integration_yida_generated_layout.ts')).href)) as
      { YIDA_GENERATED_LAYOUT_UP_SQL: string }).YIDA_GENERATED_LAYOUT_UP_SQL
    savedEnv = envKeys.map(key => [key, process.env[key]])
    process.env.NODE_ENV = 'production'; process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex'); process.env.ENCRYPTION_SALT = randomBytes(32).toString('hex')
    const { PluginRuntimeSecurityService } = await import(pathToFileURL(path.join(root,
      'packages/core-backend/src/security/plugin-runtime-security-service.ts')).href) as { PluginRuntimeSecurityService: new () => HostSecurity }
    security = new PluginRuntimeSecurityService()
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 9, connectionTimeoutMillis: 5000 })
    owner = await pool.connect(); await owner.query("SET statement_timeout='10s'")
  }, 30000)
  beforeEach(async () => {
    delete process.env.INTEGRATION_YIDA_OWNER_ROLE_ENABLED
    schema = 'yida_owner_port_' + randomUUID().replaceAll('-', '')
    await owner.query(`CREATE SCHEMA ${ident(schema)}`); await owner.query(`SET search_path TO ${ident(schema)}`)
    await owner.query(ddl + '\n' + YIDA_ACK_BUSINESS_TIMEZONE_UP_SQL + '\n' + YIDA_SEND_RETRY_EVENTS_UP_SQL)
    await owner.query(YIDA_TARGET_REANCHORS_UP_SQL)
    // Only the six consumed ACL table shapes, not all user/auth migrations.
    await owner.query(`
      CREATE TABLE users (id text PRIMARY KEY, role text, permissions jsonb, is_active boolean,
        activation_status text, local_password_set boolean, is_admin boolean);
      CREATE TABLE user_roles (user_id varchar(255),role_id varchar(255),PRIMARY KEY(user_id,role_id));
      CREATE TABLE role_permissions (role_id varchar(255),permission_code varchar(255),PRIMARY KEY(role_id,permission_code));
      CREATE TABLE user_permissions (user_id varchar(255),permission_code varchar(255),PRIMARY KEY(user_id,permission_code));
      CREATE TABLE user_orgs (user_id text,org_id text,is_active boolean NOT NULL,PRIMARY KEY(user_id,org_id));
      CREATE TABLE org_isolation_rules (rule text PRIMARY KEY, mode text);
      CREATE TABLE user_home_org (user_id text PRIMARY KEY, org_id text);
      CREATE TABLE user_namespace_admissions (user_id text,namespace text,enabled boolean NOT NULL DEFAULT false,UNIQUE(user_id,namespace));
      -- D21: the subject authorization version row all operator checks hold first (zzzz20261106110500 shape; this
      -- file sends pasted, unbound rows only, so no trigger, sheet row or record lock is consulted here).
      CREATE TABLE subject_authorization_versions (subject_id text PRIMARY KEY, version bigint NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO users VALUES ('synthetic-owner','user','[]',true,'activated',false,false),
        ('synthetic-other-actor','admin','["role:admin"]',true,'activated',false,true);
      INSERT INTO user_roles VALUES ('synthetic-owner','integration_admin'),('synthetic-other-actor','admin'),('synthetic-other-actor','foreign_admin');
      INSERT INTO role_permissions VALUES ('foreign_admin','integration:admin'),('foreign_admin','role:admin');
      INSERT INTO user_permissions VALUES ('synthetic-owner','integration:admin'),('synthetic-other-actor','role:admin');
      INSERT INTO user_orgs VALUES ('synthetic-owner','synthetic-tenant',true),('synthetic-owner','synthetic-other-tenant',true),
        ('synthetic-other-actor','synthetic-tenant',true);
      INSERT INTO user_namespace_admissions VALUES ('synthetic-owner','integration',true),('synthetic-other-actor','integration',true);
    `)
    first = await session(); second = await session()
  }, 30000)
  afterEach(async () => {
    for (const value of doubles) value.release()
    for (const active of sessions) active.release()
    for (const runtime of runtimes) await runtime.stop()
    runtimes.length = 0
    for (const active of sessions) { await active.client.query('ROLLBACK').catch(() => {}); active.client.release() }
    sessions.length = 0; doubles.length = 0
    if (schema) { await owner.query(`DROP SCHEMA ${ident(schema)} CASCADE`); schema = '' }
  })
  afterAll(async () => {
    try {
      if (owner) { if (schema) await owner.query(`DROP SCHEMA ${ident(schema)} CASCADE`); owner.release() }
      await pool?.end()
    } finally { for (const [key, value] of savedEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
  })

  const actor = (actorId: string): YidaOwnerActor => ({ actorId, tenantId: context().tenantId, workspaceId: null })
  const fixed = actor(context().ownerId), memberA = actor('synthetic-member'), memberB = actor('synthetic-other-actor')
  const mismatch = 'YIDA_SEND_APPROVAL_APPROVER_MISMATCH'
  const nonMember = 'YIDA_SEND_APPROVAL_NOT_FOUND'
  const sendDenied = 'YIDA_OWNER_RUNTIME_UNAVAILABLE'
  const removeMember = "DELETE FROM user_roles WHERE role_id='yida_members' AND user_id=$1"
  const approvalFor = (draft: Draft) => ({ operationId: draft.operationId, rowKey: draft.rows[0].rowKey, confirmationId: randomUUID() })
  type MemberRuntime = Awaited<ReturnType<typeof memberRuntime>>['runtime']
  async function previewFor(runtime: MemberRuntime, operator: YidaOwnerActor, draft: Draft) {
    const command = approvalFor(draft)
    const view = await runtime.preview(operator, { operationId: command.operationId, rowKey: command.rowKey }) as { planDigest: string }
    return { ...command, previewDigest: view.planDigest }
  }

  async function enableMembers() {
    process.env.INTEGRATION_YIDA_OWNER_ROLE_ENABLED = 'true'
    // A has ordinary integration administration. B has platform administration.
    // The registered account already has integration administration but is not appointed.
    await owner.query(`
      INSERT INTO users VALUES ('synthetic-member','user','[]',true,'activated',false,false);
      INSERT INTO user_roles VALUES ('synthetic-member','integration_admin'),
        ('synthetic-member','yida_members'),('synthetic-other-actor','yida_members');
      INSERT INTO role_permissions VALUES ('yida_members','admin:yida-operate');
      INSERT INTO user_permissions VALUES ('synthetic-member','integration:admin');
      INSERT INTO user_orgs VALUES ('synthetic-member','synthetic-tenant',true);
      INSERT INTO user_namespace_admissions VALUES ('synthetic-member','integration',true);
    `)
  }

  async function memberRuntime(active: Session, fake = http(), source: Pick<YidaOwnerRuntimeDependencies,
    'checkSetting' | 'reauthorizeSourceBinding'> = {}) {
    const { createYidaOwnerRuntime } = await import('../../src/integration/yida-owner-runtime')
    const runtime = createYidaOwnerRuntime({ database: active.database, security, ...source, readEnablement: () => 'true',
      readMultiTargetEnablement: () => 'true', fetch: (url, init) => fake.fetch(String(url), init ?? {}) })
    const factory = await importNative(pathToFileURL(path.join(root, 'plugins/plugin-integration-core/lib/yida-owner-runtime-factory.mjs')).href)
    const native: YidaOwnerRuntimeBinding = factory.createYidaOwnerRuntimeBinding({ db: active.db,
      security: { encrypt: security.encrypt.bind(security), decrypt: security.decrypt.bind(security) } })
    const primitives: YidaOwnerActor[] = [], ports: YidaOwnerActor[] = []
    await runtime.createPluginCapability().activate({
      createPrimitives(actor) { primitives.push(actor); return native.createPrimitives(actor) },
      createSendPort(options) { ports.push(options.context); return native.createSendPort(options) },
    })
    runtimes.push(runtime)
    return { runtime, fake, primitives, ports }
  }

  it('locks and audits the live member while the plugin, admissions and both retry events retain the inactive registered owner', async () => {
    const draft = await slot()
    await enableMembers()
    const { runtime, fake, primitives, ports } = await memberRuntime(first, http('first'))
    const { runtime: other, fake: otherHttp } = await memberRuntime(second)
    const revoked = await runtime.approve(memberA, await previewFor(runtime, memberA, draft)) as Approval
    await runtime.revoke(memberA, { grantId: revoked.grantId })
    const { grantId } = await runtime.approve(memberA, await previewFor(runtime, memberA, draft)) as Approval
    const fixedOwnerId = fixed.actorId
    await owner.query('UPDATE users SET is_active=false WHERE id=$1', [fixedOwnerId])
    const submissionId = randomUUID(), retry = { grantId, submissionId: randomUUID(), retryConfirmed: true as const }
    await expect(runtime.submit(memberA, { grantId, submissionId })).resolves.toMatchObject({ status: 'prepared', retryAvailable: true })
    const [admission] = await tableRows(ADMISSION)
    const failed = { admission_id: admission.id, event: 'token_failed', submission_id: submissionId, actor_id: fixedOwnerId }
    expect(await tableRows(RETRY_EVENTS)).toMatchObject([failed])
    const before = await evidence()
    await expect(runtime.observe(memberA, { grantId })).resolves.toMatchObject({ retryAvailable: true })
    const observed = await other.observe(memberB, { grantId })
    expect(observed).toMatchObject({ delivery: { id: admission.ledger_id, status: 'prepared' } })
    expect(observed).not.toHaveProperty('retryAvailable')
    await rejected(other.submit(memberB, retry), mismatch)
    expect(await evidence()).toEqual(before)
    expect(await tableRows(RETRY_EVENTS)).toMatchObject([failed])
    expect([otherHttp.token, otherHttp.form]).toEqual([0, 0])
    await expect(runtime.submit(memberA, retry)).resolves.toMatchObject({ status: 'acknowledged', reused: false })
    const retries = await tableRows(RETRY_EVENTS)
    expect(retries).toHaveLength(2)
    expect(retries).toEqual(expect.arrayContaining([expect.objectContaining(failed), expect.objectContaining({
      admission_id: admission.id, event: 'retry_authorized', submission_id: retry.submissionId, actor_id: fixedOwnerId,
    })]))
    expect([fake.token, fake.form, fake.requestValid]).toEqual([2, 1, true])
    expect(primitives.length).toBeGreaterThan(0)
    for (const pluginActor of primitives) expect(pluginActor).toEqual(fixed)
    expect(ports).toEqual([fixed, fixed])
    const liveChecks = first.statements.filter(sql => sql.includes('FROM users') && sql.includes('FOR SHARE'))
    expect(liveChecks.length).toBeGreaterThan(4)
    // One subject lock per transaction, including approval, revoke, admission,
    // all send rechecks (without reviewSource), token failure and observation.
    expect(first.statements.filter(sql => /FROM (subject_authorization_versions|user_roles)\b/u.test(sql)))
      .toEqual(liveChecks.flatMap(() => [expect.stringContaining('FROM subject_authorization_versions'), expect.stringContaining('FROM user_roles')]))
    expect((await tableRows('subject_authorization_versions')).map(row => row.subject_id).sort()).toEqual([memberA.actorId, memberB.actorId])
    expect((await tableRows(APPROVAL)).map(row => row.owner_id)).toEqual([fixedOwnerId, fixedOwnerId])
    expect(await tableRows(REVOCATION)).toMatchObject([{ grant_id: revoked.grantId, actor_id: fixedOwnerId }])
    expect(await tableRows(ADMISSION)).toMatchObject([{ grant_id: grantId, actor_id: fixedOwnerId }])
    expect(await tableRows(LEDGER)).toMatchObject([{ owner_id: fixedOwnerId, claim_actor_id: fixedOwnerId }])
    const events = await tableRows(AUDIT)
    expect(events.map(row => row.event).sort()).toEqual(['admit', 'approve', 'approve', 'revoke'])
    for (const row of events) expect(row.actor_id).toBe(memberA.actorId)
  })

  it('serializes two members approving one bound row, keeps submission personal and allows revocation and handoff', async () => {
    await slot()
    await enableMembers()
    // Only the source sheet verdicts are synthetic. The target lock, reservation,
    // grant, audit events and both actors' authority checks use PostgreSQL.
    const source = {
      checkSetting: async (_trx: Queryable, scope: { fixedOwnerId: string }) => scope.fixedOwnerId === fixed.actorId,
      reauthorizeSourceBinding: async () => Object.freeze({ authorized: true }),
    }
    const a = await memberRuntime(first, http(), source), b = await memberRuntime(second, http(), source)
    const draft = await a.runtime.prepareDraft(memberA, { ...input(), sourceBinding: {
      sheetId: 'synthetic-sheet', keyFieldId: 'fld_line',
      fieldBindings: { projectNo: 'fld_project', lineId: 'fld_line', parentCode: 'fld_parent', quantity: 'fld_qty', description: 'fld_description' },
      records: [{ recordId: 'synthetic-record-1', keyValue: 'LINE-1', projectNo: 'DEMO-P1' }],
    } }) as Draft
    const targetRef = String((await tableRows(TARGET))[0].target_ref)
    const selection = { operationId: draft.operationId, rowKey: draft.rows[0].rowKey, targetRef }
    const review = async (runtime: MemberRuntime, operator: YidaOwnerActor) => {
      const view = await runtime.preview(operator, selection) as { planDigest: string; rowPayloadDigest: string }
      return { ...selection, confirmationId: randomUUID(), planDigest: view.planDigest, rowPayloadDigest: view.rowPayloadDigest }
    }
    const left = await review(a.runtime, memberA), right = await review(b.runtime, memberB)
    expect(left.rowPayloadDigest).toBe(right.rowPayloadDigest)
    expect(left.planDigest).not.toBe(right.planDigest)
    const stale = 'YIDA_SEND_APPROVAL_PREVIEW_STALE'
    await rejected(b.runtime.approve(memberB, left), stale)
    await rejected(a.runtime.approve(memberA, { ...left, rowPayloadDigest: '0'.repeat(64) }), stale)
    expect(await tableRows(APPROVAL)).toEqual([])
    const gate = first.gateRead('integration_yida_credential_materials')
    const approving = a.runtime.approve(memberA, left) as Promise<Approval>
    let competing: ReturnType<typeof outcome> | undefined
    try {
      await reached(gate)
      competing = outcome(b.runtime.approve(memberB, right))
      await blocked(second, first)
    } finally { gate.release() }
    const { grantId } = await approving
    expect(await competing).toEqual({ ok: false, code: 'YIDA_SEND_APPROVAL_IDENTITY_RESERVED' })
    await expect(a.runtime.approve(memberA, left)).resolves.toMatchObject({ grantId, reused: true })
    await rejected(b.runtime.approve(memberB, { ...right, confirmationId: left.confirmationId }), mismatch)
    const before = await evidence(), request = { grantId, submissionId: randomUUID() }
    await rejected(b.runtime.submit(memberB, request), mismatch)
    // A rollback to equality must not let the registered account take over a member's approval.
    delete process.env.INTEGRATION_YIDA_OWNER_ROLE_ENABLED
    await rejected(b.runtime.submit(fixed, request), mismatch)
    process.env.INTEGRATION_YIDA_OWNER_ROLE_ENABLED = 'true'
    expect(await evidence()).toEqual(before)
    expect([b.fake.token, b.fake.form]).toEqual([0, 0])
    await expect(b.runtime.revoke(memberB, { grantId })).resolves.toMatchObject({ revoked: true, reused: false })
    const next = await b.runtime.approve(memberB, await review(b.runtime, memberB)) as Approval
    expect(next.grantId).not.toBe(grantId)
    expect(await tableRows(AUDIT)).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'approve', grant_id: grantId, actor_id: memberA.actorId }),
      expect.objectContaining({ event: 'revoke', grant_id: grantId, actor_id: memberB.actorId }),
      expect.objectContaining({ event: 'approve', grant_id: next.grantId, actor_id: memberB.actorId }),
    ]))
  })

  it('refuses a changed draft, a missing digest or a credential rotation after preview and accepts the fresh preview exactly once', async () => {
    const draft = await slot()
    await enableMembers()
    const { runtime, fake } = await memberRuntime(first)
    const original = await previewFor(runtime, memberA, draft)
    const other = await second.draft.createDraft(input('original', 7))
    const stale = 'YIDA_SEND_APPROVAL_PREVIEW_STALE'
    await rejected(runtime.approve(memberA, { ...approvalFor(other), previewDigest: original.previewDigest }), stale)
    await rejected(runtime.approve(memberA, approvalFor(draft)), stale)

    // Rotate the authenticated target on the second connection without
    // changing the immutable operation, row, plan or payload.
    const { createInternalYidaTargetReanchorWriter } = await importNative(
      pathToFileURL(path.join(root, 'plugins/plugin-integration-core/lib/yida-approved-target-store.mjs')).href)
    const write = createInternalYidaTargetReanchorWriter({ security })
    const [target] = await tableRows(TARGET)
    const next = { ...material(), userId: 'synthetic-next-executor' }
    await second.database.transaction(trx => write(trx,
      { tenantId: fixed.tenantId, workspaceId: null, fixedOwnerId: fixed.actorId, actingUserId: fixed.actorId },
      { commandId: randomUUID(), targetRef: target.target_ref, credentialRef: target.credential_ref, expectedGeneration: 1,
        material: next, executionIdentity: next.userId, organizationId: 'synthetic-organization' }))
    await rejected(runtime.approve(memberA, original), stale)
    expect(await tableRows(APPROVAL)).toEqual([])
    expect(await tableRows(AUDIT)).toEqual([])
    const fresh = await previewFor(runtime, memberA, draft)
    expect(fresh.previewDigest).not.toBe(original.previewDigest)
    const grant = await runtime.approve(memberA, fresh) as Approval
    await expect(runtime.approve(memberA, fresh)).resolves.toMatchObject({ grantId: grant.grantId, reused: true })
    await rejected(runtime.approve(memberA, { ...fresh, previewDigest: original.previewDigest }), stale)
    expect(await tableRows(APPROVAL)).toMatchObject([{ credential_generation: 2, owner_id: fixed.actorId }])
    expect(await tableRows(AUDIT)).toMatchObject([{ event: 'approve', actor_id: memberA.actorId }])
    expect([fake.token, fake.form]).toEqual([0, 0])
  })

  it('allows a legacy grant without an approval event only for the registered account, itself a member', async () => {
    const { request } = await fixture()
    // Model a grant from before approval audit rows in this isolated schema.
    await owner.query(`
      ALTER TABLE ${AUDIT} DISABLE TRIGGER trg_yida_send_approval_audit_immutable;
      DELETE FROM ${AUDIT};
      ALTER TABLE ${AUDIT} ENABLE TRIGGER trg_yida_send_approval_audit_immutable;
    `)
    await enableMembers()
    const { runtime, fake } = await memberRuntime(first)
    const before = await evidence()
    await rejected(runtime.submit(memberA, request), mismatch)
    await rejected(runtime.submit(fixed, request), sendDenied)
    expect(await evidence()).toEqual(before)
    expect([fake.token, fake.form]).toEqual([0, 0])
    await owner.query("INSERT INTO user_roles VALUES ($1, 'yida_members')", [fixed.actorId])
    await expect(runtime.submit(fixed, request)).resolves.toMatchObject({ status: 'acknowledged' })
    expect([fake.token, fake.form]).toEqual([1, 1])
  })

  it('with no members refuses the registered account, direct grantee and platform administrator without changing any data', async () => {
    const { draft, request } = await fixture()
    await enableMembers()
    await owner.query(`
      DELETE FROM user_roles WHERE role_id='yida_members';
      INSERT INTO user_permissions VALUES ('synthetic-member','admin:yida-operate');
    `)
    const { runtime, fake } = await memberRuntime(first)
    const snapshot = () => evidence([...proofTables, RETRY_EVENTS, OP, TARGET, 'integration_yida_credential_materials',
      'integration_yida_draft_targets', 'integration_yida_draft_rows', 'integration_yida_draft_audit', 'subject_authorization_versions'])
    const before = await snapshot()
    for (const caller of [fixed, memberA, memberB]) {
      await rejected(runtime.prepareDraft(caller, input('original', 7)), nonMember)
      await rejected(runtime.approve(caller, approvalFor(draft)), nonMember)
      await rejected(runtime.observe(caller, { grantId: request.grantId }), nonMember)
      await rejected(runtime.revoke(caller, { grantId: request.grantId }), nonMember)
      await rejected(runtime.submit(caller, request), sendDenied)
    }
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await snapshot()).toEqual(before)
  })

  it.each(['deactivated', 'other organization', 'no integration administration'])('membership alone cannot approve when %s', async kind => {
    const draft = await slot()
    await enableMembers()
    const { runtime } = await memberRuntime(first)
    if (kind === 'deactivated') await owner.query('UPDATE users SET is_active=false WHERE id=$1', [memberA.actorId])
    if (kind === 'other organization') await owner.query("UPDATE user_orgs SET org_id='synthetic-other-tenant' WHERE user_id=$1", [memberA.actorId])
    if (kind === 'no integration administration') await owner.query('DELETE FROM user_permissions WHERE user_id=$1', [memberA.actorId])
    const before = await evidence()
    await rejected(runtime.approve(memberA, approvalFor(draft)), 'YIDA_SEND_APPROVAL_UNAVAILABLE')
    if (kind === 'other organization') {
      await rejected(runtime.approve({ ...memberA, tenantId: 'synthetic-other-tenant' }, approvalFor(draft)), nonMember)
    }
    expect(await evidence()).toEqual(before)
  })

  it.each(['user_roles', 'role_permissions'])('an approval holds %s until commit, then the removed operator loses the open grant', async table => {
    const draft = await slot()
    await enableMembers()
    const { runtime, fake } = await memberRuntime(first)
    const command = await previewFor(runtime, memberA, draft)
    const gate = first.gateRead('integration_yida_credential_materials')
    const approving = runtime.approve(memberA, command) as Promise<Approval>
    let removing: ReturnType<typeof outcome> | undefined
    try {
      await reached(gate)
      removing = outcome(table === 'user_roles' ? second.client.query(removeMember, [memberA.actorId])
        : second.client.query("DELETE FROM role_permissions WHERE role_id='yida_members'"))
      await blocked(second, first)
    } finally { gate.release() }
    const { grantId } = await approving
    expect(await removing).toEqual({ ok: true })
    const before = await evidence()
    await rejected(runtime.submit(memberA, { grantId, submissionId: randomUUID() }), sendDenied)
    await rejected(runtime.revoke(memberA, { grantId }), nonMember)
    expect(await evidence()).toEqual(before)
    expect([fake.token, fake.form]).toEqual([0, 0])
    if (table === 'user_roles') await expect(runtime.revoke(memberB, { grantId })).resolves.toMatchObject({ revoked: true })
  })

  it('when removal locks first, submission waits and reads the committed removal before preparing anything', async () => {
    const draft = await slot()
    await enableMembers()
    const { runtime, fake } = await memberRuntime(first)
    const { grantId } = await runtime.approve(memberA, await previewFor(runtime, memberA, draft)) as Approval
    const before = await evidence()
    await second.client.query('BEGIN')
    let pending: ReturnType<typeof outcome> | undefined
    try {
      await second.client.query(removeMember, [memberA.actorId])
      pending = outcome(runtime.submit(memberA, { grantId, submissionId: randomUUID() }))
      await blocked(first, second)
    } finally { await second.client.query('COMMIT') }
    expect(await pending).toEqual({ ok: false, code: sendDenied })
    expect(await evidence()).toEqual(before)
    expect([fake.token, fake.form]).toEqual([0, 0])
  })

  it('removal waits for the first execution snapshot, then the token loader waits for removal and refuses the exchange', async () => {
    const draft = await slot()
    await enableMembers()
    const { runtime, fake } = await memberRuntime(first)
    const { grantId } = await runtime.approve(memberA, await previewFor(runtime, memberA, draft)) as Approval
    // After admission, stop the runner's first recheck between its user_roles
    // and role_permissions reads, while the assignment lock is already held.
    const gate = first.gateRead('role_permissions', 2)
    await second.client.query('BEGIN')
    const pending = outcome(runtime.submit(memberA, { grantId, submissionId: randomUUID() }))
    try {
      await reachedDuringSubmit(gate, pending)
      expect(await tableRows(LEDGER)).toMatchObject([{ status: 'prepared' }])
      // At the first send recheck, user_roles is held and users is still free.
      // A version-first administrator cannot enter that gap.
      await expect(owner.query('SELECT 1 FROM subject_authorization_versions WHERE subject_id=$1 FOR UPDATE NOWAIT', [memberA.actorId]))
        .rejects.toMatchObject({ code: '55P03' })
      const removing = outcome(second.client.query(removeMember, [memberA.actorId]))
      await blocked(second, first)
      gate.release()
      expect(await removing).toEqual({ ok: true })
      await blocked(first, second)
      expect(first.statements.at(-1)).toContain('FROM user_roles')
    } finally {
      gate.release()
      await second.client.query('COMMIT')
    }
    expect(await pending).toEqual({ ok: false, code: sendDenied })
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await tableRows(RETRY_EVENTS)).toEqual([])
  })

  it.each([
    ['admission', 'prepared', 0, 0],
    ['token', 'prepared', 1, 0],
    ['token failure', 'prepared', 1, 0],
    ['claim', 'outcome_unknown', 1, 0],
    ['form', 'acknowledged', 1, 1],
  ] as const)('removal during %s stops the next send step and preserves the durable result', async (stage, status, tokens, forms) => {
    const draft = await slot()
    await enableMembers()
    const { runtime, fake } = await memberRuntime(first, http(stage === 'token failure'))
    const { grantId } = await runtime.approve(memberA, await previewFor(runtime, memberA, draft)) as Approval
    const gate = stage === 'claim' || stage === 'admission' ? first.gateCommit(stage)
      : stage === 'form' ? fake.gateForm() : fake.gateToken()
    const pending = outcome(runtime.submit(memberA, { grantId, submissionId: randomUUID() }))
    try {
      await reachedDuringSubmit(gate, pending)
      expect((await second.client.query(removeMember, [memberA.actorId])).rowCount).toBe(1)
    } finally { gate.release() }
    // The final observation also rechecks membership. Only B can see the result.
    expect(await pending).toEqual({ ok: false, code: sendDenied })
    expect([fake.token, fake.form]).toEqual([tokens, forms])
    expect(await tableRows(LEDGER)).toMatchObject([{ status, owner_id: fixed.actorId }])
    expect(await tableRows(RETRY_EVENTS)).toEqual([])
    await expect(runtime.observe(memberB, { grantId })).resolves.toMatchObject({
      approval: { status: 'admitted', remainingAttempts: 0 }, delivery: { status },
    })
  })

  it.each(['original', 'equal_integer', 'equal_decimal_exact'])('confirmed admission drives one actual token/claim/form/ACK, then refresh only observes: %s', async mode => {
    const ordinal = mode === 'original' ? 0 : 2
    const f = await fixture(input(mode, mode === 'equal_decimal_exact' ? 0.3 : 6), ordinal)
    const fake = http(), port = first.port(fake)
    const initial = await port.inspect({ grantId: f.grant.grantId })
    expect(initial.delivery === null && initial.approval.remainingAttempts === 1 && initial.approval.canSend === false).toBe(true)
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect((await evidence()).counts).toEqual([1, 0, 0, 1, 0, 0])
    first.statements.length = 0
    const result = await port.submit(f.request)
    expect([result.status, result.reused, result.externalWriteAttempted, result.businessVerified, result.durable])
      .toEqual(['acknowledged', false, true, false, true])
    expect([fake.token, fake.form, fake.requestValid, fake.tokenCommitted]).toEqual([1, 1, true, true])
    expect(canonical(fake.formPayload) === canonical(compile(f.input).plan.rows[ordinal].payload)).toBe(true)
    expect(fake.formPayload?.qty === (mode === 'original' ? 6 : mode === 'equal_integer' ? 2 : 0.1)).toBe(true)
    if (mode !== 'original') expect((JSON.parse(f.input.rowsText) as Row[])[ordinal] === undefined).toBe(true)
    expect(result.approval.remainingAttempts === 0 && result.approval.ledgerId === result.delivery?.id).toBe(true)
    expect(Object.keys(result).sort()).toEqual(['approval', 'businessVerified', 'delivery', 'durable', 'externalWriteAttempted', 'reused', 'status'])
    expect(Object.keys(result.delivery!).sort()).toEqual(['durable', 'id', 'status'])
    expect(Object.keys(port).sort()).toEqual(['inspect', 'submit'])
    expect((await evidence()).counts).toEqual([1, 0, 1, 2, 1, 3])
    expect((await tableRows(LEDGER_AUDIT)).map(row => row.event).sort()).toEqual(['acknowledgement', 'claim', 'prepare'])
    const before = await evidence(), restarted = await session(), freshHttp = http(), refreshed = restarted.port(freshHttp)
    const observed = await refreshed.submit(f.request), inspected = await refreshed.inspect({ grantId: f.grant.grantId })
    expect([observed.status, observed.reused, observed.externalWriteAttempted, observed.approval.remainingAttempts])
      .toEqual(['acknowledged', true, false, 0])
    expect(observed.delivery?.id === result.delivery?.id && inspected.delivery?.id === result.delivery?.id).toBe(true)
    expect([freshHttp.token, freshHttp.form]).toEqual([0, 0])
    expect(restarted.statements.some(sql => sql.includes(OP) || sql.includes('integration_yida_credential_materials') || businessInsert(sql))).toBe(false)
    expect(await evidence()).toEqual(before)
    const publicText = JSON.stringify([result, observed, inspected])
    for (const privateValue of [...Object.values(material()), 'synthetic-token', 'synthetic-instance', 'synthetic owner port part', 'synthetic_owner_form'])
      expect(publicText.includes(privateValue)).toBe(false)
  })

  it.each(['default', 'false', 'TRUE', ' true ', 'boolean', 'promise'])('non-exact enablement is closed before any SQL or HTTP: %s', async mode => {
    const f = await fixture(), fake = http(), before = await evidence()
    const enablement = mode === 'default' ? null : () => mode === 'boolean' ? true : mode === 'promise' ? Promise.resolve('true') : mode
    const port = first.port(fake, enablement); first.statements.length = 0
    await rejected(port.submit(f.request), 'YIDA_OWNER_SEND_DISABLED')
    expect(first.statements.length).toBe(0); expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await evidence()).toEqual(before)
  })

  it('closed submit rejects caller authority, getters and pre-aborted signal before admission', async () => {
    const f = await fixture(), fake = http(), port = first.port(fake), before = await evidence()
    first.statements.length = 0
    for (const key of ['actorId', 'operationId', 'rowKey', 'permit', 'credential', 'config'])
      await rejected(port.submit({ ...f.request, [key]: 'synthetic-forged' }), 'YIDA_OWNER_SEND_INPUT')
    let calls = 0
    const accessor = { ...f.request }; Object.defineProperty(accessor, 'grantId', { enumerable: true, get() { calls++; return f.grant.grantId } })
    await rejected(port.submit(accessor), 'YIDA_OWNER_SEND_INPUT')
    const controller = new AbortController(); controller.abort()
    await rejected(port.submit(f.request, { signal: controller.signal }), 'YIDA_OWNER_SEND_CANCELLED')
    expect(calls).toBe(0); expect(first.statements.length).toBe(0)
    expect([fake.token, fake.form]).toEqual([0, 0]); expect(await evidence()).toEqual(before)
  })

  it.each(['permission', 'inactive', 'foreign-owner', 'foreign-tenant', 'material-revoke', 'material-rotate', 'expired', 'grant-revoke', 'draft', 'target'])
    ('actual pre-admission %s refusal performs no HTTP and creates no attempt', async mode => {
      const f = await fixture(input(), 0, mode === 'expired' ? 20 : 900000), fake = http()
      let active = first
      if (mode === 'permission') await owner.query("DELETE FROM user_permissions WHERE user_id='synthetic-owner'")
      if (mode === 'inactive') await owner.query("UPDATE users SET is_active=false WHERE id='synthetic-owner'")
      if (mode === 'foreign-owner') active = await session(context({ ownerId: 'synthetic-other-actor' }))
      if (mode === 'foreign-tenant') active = await session(context({ tenantId: 'synthetic-other-tenant' }))
      if (mode === 'material-revoke') await second.material.revoke({ credentialRef: f.credentialRef, expectedGeneration: 1 })
      if (mode === 'material-rotate') await second.material.rotate({ credentialRef: f.credentialRef, expectedGeneration: 1, material: material() })
      if (mode === 'expired') await new Promise(resolve => setTimeout(resolve, 60))
      if (mode === 'grant-revoke') await second.authority.approvals.revoke({ grantId: f.grant.grantId })
      if (mode === 'draft') {
        const sealed = JSON.parse(await security.decrypt(String((await tableRows(OP))[0].snapshot_encrypted))) as Row
        ;(sealed.source as Row).rowsText = input('original', 7).rowsText
        await corrupt(OP, 'trg_yida_draft_operations_immutable', 'snapshot_encrypted', await security.encrypt(JSON.stringify(sealed)))
      }
      if (mode === 'target') {
        const sealed = JSON.parse(await security.decrypt(String((await tableRows(TARGET))[0].evidence_encrypted))) as Row
        sealed.targetRef = randomUUID()
        await corrupt(TARGET, 'trg_yida_approved_target_immutable', 'evidence_encrypted', await security.encrypt(JSON.stringify(sealed)))
      }
      const before = await evidence(); await rejected(active.port(fake).submit(f.request))
      expect([fake.token, fake.form]).toEqual([0, 0]); expect(await evidence()).toEqual(before)
    })

  it('full execution material must match the encrypted human-attested execution identity before token exchange', async () => {
    const f = await fixture(), fake = http()
    const sealed = JSON.parse(await security.decrypt(String((await tableRows(TARGET))[0].evidence_encrypted))) as Row
    ;(sealed.attestation as Row).executionIdentity = 'synthetic-wrong-executor'
    await corrupt(TARGET, 'trg_yida_approved_target_immutable', 'evidence_encrypted', await security.encrypt(JSON.stringify(sealed)))
    await rejected(first.port(fake).submit(f.request))
    expect([fake.token, fake.form]).toEqual([0, 0])
    // Admission authenticates target/material metadata; the new full-material
    // reader authenticates executionIdentity. Its refusal does not refund 093.
    expect((await evidence()).counts).toEqual([1, 0, 1, 2, 1, 1])
    expect((await tableRows(LEDGER))[0].status).toBe('prepared')
    const observed = await second.port(http()).submit(f.request)
    expect(observed.reused && observed.approval.remainingAttempts === 0).toBe(true)
  })

  it('two actual PIDs competing for one submission produce one permit, token exchange and form attempt', async () => {
    const f = await fixture(), oneHttp = http(), twoHttp = http(), gate = first.gateRead('integration_yida_credential_materials')
    let one: Submit | undefined, two: Submit | undefined
    const winner = outcome(first.port(oneHttp).submit(f.request).then(value => { one = value }))
    let follower: ReturnType<typeof outcome> | undefined
    try {
      await reached(gate)
      follower = outcome(second.port(twoHttp).submit(f.request).then(value => { two = value }))
      await blocked(second, first)
    } finally { gate.release() }
    expect(await winner).toEqual({ ok: true }); expect(await follower).toEqual({ ok: true })
    expect(one?.reused === false && one?.status === 'acknowledged' && two?.reused === true
      && one?.delivery?.id === two?.delivery?.id).toBe(true)
    expect([oneHttp.token, oneHttp.form, twoHttp.token, twoHttp.form]).toEqual([1, 1, 0, 0])
    expect((await evidence()).counts).toEqual([1, 0, 1, 2, 1, 3])
  })

  const multiSession = () => session(context(), undefined, {}, { multiTarget: true })
  async function failedExchange(ttlMs = 900000) {
    const f = await fixture(input(), 0, ttlMs), primary = await multiSession(), failed = http(true)
    const result = await primary.port(failed).submit(f.request)
    expect(result).toMatchObject({ status: 'prepared', retryAvailable: true, reused: false,
      externalWriteAttempted: false, durable: true, approval: { status: 'admitted', remainingAttempts: 0 } })
    expect([failed.token, failed.form]).toEqual([1, 0])
    expect((await tableRows(RETRY_EVENTS)).map(row => row.event)).toEqual(['token_failed'])
    const retry = { grantId: f.grant.grantId, submissionId: 'synthetic-retry', retryConfirmed: true }
    return { f, primary, retry, ledgerId: result.delivery!.id }
  }

  it('keeps an older unbound token failure visible without offering a retry', async () => {
    const { f, primary, ledgerId } = await failedExchange(), fake = http()
    const grant = (await tableRows(APPROVAL))[0]
    const snapshot = JSON.parse(await security.decrypt(String(grant.snapshot_encrypted))) as {
      selection: { source: { projectionVersion?: number } }
    }
    expect(snapshot.selection.source.projectionVersion).toBe(1)
    delete snapshot.selection.source.projectionVersion
    await corrupt(APPROVAL, 'trg_yida_send_approvals_immutable', 'snapshot_encrypted', await security.encrypt(JSON.stringify(snapshot)))
    const port = primary.port(fake)
    const observed = await port.inspect({ grantId: f.request.grantId })
    expect(observed.delivery).toMatchObject({ id: ledgerId, status: 'prepared' })
    expect(observed).not.toHaveProperty('retryAvailable')
    const replay = await port.submit(f.request)
    expect(replay).toMatchObject({ reused: true, delivery: observed.delivery })
    expect(replay).not.toHaveProperty('retryAvailable')
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await tableRows(RETRY_EVENTS)).toHaveLength(1)
  })

  it('#7251: a sign-in that uses up the time of the run leaves the row its one retry, once it has really ended', async () => {
    const f = await fixture(), primary = await multiSession(), peer = await multiSession(), slow = http(), working = http()
    const retry = { grantId: f.grant.grantId, submissionId: 'synthetic-retry', retryConfirmed: true }
    const late = slow.gateToken(), answer = slow.fetch
    let gaveUp: Promise<unknown> | undefined
    slow.fetch = (url, init) => {
      gaveUp ??= new Promise(resolve => init.signal!.addEventListener('abort', resolve, { once: true }))
      return answer(url, init)
    }
    const run = primary.port(slow, undefined, 2000).submit(f.request)
    try {
      await reached(late); await gaveUp
      // The sign-in is still open: nothing is recorded about it, and nobody can retry.
      expect(await tableRows(RETRY_EVENTS)).toEqual([])
      await rejected(peer.port(working).submit(retry))
    } finally { late.release() }
    // It then answers with a token after all, and nothing is sent with it.
    expect(await run).toMatchObject({ status: 'prepared', retryAvailable: true, externalWriteAttempted: false, durable: true,
      approval: { status: 'admitted', remainingAttempts: 0 } })
    expect([slow.token, slow.form, working.token, working.form]).toEqual([1, 0, 0, 0])
    expect((await tableRows(RETRY_EVENTS)).map(row => row.event)).toEqual(['token_failed'])
    expect(await peer.port(working).submit(retry)).toMatchObject({ status: 'acknowledged', reused: false, externalWriteAttempted: true })
    expect([slow.form, working.token, working.form]).toEqual([0, 1, 1])
  })

  it('#7251: the retry is a separate confirmation on the same admission and ledger, consumed once across two PIDs', async () => {
    const { f, primary, retry, ledgerId } = await failedExchange(), peer = await multiSession()
    const one = http(), two = http()
    expect((await peer.port(two).inspect({ grantId: f.grant.grantId })).retryAvailable).toBe(true)
    expect(await peer.port(two).submit(f.request)).toMatchObject({ status: 'prepared', reused: true, retryAvailable: true })
    await rejected(peer.port(two).submit({ ...f.request, retryConfirmed: true }))
    await rejected(peer.port(two).submit({ ...retry, retryConfirmed: false }), 'YIDA_OWNER_SEND_INPUT')
    await rejected(first.port(two).submit(retry))
    const original = await tableRows(ADMISSION), grants = await tableRows(APPROVAL)
    const gate = primary.gateRead('integration_yida_credential_materials')
    const winner = primary.port(one).submit(retry)
    let follower!: Promise<Submit>
    try {
      await reached(gate)
      follower = peer.port(two).submit(retry)
      await blocked(peer, primary)
    } finally { gate.release() }
    const [sent, replay] = await Promise.all([winner, follower])
    expect(sent).toMatchObject({ status: 'acknowledged', reused: false, externalWriteAttempted: true, delivery: { id: ledgerId } })
    expect(replay).toMatchObject({ reused: true, externalWriteAttempted: false, delivery: { id: ledgerId } })
    expect(sent.retryAvailable || replay.retryAvailable).toBeUndefined()
    expect(await peer.port(two).submit(f.request)).toMatchObject({ status: 'acknowledged', reused: true })
    await rejected(peer.port(two).submit({ ...retry, submissionId: 'another' }))
    expect([one.token, one.form, two.token, two.form]).toEqual([1, 1, 0, 0])
    expect(await tableRows(ADMISSION)).toEqual(original)
    expect(await tableRows(APPROVAL)).toEqual(grants)
    expect((await tableRows(LEDGER)).map(row => row.id)).toEqual([ledgerId])
    expect((await tableRows(RETRY_EVENTS)).map(row => row.event).sort()).toEqual(['retry_authorized', 'token_failed'])
    await expect(owner.query(`DELETE FROM ${RETRY_EVENTS}`)).rejects.toMatchObject({ message: 'YIDA_SEND_APPROVAL_IMMUTABLE' })
    await expect(owner.query(YIDA_SEND_RETRY_EVENTS_DOWN_SQL)).rejects.toMatchObject({ message: 'YIDA_SEND_RETRY_EVENTS_PRESENT' })
  })

  it('#7251: lost retry COMMIT reply gives no permit, and restarting cannot reissue either attempt', async () => {
    const { f, primary, retry } = await failedExchange(), fake = http()
    primary.loseCommit('retry')
    await rejected(primary.port(fake).submit(retry))
    const restarted = await multiSession()
    for (const command of [retry, f.request]) {
      expect(await restarted.port(fake).submit(command)).toMatchObject({ reused: true, status: 'prepared' })
    }
    expect((await restarted.port(fake).inspect({ grantId: retry.grantId })).retryAvailable).toBeUndefined()
    await rejected(restarted.port(fake).submit({ ...retry, submissionId: 'another' }))
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await tableRows(RETRY_EVENTS)).toHaveLength(2)
  })

  it('#7251: one bound row reaches both forms but only B retries, after confirming the source is still readable', async () => {
    await owner.query(readFileSync(path.join(root, 'packages/core-backend/migrations/087_create_integration_stock_prep_project_target.sql'), 'utf8'))
    await owner.query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id, status)
      VALUES ('synthetic-registry', $1, 'DEMO-P1', 'synthetic-sheet', 'synthetic-object', 'active')`, [context().tenantId])
    await owner.query(YIDA_MULTI_TARGET_UP_SQL)
    await slot()
    const targetA = (await tableRows(TARGET))[0].target_ref
    const b = input()
    b.config.target = { appType: 'synthetic_owner_app', formUuid: 'synthetic_owner_form_b' }
    const producerModule = await importNative(pathToFileURL(path.join(root, 'plugins/plugin-integration-core/lib/yida-initialization-producer.mjs')).href)
    const producer = producerModule.createYidaInitializationBinding({ security: {
      encrypt: security.encrypt.bind(security), decrypt: security.decrypt.bind(security) } }).createInitializationProducer({
      actorId: context().ownerId, tenantId: context().tenantId, workspaceId: null })
    const register = async () => {
      await owner.query('BEGIN')
      try {
        const target = await producer.registerTargetInTransaction({ query: owner.query.bind(owner) },
          { commandId: randomUUID(), material: material(), draft: b,
            attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-review-b', executionIdentity: material().userId } })
        await owner.query('COMMIT')
        return target.targetRef as string
      } catch (error) { await owner.query('ROLLBACK'); throw error }
    }
    const targetB = await register()
    let readable = true
    const active = await session(context(), undefined, {}, { multiTarget: true,
      reauthorizeSourceBinding: async () => Object.freeze(readable ? { authorized: true } : { authorized: false, code: 'FIELD' }) })
    const boundRequest = async (targetRef: unknown, draft: Input) => {
      const made = await active.authority.prepareDraft({ ...draft, targetRef, sourceBinding: {
        sheetId: 'synthetic-sheet', keyFieldId: 'fld_line',
        fieldBindings: { projectNo: 'fld_project', lineId: 'fld_line', parentCode: 'fld_parent', quantity: 'fld_qty', description: 'fld_description' },
        records: [{ recordId: 'synthetic-record-1', keyValue: 'LINE-1', projectNo: 'DEMO-P1' }] } })
      const grant = await active.authority.approvals.approve({ operationId: made.operationId, rowKey: made.rows[0].rowKey,
        confirmationId: randomUUID(), ttlMs: 900000, targetRef })
      return { grantId: grant.grantId, submissionId: randomUUID() }
    }
    const firstForm = await boundRequest(targetA, input()), secondForm = await boundRequest(targetB, b)
    const a = http(), failed = http(true), recovered = http()
    expect((await active.port(a).submit(firstForm)).status).toBe('acknowledged')
    expect((await active.port(failed).submit(secondForm)).retryAvailable).toBe(true)
    const retry = { grantId: secondForm.grantId, submissionId: randomUUID(), retryConfirmed: true }
    await rejected(active.port(recovered).submit({ ...retry, grantId: firstForm.grantId }))
    readable = false
    await rejected(active.port(recovered).submit(retry))
    expect([recovered.token, recovered.form]).toEqual([0, 0])
    readable = true
    expect((await active.port(recovered).submit(retry)).status).toBe('acknowledged')
    expect([a.form, failed.form, recovered.form]).toEqual([1, 0, 1])
    const rows = await tableRows(LEDGER)
    expect(rows.map(row => row.target_ref).sort()).toEqual([targetA, targetB].sort())
    expect(rows.every(row => row.status === 'acknowledged' && row.creation_identity_digest === rows[0].creation_identity_digest
      && row.creation_identity_digest !== null)).toBe(true)
    const admissionB = (await tableRows(ADMISSION)).find(row => row.grant_id === secondForm.grantId)
    expect((await tableRows(RETRY_EVENTS)).map(row => row.admission_id)).toEqual([admissionB?.id, admissionB?.id])
  })

  it('#7251: a second failed exchange never creates another permit or changes the original ledger', async () => {
    const { primary, retry } = await failedExchange(), fake = http(true)
    await rejected(primary.port(fake).submit(retry))
    const replay = await primary.port(fake).submit(retry)
    expect(replay).toMatchObject({ status: 'prepared', reused: true })
    expect(replay.retryAvailable).toBeUndefined()
    await rejected(primary.port(fake).submit({ ...retry, submissionId: 'another' }))
    expect([fake.token, fake.form]).toEqual([1, 0])
    expect(await tableRows(RETRY_EVENTS)).toHaveLength(2)
    expect((await tableRows(LEDGER_AUDIT)).map(row => row.event)).toEqual(['prepare'])
  })

  it('#7251: the original database deadline also ends retry availability', async () => {
    // Allow the first exchange to finish on slower hosts, then prove the retry is
    // available on the original grant before crossing its actual database deadline.
    const { primary, retry, f } = await failedExchange(9000), fake = http()
    expect((await primary.port(fake).inspect({ grantId: retry.grantId })).retryAvailable).toBe(true)
    const before = await owner.query('SELECT clock_timestamp() < to_timestamp($1::double precision / 1000) AS active',
      [f.grant.expiresAt])
    expect(before.rows[0].active).toBe(true)
    await owner.query('SELECT pg_sleep(greatest(0, $1::double precision / 1000 - extract(epoch FROM clock_timestamp()) + 0.05))',
      [f.grant.expiresAt])
    expect((await primary.port(fake).inspect({ grantId: retry.grantId })).retryAvailable).toBeUndefined()
    await rejected(primary.authority.admitForExecution(retry), 'YIDA_SEND_APPROVAL_EXPIRED')
    expect(await tableRows(RETRY_EVENTS)).toHaveLength(1)
    expect([fake.token, fake.form]).toEqual([0, 0])
  }, 15000)

  it('#7251: neither a still-running token exchange nor an interrupted attempt is evidence of failure', async () => {
    const f = await fixture(), primary = await multiSession(), peer = await multiSession()
    const retry = { grantId: f.grant.grantId, submissionId: 'synthetic-retry', retryConfirmed: true }
    const fake = http(), gate = fake.gateToken(), other = http(), controller = new AbortController()
    await rejected(peer.port(other).submit(retry)) // no original admission
    const running = outcome(primary.port(fake).submit(f.request, { signal: controller.signal }))
    try {
      await reached(gate)
      await rejected(peer.port(other).submit(retry))
      expect((await peer.port(other).inspect({ grantId: retry.grantId })).retryAvailable).toBeUndefined()
      controller.abort()
    } finally { gate.release() }
    expect((await running).ok).toBe(false)
    await rejected(peer.port(other).submit(retry))
    expect([fake.token, fake.form, other.token, other.form]).toEqual([1, 0, 0, 0])
    expect(await tableRows(RETRY_EVENTS)).toEqual([])
  })

  it.each(['schema absent', 'insert refused'])('#7251: a token failure without durable evidence (%s) is not retryable', async fault => {
    const f = await fixture(), primary = await multiSession(), fake = http(true)
    if (fault === 'schema absent') await owner.query(YIDA_SEND_RETRY_EVENTS_DOWN_SQL)
    else await owner.query(`ALTER TABLE ${RETRY_EVENTS} ADD CONSTRAINT synthetic_refusal CHECK (false)`)
    await rejected(primary.port(fake).submit(f.request))
    const observation = await primary.port(fake).inspect({ grantId: f.grant.grantId })
    expect(observation.delivery?.status).toBe('prepared')
    expect(observation.retryAvailable).toBeUndefined()
    await rejected(primary.port(fake).submit({ grantId: f.grant.grantId, submissionId: 'another', retryConfirmed: true }))
    expect([fake.token, fake.form]).toEqual([1, 0])
  })

  it.each(['not_sent', 'dispatching', 'outcome_unknown', 'acknowledged'])('#7251: even a confirmed pre-claim failure cannot retry %s', async status => {
    const { primary, retry } = await failedExchange(), fake = http()
    // Simulate another writer acquiring the original prepared ledger before the owner's confirmation.
    if (status === 'not_sent') await owner.query(`UPDATE ${LEDGER} SET status='not_sent'`)
    else {
      await owner.query(`UPDATE ${LEDGER} SET status='dispatching', claim_token=repeat('b',64), claim_actor_id=owner_id`)
      if (status === 'outcome_unknown') await owner.query(`UPDATE ${LEDGER} SET status='outcome_unknown'`)
      if (status === 'acknowledged') await owner.query(`UPDATE ${LEDGER} SET status='acknowledged', ack_status_code=201, ack_instance_id='synthetic-id'`)
    }
    expect((await primary.port(fake).inspect({ grantId: retry.grantId })).retryAvailable).toBeUndefined()
    await rejected(primary.port(fake).submit(retry))
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await tableRows(RETRY_EVENTS)).toHaveLength(1)
  })

  it.each(['permission', 'material', 'grant'])('#7251: a retry rechecks %s after the failed token exchange', async kind => {
    const { f, primary, retry } = await failedExchange(), fake = http()
    if (kind === 'permission') await owner.query("DELETE FROM user_permissions WHERE user_id='synthetic-owner'")
    if (kind === 'material') await second.material.revoke({ credentialRef: f.credentialRef, expectedGeneration: 1 })
    if (kind === 'grant') await second.authority.approvals.revoke({ grantId: f.grant.grantId })
    await rejected(primary.port(fake).submit(retry))
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await tableRows(RETRY_EVENTS)).toHaveLength(1)
  })

  it.each(['permission', 'material', 'grant'])('actual %s revocation during token exchange prevents claim/body, without refunding admission', async kind => {
    const f = await fixture(), fake = http(), gate = fake.gateToken(), port = first.port(fake)
    const pending = outcome(port.submit(f.request))
    try {
      await reached(gate)
      if (kind === 'permission') await owner.query("DELETE FROM user_permissions WHERE user_id='synthetic-owner'")
      if (kind === 'material') await second.material.revoke({ credentialRef: f.credentialRef, expectedGeneration: 1 })
      if (kind === 'grant') await second.authority.approvals.revoke({ grantId: f.grant.grantId })
    } finally { gate.release() }
    expect(await pending).toEqual({ ok: false, code: 'YIDA_OWNER_SEND_UNAVAILABLE' })
    expect([fake.token, fake.form]).toEqual([1, 0])
    expect((await tableRows(LEDGER))[0].status).toBe('prepared')
    expect((await tableRows(ADMISSION)).length).toBe(1)
    expect((await tableRows(LEDGER_AUDIT)).map(row => row.event)).toEqual(['prepare'])
    if (kind !== 'permission') {
      const refreshed = await second.port(http()).submit(f.request)
      expect(refreshed.reused && refreshed.status === 'prepared' && refreshed.approval.remainingAttempts === 0).toBe(true)
    }
  })

  it('literal enablement is checked again after real private credential loading and immediately before token HTTP', async () => {
    const f = await fixture(), fake = http()
    let enabled = 'true'
    // The actual live-ACL user_roles reads are admission, resolver #1, then
    // token loader #1. No SQL/result/authority is replaced by this pause.
    first.statements.length = 0
    const gate = first.gateRead('user_roles', 3)
    const pending = outcome(first.port(fake, () => enabled).submit(f.request))
    try {
      await reached(gate)
      expect(first.statements.filter(sql => /^SELECT/i.test(sql.trim()) && sql.includes('user_roles')).length).toBe(3)
      expect((await tableRows(ADMISSION)).length).toBe(1)
      expect((await tableRows(LEDGER))[0].status).toBe('prepared')
      enabled = 'false'
    } finally { gate.release() }
    expect(await pending).toEqual({ ok: false, code: 'YIDA_OWNER_SEND_UNAVAILABLE' })
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect((await evidence()).counts).toEqual([1, 0, 1, 2, 1, 1])
    const observed = await second.port(http()).submit(f.request)
    expect(observed.reused && observed.status === 'prepared' && observed.approval.remainingAttempts === 0).toBe(true)
  })

  it('grant revocation after confirmed claim but before final resolver marks unknown without publishing a form body', async () => {
    const f = await fixture(), fake = http(), gate = first.gateCommit('claim')
    let result: Submit | undefined
    const pending = outcome(first.port(fake).submit(f.request).then(value => { result = value }))
    try {
      await reachedDuringSubmit(gate, pending)
      expect((await tableRows(LEDGER))[0].status).toBe('dispatching')
      await second.authority.approvals.revoke({ grantId: f.grant.grantId })
    } finally { gate.release() }
    expect(await pending).toEqual({ ok: true })
    expect([result?.status, result?.externalWriteAttempted, result?.approval.remainingAttempts]).toEqual(['outcome_unknown', false, 0])
    expect([fake.token, fake.form]).toEqual([1, 0])
    expect((await tableRows(LEDGER_AUDIT)).map(row => row.event).sort()).toEqual(['claim', 'prepare', 'unknown'])
    const replay = await second.port(http()).submit(f.request)
    expect(replay.reused && replay.status === 'outcome_unknown' && replay.externalWriteAttempted === false).toBe(true)
  })

  it.each(['token', 'form'])('cancelled pending %s fetch never makes its consumed CREATE attempt available again', async phase => {
    const f = await fixture(), fake = http(), gate = phase === 'token' ? fake.gateToken() : fake.gateForm()
    const controller = new AbortController(), port = first.port(fake)
    let result: Submit | undefined
    const pending = outcome(port.submit(f.request, { signal: controller.signal }).then(value => { result = value }))
    try {
      await reachedDuringSubmit(gate, pending); controller.abort()
      const duplicateHttp = http(), duplicate = await second.port(duplicateHttp).submit(f.request)
      expect(duplicate.reused && duplicate.approval.remainingAttempts === 0).toBe(true)
      expect([duplicateHttp.token, duplicateHttp.form]).toEqual([0, 0])
      expect((await tableRows(ADMISSION)).length).toBe(1)
    } finally { gate.release() }
    if (phase === 'form') {
      // Gate 6: the fake form fetch ignored the abort and answered 201. That receipt is acknowledged,
      // not discarded; the attempt is still consumed exactly once.
      expect(await pending).toEqual({ ok: true })
      expect([result?.status, result?.externalWriteAttempted]).toEqual(['acknowledged', true])
    } else expect(await pending).toEqual({ ok: false, code: 'YIDA_OWNER_SEND_UNAVAILABLE' })
    expect([fake.token, fake.form]).toEqual([1, phase === 'form' ? 1 : 0])
    expect((await tableRows(LEDGER))[0].status).toBe(phase === 'form' ? 'acknowledged' : 'prepared')
    const third = await session(), lateHttp = http(), late = await third.port(lateHttp).submit(f.request)
    expect(late.reused && late.approval.remainingAttempts === 0).toBe(true)
    expect([lateHttp.token, lateHttp.form]).toEqual([0, 0])
  })

  it('gate 1: an abort while the admission COMMIT reply is held is not consulted by the port; the runner refuses before any IO and the attempt stays consumed', async () => {
    // gateCommit holds the reply AFTER PostgreSQL has committed the admission, so the abort lands past the durable
    // point. From there the port no longer reads the signal; it hands it to the runner, which refuses an aborted run
    // before its first write or fetch, and the port seals that as UNAVAILABLE. A port that consulted the signal again
    // right after admission would answer CANCELLED instead (same ledger and HTTP outcome; only the sealed code moves).
    const f = await fixture(), fake = http(), gate = first.gateCommit('admission')
    const controller = new AbortController()
    let result: Submit | undefined
    const pending = outcome(first.port(fake).submit(f.request, { signal: controller.signal }).then(value => { result = value }))
    try {
      await reached(gate)
      expect((await tableRows(ADMISSION)).length).toBe(1)
      controller.abort()
    } finally { gate.release() }
    expect(await pending).toEqual({ ok: false, code: 'YIDA_OWNER_SEND_UNAVAILABLE' })
    expect(result).toBeUndefined()
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect((await evidence()).counts).toEqual([1, 0, 1, 2, 1, 1])
    expect((await tableRows(LEDGER)).map(row => row.status)).toEqual(['prepared'])
    expect((await tableRows(LEDGER_AUDIT)).map(row => row.event)).toEqual(['prepare'])
    const before = await evidence(), replayHttp = http(), replay = await second.port(replayHttp).submit(f.request)
    expect([replay.reused, replay.approval.remainingAttempts, replay.status, replay.externalWriteAttempted])
      .toEqual([true, 0, 'prepared', false])
    expect([replayHttp.token, replayHttp.form, fake.token, fake.form]).toEqual([0, 0, 0, 0])
    expect(await evidence()).toEqual(before)
  })

  it.each(['admission', 'claim'] as const)('lost real %s COMMIT reply yields no resumed permit or second token/send', async stage => {
    const f = await fixture(), fake = http(); first.loseCommit(stage)
    await rejected(first.port(fake).submit(f.request))
    expect([fake.token, fake.form]).toEqual([stage === 'claim' ? 1 : 0, 0])
    const expected = stage === 'claim' ? 'dispatching' : 'prepared'
    expect((await tableRows(LEDGER))[0].status).toBe(expected)
    const before = await evidence(), restarted = await session(), laterHttp = http()
    const replay = await restarted.port(laterHttp).submit(f.request)
    expect([replay.status, replay.reused, replay.externalWriteAttempted, replay.approval.remainingAttempts]).toEqual([expected, true, false, 0])
    expect([laterHttp.token, laterHttp.form]).toEqual([0, 0]); expect(await evidence()).toEqual(before)
    const admission = await restarted.authority.admitForExecution(f.request)
    expect(admission.approval.reused && admission.permit === null).toBe(true)
  })

  it('real acknowledgement SQL failure records unknown and is never automatically sent again', async () => {
    const f = await fixture(), fake = http()
    await owner.query(`CREATE FUNCTION synthetic_reject_ack() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.event='acknowledgement' THEN RAISE EXCEPTION 'SYNTHETIC_ACK_FAILURE'; END IF; RETURN NEW; END $$`)
    await owner.query(`CREATE TRIGGER synthetic_reject_ack BEFORE INSERT ON ${ident(LEDGER_AUDIT)} FOR EACH ROW EXECUTE FUNCTION synthetic_reject_ack()`)
    const result = await first.port(fake).submit(f.request)
    expect([result.status, result.externalWriteAttempted, result.durable]).toEqual(['outcome_unknown', true, true])
    expect([fake.token, fake.form]).toEqual([1, 1])
    expect((await tableRows(LEDGER_AUDIT)).map(row => row.event).sort()).toEqual(['claim', 'prepare', 'unknown'])
    const before = await evidence(), lateHttp = http(), replay = await second.port(lateHttp).submit(f.request)
    expect(replay.reused && replay.status === 'outcome_unknown' && replay.approval.remainingAttempts === 0).toBe(true)
    expect([lateHttp.token, lateHttp.form]).toEqual([0, 0]); expect(await evidence()).toEqual(before)
  })

  it('a fresh permit is empty, factory-bound and synchronously consumable exactly once', async () => {
    const f = await fixture(), admission = await first.authority.admitForExecution(f.request)
    expect(admission.permit !== null && Object.isFrozen(admission.permit)).toBe(true)
    expect(Reflect.ownKeys(admission.permit!)).toEqual([])
    rejectedSync(() => first.authority.takeExecution({ ...admission.permit }))
    rejectedSync(() => second.authority.takeExecution(admission.permit))
    const handle = first.authority.takeExecution(admission.permit)
    expect(Object.keys(handle).sort()).toEqual(['close', 'context', 'credentialBinding', 'loadCredential', 'operation', 'resolveExecutionSnapshot'])
    expect(Object.keys(handle.context).sort()).toEqual(['actorId', 'ownerId', 'tenantId', 'workspaceId'])
    expect(Object.keys(handle.operation).sort()).toEqual(['operationId', 'rowKey'])
    expect(Object.keys(handle.credentialBinding).sort()).toEqual(['credentialGeneration', 'credentialRef', 'ownerId', 'tenantId', 'workspaceId'])
    rejectedSync(() => first.authority.takeExecution(admission.permit))
    handle.close()
    const replay = await first.authority.admitForExecution(f.request)
    expect(replay.approval.reused && replay.permit === null).toBe(true)
  })

  it('public admit consumes the attempt but cannot later be upgraded to an execution permit', async () => {
    const f = await fixture(); await first.authority.approvals.admit(f.request)
    const recovered = await second.authority.admitForExecution(f.request)
    expect(recovered.approval.reused && recovered.permit === null).toBe(true)
    const fake = http(), result = await second.port(fake).submit(f.request)
    expect(result.reused && result.status === 'prepared' && result.approval.remainingAttempts === 0).toBe(true)
    expect([fake.token, fake.form]).toEqual([0, 0])
  })

  it.each(['loader-first', 'resolve-without-loader', 'loader-after-resolve-two', 'final-before-claim', 'wrong-identity', 'wrong-binding', 'closed', 'aborted'])
    ('real private execution handle closes on %s misuse', async mode => {
      const f = await fixture(), { handle, identity, options } = await privateHandle(f)
      let operation: Promise<unknown>
      if (mode === 'loader-first') operation = handle.loadCredential(handle.credentialBinding, options)
      else if (mode === 'wrong-identity') operation = handle.resolveExecutionSnapshot({ ...identity, rowKey: randomUUID() }, options)
      else if (mode === 'closed') { handle.close(); operation = handle.resolveExecutionSnapshot(identity, options) }
      else if (mode === 'aborted') {
        const controller = new AbortController(); controller.abort()
        operation = handle.resolveExecutionSnapshot(identity, { signal: controller.signal })
      } else {
        await handle.resolveExecutionSnapshot(identity, options)
        if (mode === 'resolve-without-loader') operation = handle.resolveExecutionSnapshot(identity, options)
        else if (mode === 'wrong-binding') operation = handle.loadCredential({ ...handle.credentialBinding, credentialGeneration: 2 }, options)
        else {
          const loaded = await handle.loadCredential(handle.credentialBinding, options)
          expect(Object.keys(loaded).sort()).toEqual(['appKey', 'appSecret', 'credentialGeneration', 'credentialRef', 'ownerId', 'tenantId', 'workspaceId'])
          await handle.resolveExecutionSnapshot(identity, options)
          operation = mode === 'loader-after-resolve-two' ? handle.loadCredential(handle.credentialBinding, options)
            : handle.resolveExecutionSnapshot(identity, options)
        }
      }
      await rejected(operation, `YIDA_SEND_APPROVAL_${mode === 'aborted' ? 'CANCELLED' : 'CONFLICT'}`)
      await rejected(handle.resolveExecutionSnapshot(identity, options), 'YIDA_SEND_APPROVAL_CONFLICT')
      expect((await tableRows(LEDGER))[0].status).toBe('prepared')
      expect((await tableRows(ADMISSION)).length).toBe(1)
    })

  it.each(['initial-resolver', 'token-loader'])('private %s independently rechecks database expiry after a valid committed admission', async phase => {
    const f = await fixture()
    const shortGrant = await first.authority.approvals.approve({ operationId: f.draft.operationId, rowKey: f.draft.rows[0].rowKey,
      confirmationId: 'synthetic-private-expiry-confirmation', ttlMs: 2000 })
    const request = { ...f.request, grantId: shortGrant.grantId }
    const { handle, identity, options, result } = await privateHandle({ ...f, grant: shortGrant, request })
    expect(result.approval.status === 'admitted' && result.approval.remainingAttempts === 0).toBe(true)
    if (phase === 'token-loader') {
      const initial = await handle.resolveExecutionSnapshot(identity, options)
      expect(initial.grantRef === shortGrant.grantId && initial.expiresAt === shortGrant.expiresAt).toBe(true)
    }
    const before = await evidence()
    expect(before.counts).toEqual([2, 0, 1, 3, 1, 1])
    // Read the actual DB clock; never replace Date.now, SQL, expiry or material.
    // The bounded wait tolerates scheduling delays without assuming wall-clock
    // agreement between the Node process and the owned PostgreSQL instance.
    let expired = false
    for (let poll = 0; poll < 40; poll++) {
      const time = await owner.query('SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now_ms')
      const nowMs = Number(time.rows[0].now_ms)
      expect(Number.isSafeInteger(nowMs)).toBe(true)
      if (nowMs >= shortGrant.expiresAt + 25) { expired = true; break }
      await new Promise(resolve => setTimeout(resolve, Math.min(250, shortGrant.expiresAt + 25 - nowMs)))
    }
    if (!expired) throw new Error('SYNTHETIC_DB_EXPIRY_TIMEOUT')
    await rejected(phase === 'token-loader' ? handle.loadCredential(handle.credentialBinding, options)
      : handle.resolveExecutionSnapshot(identity, options), 'YIDA_SEND_APPROVAL_EXPIRED')
    await rejected(handle.resolveExecutionSnapshot(identity, options), 'YIDA_SEND_APPROVAL_CONFLICT')
    expect(await evidence()).toEqual(before)
    const fake = http(), observed = await second.port(fake).submit(request)
    expect(observed.reused && observed.status === 'prepared' && observed.approval.remainingAttempts === 0).toBe(true)
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await evidence()).toEqual(before)
  }, 12000)

  it('private final expiry gate refuses material that finishes after the valid entry check crossed its DB deadline', async () => {
    const f = await fixture()
    const shortGrant = await first.authority.approvals.approve({ operationId: f.draft.operationId, rowKey: f.draft.rows[0].rowKey,
      confirmationId: 'synthetic-cross-deadline-confirmation', ttlMs: 2000 })
    const request = { ...f.request, grantId: shortGrant.grantId }
    const { handle, identity, options } = await privateHandle({ ...f, grant: shortGrant, request })
    const before = await evidence()
    expect(before.counts).toEqual([2, 0, 1, 3, 1, 1])
    first.statements.length = 0
    // This is the first actual structured 090 read INSIDE the private resolver,
    // after its entry now_ms check, not the earlier ACL or public admission.
    const gate = first.gateRead('integration_yida_credential_materials')
    const pending = outcome(handle.resolveExecutionSnapshot(identity, options))
    try {
      await reached(gate)
      const heldIndex = first.statements.length - 1
      expect(/^SELECT\b[\s\S]*\bFROM "integration_yida_credential_materials"/.test(first.statements[heldIndex])).toBe(true)
      const timeIndexes = first.statements.flatMap((sql, index) => sql.includes('AS now_ms') ? [index] : [])
      expect(timeIndexes.length).toBe(1)
      expect(timeIndexes[0] < heldIndex).toBe(true)
      const atGate = await owner.query('SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now_ms')
      const enteredAt = Number(atGate.rows[0].now_ms)
      expect(Number.isSafeInteger(enteredAt) && enteredAt < shortGrant.expiresAt).toBe(true)
      let expired = false
      for (let poll = 0; poll < 40; poll++) {
        const time = await owner.query('SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now_ms')
        const nowMs = Number(time.rows[0].now_ms)
        expect(Number.isSafeInteger(nowMs)).toBe(true)
        if (nowMs >= shortGrant.expiresAt + 25) { expired = true; break }
        await new Promise(resolve => setTimeout(resolve, Math.min(250, shortGrant.expiresAt + 25 - nowMs)))
      }
      if (!expired) throw new Error('SYNTHETIC_DB_EXPIRY_TIMEOUT')
    } finally { gate.release() }
    // Assert the private rejection first, so a deleted final check fails here
    // on returned snapshot, not on a later runner wall clock or count assertion.
    expect(await pending).toEqual({ ok: false, code: 'YIDA_SEND_APPROVAL_EXPIRED' })
    await rejected(handle.resolveExecutionSnapshot(identity, options), 'YIDA_SEND_APPROVAL_CONFLICT')
    expect(await evidence()).toEqual(before)
    const fake = http(), observed = await second.port(fake).submit(request)
    expect(observed.reused && observed.status === 'prepared' && observed.approval.remainingAttempts === 0).toBe(true)
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await evidence()).toEqual(before)
  }, 12000)

  it.each(['close', 'abort'])('a private resolver with real PG work pending discards late output after %s', async action => {
    const f = await fixture(), { handle, identity } = await privateHandle(f), controller = new AbortController()
    const gate = first.gateRead('integration_yida_credential_materials')
    const pending = outcome(handle.resolveExecutionSnapshot(identity, { signal: controller.signal }))
    let revoking: ReturnType<typeof outcome> | undefined
    try {
      await reached(gate)
      revoking = outcome(second.authority.approvals.revoke({ grantId: f.grant.grantId }))
      await blocked(second, first)
      if (action === 'close') handle.close(); else controller.abort()
    } finally { gate.release() }
    expect(await pending).toEqual({ ok: false, code: `YIDA_SEND_APPROVAL_${action === 'close' ? 'CONFLICT' : 'CANCELLED'}` })
    expect(await revoking).toEqual({ ok: true })
    expect((await tableRows(LEDGER))[0].status).toBe('prepared')
    expect((await tableRows(ADMISSION)).length).toBe(1)
  })

  it('an identical orphan prepared ledger cannot mint an execution capability', async () => {
    const f = await fixture(), approved = (await tableRows(APPROVAL))[0]
    const snapshot = { tenantId: approved.tenant_id, workspaceId: approved.workspace_id, ownerId: approved.owner_id,
      operationId: approved.operation_id, rowKey: approved.row_key, targetRef: approved.target_ref,
      targetRevision: approved.target_revision, planRevision: approved.plan_revision,
      credentialRef: approved.credential_ref, credentialGeneration: approved.credential_generation,
      businessKeyDigest: approved.business_key_digest, payloadDigest: approved.execution_payload_digest, intent: 'create' }
    const seeded = await first.ledger.prepare(snapshot), exact = await second.ledger.prepare(snapshot)
    expect(seeded.reused === false && exact.reused === true && seeded.record.id === exact.record.id).toBe(true)
    const before = await evidence(), fake = http()
    await rejected(first.authority.admitForExecution(f.request), 'YIDA_SEND_APPROVAL_CONFLICT')
    await rejected(first.port(fake).submit(f.request))
    expect([fake.token, fake.form]).toEqual([0, 0]); expect(await evidence()).toEqual(before)
    expect(before.counts).toEqual([1, 0, 0, 1, 1, 1])
  })

  it('gate 4: a submit whose admission the send budget refuses stays 503-masked, performs zero fetch and consumes nothing', async () => {
    const budget = { within: null as boolean | null, calls: 0 }
    const active = await session(context(), budget)
    const value = input(), draft = await active.draft.createDraft(value), secret = await active.material.create({ material: material() })
    await active.target.register({ operationId: draft.operationId, credentialRef: secret.credentialRef,
      credentialGeneration: secret.credentialGeneration, attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-review',
        organizationId: 'synthetic-organization', executionIdentity: 'synthetic-executor' } })
    const grant = await active.authority.approvals.approve({ operationId: draft.operationId, rowKey: draft.rows[0].rowKey,
      confirmationId: 'synthetic-confirmation' })
    const request = { grantId: grant.grantId, submissionId: 'synthetic-submission' }
    expect(budget.calls).toBe(1)
    const before = await evidence()
    expect(before.counts).toEqual([1, 0, 0, 1, 0, 0])
    budget.within = false
    const fake = http(), port = active.port(fake)
    active.statements.length = 0
    // c1: the port keeps its existing mask; the fixed approval code stays behind the 503 boundary.
    await rejected(port.submit(request), 'YIDA_OWNER_SEND_UNAVAILABLE')
    expect(budget.calls).toBe(2)
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(active.statements.some(sql => sql.includes(LEDGER) || businessInsert(sql))).toBe(false)
    expect(await evidence()).toEqual(before)
    const view = await port.inspect({ grantId: grant.grantId })
    expect([view.delivery, view.approval.status, view.approval.remainingAttempts]).toEqual([null, 'approved', 1])
    // h1: not revoked or consumed. Lifting the refusal lets the very same grant send once.
    budget.within = null
    const sent = await port.submit(request)
    expect([sent.status, sent.reused, sent.externalWriteAttempted, sent.approval.grantId]).toEqual(['acknowledged', false, true, grant.grantId])
    expect([fake.token, fake.form, fake.requestValid]).toEqual([1, 1, true])
    expect((await evidence()).counts).toEqual([1, 0, 1, 2, 1, 3])
  })

  // R-71 ⑦.3: a v2 layout restated as v3 keeps the slot's locator and key definition (key parts are
  // the same targets, types and nullable parts), so its rows keep their business-key digests. It adds
  // a copy, a constant and a concat that reads ext_size, a column no payload carries; ext_unmapped is
  // read by nothing and must never reach a grant, snapshot or form body.
  function liftV3(value: Input, extras: Row[] = []): Input {
    const config = value.config as { businessKey: string[]; emptyKeyFields: string[]; fieldCatalog: Row[]
      fieldMap: Array<Row & { source: string; target: string }> }
    const target = (source: string) => config.fieldMap.find(entry => entry.source === source)!.target
    const rows = (JSON.parse(value.rowsText) as Row[]).map((row, index) => ({ ...row, ext_size: 1200 + index, ext_unmapped: 'SYN-UNMAPPED' }))
    return { config: { ...value.config, version: 3, businessKey: config.businessKey.map(target), emptyKeyFields: config.emptyKeyFields.map(target),
      fieldCatalog: [...config.fieldCatalog, { id: 'keyCopy', control: 'text', required: false }, { id: 'rule', control: 'text', required: true },
        { id: 'label', control: 'text', required: false }, ...extras.map(entry => ({ id: entry.target, control: 'text', required: false }))],
      fieldMap: [...config.fieldMap.map(entry => ({ transform: 'direct', ...entry })),
        { transform: 'copy', copyOf: target(config.businessKey[1]), target: 'keyCopy', type: 'string', required: false },
        { transform: 'constant', value: 'SYN-RULE', target: 'rule', type: 'string', required: true },
        { transform: 'concat', parts: [{ source: 'ext_size' }, { literal: 'mm' }], separator: ' ', blank: 'skip', target: 'label', type: 'string', required: false },
        ...extras] },
    rowsText: JSON.stringify(rows), allocation: value.allocation }
  }
  const constants = (count: number) => Array.from({ length: count }, (_, index) => ({ transform: 'constant',
    value: '中'.repeat(4096), target: 'big' + index, type: 'string', required: false }))
  async function slot(value: Input = input()) {
    const draft = await first.draft.createDraft(value), secret = await first.material.create({ material: material() })
    await first.target.register({ operationId: draft.operationId, credentialRef: secret.credentialRef,
      credentialGeneration: secret.credentialGeneration, attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-review',
        organizationId: 'synthetic-organization', executionIdentity: 'synthetic-executor' } })
    return draft
  }
  const draftCounts = async () => Promise.all(['integration_yida_draft_targets', OP, 'integration_yida_draft_rows', 'integration_yida_draft_audit']
    .map(async table => (await tableRows(table)).length))

  it('reports an omitted mandatory mapping before writing a manual draft', async () => {
    await slot()
    const next = input()
    next.config.fieldCatalog = (next.config.fieldCatalog as Row[]).filter(field => field.id !== 'qty')
    next.config.fieldMap = (next.config.fieldMap as Row[]).filter(field => field.target !== 'qty')
    next.rowsText = JSON.stringify([{ projectNo: 'DEMO-P1', lineId: 'LINE-1', parentCode: null }])
    const before = await draftCounts()
    await rejected(first.authority.prepareDraft(next), 'YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY')
    expect(await draftCounts()).toEqual(before)
  })

  it('R-71 ⑦.3: a v3 draft for the v2-initialized slot is drafted, previewed, approved, admitted and sent once; the form body is the preview payload', async () => {
    await slot()
    const drafted = await first.authority.prepareDraft(liftV3(input()))
    expect(drafted.reused).toBe(false)
    const rowKey = drafted.rows[0].rowKey
    const previewed = await first.authority.preview({ operationId: drafted.operationId, rowKey })
    expect(previewed.payload).toEqual({ project: 'DEMO-P1', line: 'LINE-1', qty: 6, description: 'synthetic owner port part',
      keyCopy: 'LINE-1', rule: 'SYN-RULE', label: '1200 mm' })
    const grant = await first.authority.approvals.approve({ operationId: drafted.operationId, rowKey, confirmationId: 'synthetic-confirmation' })
    const fake = http()
    const sent = await first.port(fake).submit({ grantId: grant.grantId, submissionId: 'synthetic-submission' })
    expect([sent.status, sent.reused, sent.externalWriteAttempted]).toEqual(['acknowledged', false, true])
    expect([fake.token, fake.form, fake.requestValid]).toEqual([1, 1, true])
    expect(canonical(fake.formPayload) === canonical(previewed.payload)).toBe(true)
    expect(JSON.stringify(fake.formPayload).includes('SYN-UNMAPPED')).toBe(false)
    expect((await tableRows(LEDGER)).length).toBe(1)
  })

  it('R-71 ⑦.3: a row sent through v2 and then drafted in v3 with the same seven-key business digest is refused at admission with no send', async () => {
    const planner = await importNative(pathToFileURL(path.join(root, 'plugins/plugin-integration-core/lib/yida-static-plan.mjs')).href) as {
      createYidaProtocolExample(): { config: Row; text: string } }
    const example = planner.createYidaProtocolExample()
    const sevenKey: Input = { config: { ...example.config, target: { appType: 'synthetic_owner_app', formUuid: 'synthetic_owner_form' } },
      rowsText: example.text, allocation: { mode: 'original' } }
    expect((sevenKey.config.businessKey as string[]).length).toBe(7)
    const draft = await slot(sevenKey)
    const sentGrant = await first.authority.approvals.approve({ operationId: draft.operationId, rowKey: draft.rows[0].rowKey,
      confirmationId: 'synthetic-confirmation' })
    const sentHttp = http()
    const sent = await first.port(sentHttp).submit({ grantId: sentGrant.grantId, submissionId: 'synthetic-submission' })
    expect([sent.status, sentHttp.form]).toEqual(['acknowledged', 1])
    const drafted = await first.authority.prepareDraft(liftV3(sevenKey))
    expect(drafted.operationId === draft.operationId).toBe(false)
    const [delivered] = await tableRows(LEDGER)
    const members = (await owner.query('SELECT business_key_digest FROM integration_yida_draft_rows WHERE operation_id = $1 ORDER BY ordinal',
      [drafted.operationId])).rows as Row[]
    expect(members[0].business_key_digest === delivered.business_key_digest).toBe(true)
    const grant = await first.authority.approvals.approve({ operationId: drafted.operationId, rowKey: drafted.rows[0].rowKey,
      confirmationId: 'synthetic-confirmation-v3' })
    const request = { grantId: grant.grantId, submissionId: 'synthetic-submission-v3' }
    const before = await evidence(), fake = http()
    await rejected(first.authority.admitForExecution(request), 'YIDA_SEND_APPROVAL_UNAVAILABLE')
    await rejected(first.port(fake).submit(request))
    expect([fake.token, fake.form]).toEqual([0, 0])
    expect(await evidence()).toEqual(before)
    expect((await tableRows(LEDGER)).length).toBe(1)
    expect((await tableRows(ADMISSION)).length).toBe(1)
    const view = await first.port(fake).inspect({ grantId: grant.grantId })
    expect([view.delivery, view.approval.status, view.approval.remainingAttempts]).toEqual([null, 'approved', 1])
  })

  it('R-71 ⑦.3 C1: an over-budget v3 draft is refused at creation with YIDA_SEND_APPROVAL_LIMIT and writes no draft row', async () => {
    await slot()
    const before = await draftCounts()
    await rejected(first.authority.prepareDraft(liftV3(input(), constants(20))), 'YIDA_SEND_APPROVAL_LIMIT')
    expect(await draftCounts()).toEqual(before)
    const within = await first.authority.prepareDraft(liftV3(input(), constants(2)))
    expect(within.reused).toBe(false)
    expect(await draftCounts()).toEqual([before[0], before[1] + 1, before[2] + 1, before[3] + 1])
  })
  // #7366: the settings dialog can save a select / radio whose option differs from the sheet value (fixed or mapped) and
  // multi-choice fields. Such a payload cannot be read back as its row, so the send authority takes the row from the
  // persisted source. One field per rule, none of them a key field, on the slot's own locator and key definition.
  function choices(value: Input, patch: Row = {}, wide = 0): Input {
    const config = value.config as { fieldCatalog: Row[]; fieldMap: Row[] }
    const options = (index: number) => Array.from({ length: 64 }, (_, option) => `${index}-${option}-`.padEnd(128, '项'))
    const fields: Array<Row & { id: string }> = [
      { id: 'grade', control: 'select', options: ['一级', '二级'],
        selection: { mode: 'map', entries: [{ from: 'A', values: ['一级'] }, { from: 'B', values: ['二级'] }] } },
      { id: 'pick', control: 'radio', options: ['甲', '乙'], selection: { mode: 'fixed', values: ['乙'] } },
      { id: 'tags', control: 'multiSelect', options: ['x', 'y', 'z'] },
      { id: 'marks', control: 'checkbox', options: ['x', 'y', 'z'], selection: { mode: 'fixed', values: ['z', 'x'] } },
      { id: 'flags', control: 'checkbox', options: ['x', 'y', 'z'],
        selection: { mode: 'map', entries: [{ from: 'F1', values: ['y', 'x'] }, { from: 'F2', values: ['z'] }] } },
      ...Array.from({ length: wide }, (_, index) => ({ id: 'wide' + index, control: 'checkbox', options: options(index),
        selection: { mode: 'fixed', values: options(index) } }))]
    const cells: Row = { col_grade: 'A', col_pick: 'SYN-ANY', col_tags: 'y', col_marks: 'SYN-ANY', col_flags: 'F1',
      ...Object.fromEntries(Array.from({ length: wide }, (_, index) => ['col_wide' + index, 'x'])), ...patch }
    return { config: { ...value.config,
      fieldCatalog: [...config.fieldCatalog, ...fields.map(field => ({ required: false, ...field }))],
      fieldMap: [...config.fieldMap, ...fields.map(field => ({ source: 'col_' + field.id, target: field.id, type: 'string', required: false }))] },
    rowsText: JSON.stringify((JSON.parse(value.rowsText) as Row[]).map(row => ({ ...row, ...cells, unmapped: 'SYN-UNMAPPED' }))),
    allocation: value.allocation }
  }
  const chosen = { grade: '一级', pick: '乙', tags: ['y'], marks: ['z', 'x'], flags: ['y', 'x'] }

  it.each(['original', 'equal_integer', 'equal_decimal_exact'])('#7366 product key: a row with a mapped option and multi-choice lists is drafted, previewed, approved, admitted and sent once; the form body is the preview payload: %s', async mode => {
    await slot()
    const ordinal = mode === 'original' ? 0 : 2
    const drafted = await first.authority.prepareDraft(choices(input(mode, mode === 'equal_decimal_exact' ? 0.3 : 6)))
    expect(drafted.reused).toBe(false)
    const rowKey = drafted.rows[ordinal].rowKey
    const previewed = await first.authority.preview({ operationId: drafted.operationId, rowKey })
    expect(previewed.payload).toEqual({ project: mode === 'original' ? 'DEMO-P1' : 'DEMO-P3', line: 'LINE-1',
      qty: mode === 'original' ? 6 : mode === 'equal_integer' ? 2 : 0.1, description: 'synthetic owner port part', ...chosen })
    const grant = await first.authority.approvals.approve({ operationId: drafted.operationId, rowKey, confirmationId: 'synthetic-confirmation' })
    const fake = http(), request = { grantId: grant.grantId, submissionId: 'synthetic-submission' }
    const sent = await first.port(fake).submit(request)
    expect([sent.status, sent.reused, sent.externalWriteAttempted]).toEqual(['acknowledged', false, true])
    expect([fake.token, fake.form, fake.requestValid]).toEqual([1, 1, true])
    expect(canonical(fake.formPayload) === canonical(previewed.payload)).toBe(true)
    expect(JSON.stringify(fake.formPayload).includes('SYN-')).toBe(false)
    expect((await tableRows(LEDGER)).map(row => row.status)).toEqual(['acknowledged'])
    // A second session only observes: no second grant, admission, token or form request.
    const before = await evidence(), again = http()
    const observed = await second.port(again).submit(request)
    expect([observed.status, observed.reused, observed.externalWriteAttempted, again.token, again.form]).toEqual(['acknowledged', true, false, 0, 0])
    expect(await evidence()).toEqual(before)
  })

  it('#7366 product key: a value without a matching option is refused before any draft row; a selection that changes a key field is refused before any grant', async () => {
    await slot()
    const before = await draftCounts()
    await rejected(first.authority.prepareDraft(choices(input(), { col_grade: 'C' })), 'YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED')
    await rejected(first.authority.prepareDraft(choices(input(), { col_tags: 'y,z' })), 'YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED')
    expect(await draftCounts()).toEqual(before)
    // `line` is one of the slot's key fields. The create fence records the key of the sheet value, and a record that is
    // already in the form is known by the value in the form: a mapping that changes it stays refused.
    const keyed = (values: string[]) => {
      const value = choices(input()), config = value.config as { fieldCatalog: Row[] }
      return { ...value, config: { ...value.config, fieldCatalog: config.fieldCatalog.map(field => field.id !== 'line' ? field
        : { id: 'line', control: 'select', required: true, options: ['LINE-1', '一号线'], selection: { mode: 'map', entries: [{ from: 'LINE-1', values }] } }) } }
    }
    const changed = await first.authority.prepareDraft(keyed(['一号线'])), evidenceBefore = await evidence()
    await rejected(first.authority.preview({ operationId: changed.operationId, rowKey: changed.rows[0].rowKey }), 'YIDA_SEND_APPROVAL_UNAVAILABLE')
    await rejected(first.authority.approvals.approve({ operationId: changed.operationId, rowKey: changed.rows[0].rowKey,
      confirmationId: 'synthetic-confirmation' }), 'YIDA_SEND_APPROVAL_UNAVAILABLE')
    expect(await evidence()).toEqual(evidenceBefore)
    const kept = await first.authority.prepareDraft(keyed(['LINE-1']))
    expect((await first.authority.preview({ operationId: kept.operationId, rowKey: kept.rows[0].rowKey })).payload).toMatchObject({ line: 'LINE-1', ...chosen })
  })

  it('#7366 product key: lists over the send budget are not assessed when a slot-1 draft is created (legacy v2 rule) and are refused at approval with no grant', async () => {
    await slot()
    const drafted = await first.authority.prepareDraft(choices(input(), {}, 6)), rowKey = drafted.rows[0].rowKey
    const previewed = await first.authority.preview({ operationId: drafted.operationId, rowKey })
    expect((previewed.payload.wide5 as string[]).length).toBe(64)
    const before = await evidence()
    await rejected(first.authority.approvals.approve({ operationId: drafted.operationId, rowKey, confirmationId: 'synthetic-confirmation' }),
      'YIDA_SEND_APPROVAL_LIMIT')
    expect(await evidence()).toEqual(before)
  })

  it('#7366 managed target (source identity): a bound row with a mapped option and multi-choice lists passes the draft budget and is sent once; an unknown value or lists over the budget write no draft row', async () => {
    await owner.query(readFileSync(path.join(root, 'packages/core-backend/migrations/087_create_integration_stock_prep_project_target.sql'), 'utf8'))
    await owner.query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id, status)
      VALUES ('synthetic-registry', $1, 'DEMO-P1', 'synthetic-sheet', 'synthetic-object', 'active')`, [context().tenantId])
    await owner.query(YIDA_MULTI_TARGET_UP_SQL)
    await slot()
    // Form B is keyed by the server's creation identity: `idempotencyKey` is the sheet's key column, read but never mapped.
    const managed = (patch: Row = {}, wide = 0): Input => {
      const value = choices(input(), patch, wide)
      return { ...value, config: { ...value.config, target: { appType: 'synthetic_owner_app', formUuid: 'synthetic_owner_form_b' },
        businessKey: ['idempotencyKey'], emptyKeyFields: [] },
      rowsText: JSON.stringify((JSON.parse(value.rowsText) as Row[]).map(row => ({ ...row, idempotencyKey: 'SYN-KEY-1' }))) }
    }
    const producerModule = await importNative(pathToFileURL(path.join(root, 'plugins/plugin-integration-core/lib/yida-initialization-producer.mjs')).href)
    const producer = producerModule.createYidaInitializationBinding({ security: {
      encrypt: security.encrypt.bind(security), decrypt: security.decrypt.bind(security) } }).createInitializationProducer({
      actorId: context().ownerId, tenantId: context().tenantId, workspaceId: null })
    await owner.query('BEGIN')
    let targetB = ''
    try {
      targetB = (await producer.registerTargetInTransaction({ query: owner.query.bind(owner) },
        { commandId: randomUUID(), material: material(), draft: managed(),
          attestation: { kind: 'owner-reviewed-target', reviewRef: 'synthetic-review-b', executionIdentity: material().userId } })).targetRef as string
      await owner.query('COMMIT')
    } catch (error) { await owner.query('ROLLBACK'); throw error }
    const active = await session(context(), undefined, {}, { multiTarget: true,
      reauthorizeSourceBinding: async () => Object.freeze({ authorized: true }) })
    const bound = (value: Input) => ({ ...value, targetRef: targetB, sourceBinding: { sheetId: 'synthetic-sheet', keyFieldId: 'fld_key',
      fieldBindings: { idempotencyKey: 'fld_key', ...Object.fromEntries((value.config.fieldMap as Array<{ source: string }>)
        .map(entry => [entry.source, 'fld_' + entry.source])) },
      records: [{ recordId: 'synthetic-record-1', keyValue: 'SYN-KEY-1', projectNo: 'DEMO-P1' }] } })
    const before = await draftCounts()
    await rejected(active.authority.prepareDraft(bound(managed({ col_flags: 'F9' }))), 'YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED')
    // Decision C1 holds for a managed target: the lists are assessed as they will be sent, when the draft is created.
    await rejected(active.authority.prepareDraft(bound(managed({}, 6))), 'YIDA_SEND_APPROVAL_LIMIT')
    expect(await draftCounts()).toEqual(before)
    const made = await active.authority.prepareDraft(bound(managed()))
    expect(made.reused).toBe(false)
    const [member] = (await tableRows('integration_yida_draft_rows')).filter(row => row.operation_id === made.operationId)
    expect(/^[0-9a-f]{64}$/.test(String(member.creation_identity_digest))).toBe(true)
    const rowKey = made.rows[0].rowKey
    const previewed = await active.authority.preview({ operationId: made.operationId, rowKey, targetRef: targetB })
    expect(previewed.payload).toEqual({ project: 'DEMO-P1', line: 'LINE-1', qty: 6, description: 'synthetic owner port part', ...chosen })
    const grant = await active.authority.approvals.approve({ operationId: made.operationId, rowKey, confirmationId: randomUUID(),
      ttlMs: 900000, targetRef: targetB })
    const fake = http()
    const sent = await active.port(fake).submit({ grantId: grant.grantId, submissionId: randomUUID() })
    expect([sent.status, sent.reused, sent.externalWriteAttempted, fake.token, fake.form, fake.requestValid]).toEqual(['acknowledged', false, true, 1, 1, true])
    expect(canonical(fake.formPayload) === canonical(previewed.payload)).toBe(true)
    expect(/SYN-|idempotencyKey/.test(JSON.stringify(fake.formPayload))).toBe(false)
    const [delivered] = await tableRows(LEDGER)
    expect([delivered.target_ref, delivered.status, delivered.creation_identity_digest]).toEqual([targetB, 'acknowledged', member.creation_identity_digest])
  })
  // D17 b (owner 2026-11-07, R-88): INTEGRATION_YIDA_SHEET_SOURCE_ENABLED. Without multi-target, the run's authority takes the
  // host's sheet-source binding only when the runtime told it the switch is on (sheetSource: true); the bound draft lands on
  // slot 1 with both binding digests. Off (today's coupling, D17 a) the same input is refused at the closed key set.
  it('D17 b: the single-target authority drafts a bound slot-1 draft only with the sheet-source bit; without it the binding key is refused', async () => {
    await slot()
    const value = input()
    const bound = { ...value, sourceBinding: { sheetId: 'synthetic-sheet', keyFieldId: 'fld_line',
      fieldBindings: { projectNo: 'fld_project', lineId: 'fld_line', parentCode: 'fld_parent', quantity: 'fld_qty', description: 'fld_description' },
      records: [{ recordId: 'synthetic-record-1', keyValue: 'LINE-1', projectNo: 'DEMO-P1' }] } }
    const before = await draftCounts()
    await rejected(first.authority.prepareDraft(bound), 'YIDA_SEND_APPROVAL_INPUT')
    expect(await draftCounts()).toEqual(before)
    const switched = await session(context(), undefined, {}, { sheetSource: true })
    const drafted = await switched.authority.prepareDraft(bound)
    expect(drafted.reused).toBe(false)
    const members = (await tableRows('integration_yida_draft_rows')).filter(row => row.operation_id === drafted.operationId)
    expect(members).toHaveLength(1)
    expect(/^[0-9a-f]{64}$/.test(String(members[0].source_record_digest)) && /^[0-9a-f]{64}$/.test(String(members[0].creation_identity_digest))).toBe(true)
    // The same slot as the unbound initialization draft, and still never a targetRef without multi-target.
    expect(drafted.targetRef).toBe((await tableRows('integration_yida_draft_targets'))[0].target_ref)
    await rejected(switched.authority.prepareDraft({ ...bound, targetRef: drafted.targetRef }), 'YIDA_SEND_APPROVAL_INPUT')
  })
  // YD × YE (stack merge, 2026-11-16): the D17 b sheet-source path (slot 1, no targetRef) is where YD's single-target binding
  // meets YE's two draft-time checks. Switch off, the closed key set refuses the binding first (INPUT, never a SOURCE_* code);
  // switch on, the real compiler's source kinds are their fixed codes with nothing written, the valid preset drafts bound in
  // either D2 form while slot 1 is unsealed, and once an approval sealed slot 1 the other D2 form is refused already at draft
  // creation (GENERATED_LAYOUT_CONFLICT) while a declared uuid-36 is the default layout byte for byte (the same draft, reused).
  it('YD × YE: on the D17 b sheet-source path the real source verdict answers its fixed SOURCE_* codes (switch off: INPUT first); after a seal the other D2 form is refused at draft creation', async () => {
    await slot()
    const value = input(), v2 = value.config as Row & { fieldCatalog: Row[]; fieldMap: Row[] }
    const preset = (patch: Row = {}) => ({ preset: 'material-code-v1', rowIdOf: 'line', projectOf: 'project', ...patch })
    const generated = (template: Row[]): Input => ({ ...value, config: { ...v2, version: 3, businessKey: ['project', 'line', 'parent'],
      emptyKeyFields: ['parent'], fieldCatalog: [...v2.fieldCatalog, { id: 'code', control: 'text', required: false }],
      fieldMap: [...v2.fieldMap.map(entry => ({ transform: 'direct', ...entry })),
        { transform: 'generated', template, target: 'code', type: 'string', required: false }] } })
    const bound = (template: Row[], projectNo = 'DEMO-P1') => ({ ...generated(template), sourceBinding: { sheetId: 'synthetic-sheet', keyFieldId: 'fld_line',
      fieldBindings: { projectNo: 'fld_project', lineId: 'fld_line', parentCode: 'fld_parent', quantity: 'fld_qty', description: 'fld_description' },
      records: [{ recordId: 'synthetic-record-1', keyValue: 'LINE-1', projectNo }] } })
    const switched = await session(context(), undefined, {}, { sheetSource: true,
      reauthorizeSourceBinding: async () => Object.freeze({ authorized: true }) })
    const before = await draftCounts()
    await rejected(first.authority.prepareDraft(bound([preset({ rowIdOf: 'description' })])), 'YIDA_SEND_APPROVAL_INPUT')
    await rejected(switched.authority.prepareDraft(generated([preset()])), 'YIDA_SEND_APPROVAL_SOURCE_UNBOUND')
    await rejected(switched.authority.prepareDraft(bound([preset()], 'DEMO-P2')), 'YIDA_SEND_APPROVAL_SOURCE_PROJECT_MISMATCH')
    await rejected(switched.authority.prepareDraft(bound([preset({ rowIdOf: 'description' })])), 'YIDA_SEND_APPROVAL_SOURCE_KEY_FIELD_MISMATCH')
    await rejected(switched.authority.prepareDraft(bound([preset({ rowIdOf: 'description', form: 'uuid-32' })])), 'YIDA_SEND_APPROVAL_SOURCE_KEY_FIELD_MISMATCH')
    expect(await draftCounts()).toEqual(before)
    const drafts: Array<Readonly<Row>> = []
    for (const form of ['default', 'uuid-32']) {
      const drafted = await switched.authority.prepareDraft(bound([form === 'default' ? preset() : preset({ form })]))
      expect(drafted.reused).toBe(false)
      const members = (await tableRows('integration_yida_draft_rows')).filter(row => row.operation_id === drafted.operationId)
      expect(members).toHaveLength(1)
      expect(/^[0-9a-f]{64}$/.test(String(members[0].source_record_digest)) && /^[0-9a-f]{64}$/.test(String(members[0].creation_identity_digest))).toBe(true)
      drafts.push(drafted)
    }
    expect(await tableRows('integration_yida_generated_layout')).toEqual([])
    // The first approval of the default-form draft seals slot 1's generated layout.
    const sealing = drafts[0], rows = sealing.rows as Array<{ rowKey: string }>
    await switched.authority.approvals.approve({ operationId: sealing.operationId, rowKey: rows[0].rowKey, confirmationId: 'synthetic-yd-ye-seal' })
    const seal = await tableRows('integration_yida_generated_layout')
    expect(seal).toHaveLength(1)
    const sealed = await draftCounts()
    // The uuid-32 form (and a draft without a generated entry) is now refused at draft creation, even though the uuid-32
    // draft already exists: the refusal precedes the draft writer's reuse.
    await rejected(switched.authority.prepareDraft(bound([preset({ form: 'uuid-32' })])), 'YIDA_SEND_APPROVAL_GENERATED_LAYOUT_CONFLICT')
    await rejected(switched.authority.prepareDraft(value), 'YIDA_SEND_APPROVAL_GENERATED_LAYOUT_CONFLICT')
    expect(await draftCounts()).toEqual(sealed)
    expect(await tableRows('integration_yida_generated_layout')).toEqual(seal)
    // A declared uuid-36 is the absent option: the sealed layout, the same draft.
    const declared = await switched.authority.prepareDraft(bound([preset({ form: 'uuid-36' })]))
    expect([declared.reused, declared.operationId]).toEqual([true, sealing.operationId])
    expect(await draftCounts()).toEqual(sealed)
  })

  async function reconciliationFixture(held?: { gate: Latch; failure: boolean; twoPages?: boolean }) {
    const lib = path.join(root, 'plugins/plugin-integration-core/lib')
    const planner = await importNative(pathToFileURL(path.join(lib, 'yida-static-plan.mjs')).href) as {
      createYidaProtocolExample(): { config: Row; text: string } }
    const { createYidaReconciliationPort } = await importNative(pathToFileURL(path.join(lib, 'yida-reconciliation-port.mjs')).href) as {
      createYidaReconciliationPort(options: Row): {
        step(input: Row): Promise<Row & { counts: Row }>
        inspect(input: unknown): Promise<unknown>
        abandon(input: unknown): Promise<unknown>
      } }
    const receipt = (await import(pathToFileURL(path.join(root,
      'packages/core-backend/src/db/migrations/zzzz20261105033000_add_integration_yida_delivery_audit_receipt_unparsed.ts')).href)) as
      { YIDA_DELIVERY_AUDIT_RECEIPT_UNPARSED_UP_SQL: string }
    const reconcile = (await import(pathToFileURL(path.join(root,
      'packages/core-backend/src/db/migrations/zzzz20261106110700_add_integration_yida_delivery_reconciled_existing.ts')).href)) as
      { YIDA_RECONCILED_EXISTING_UP_SQL: string }
    // Deployment order: 033000 (reason CHECK) and 110300 (in ddl) before 110700.
    await owner.query(receipt.YIDA_DELIVERY_AUDIT_RECEIPT_UNPARSED_UP_SQL)
    await owner.query(reconcile.YIDA_RECONCILED_EXISTING_UP_SQL)
    await owner.query(YIDA_RECONCILIATION_GENERATION_UP_SQL)
    await owner.query(readFileSync(path.join(root, 'packages/core-backend/migrations/087_create_integration_stock_prep_project_target.sql'), 'utf8'))
    const example = planner.createYidaProtocolExample()
    const sevenKey: Input = { config: { ...example.config, target: { appType: 'synthetic_owner_app', formUuid: 'synthetic_owner_form' } },
      rowsText: example.text, allocation: { mode: 'original' } }
    const keyTargets = ['project', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode']
    const draft = await slot(sevenKey)
    const planned = compile(sevenKey).plan.rows
    // The legacy record: row 0's form body with the empty-allowed key as null (the planner itself sends '').
    const legacy = { ...planned[0].payload, parentCode: null }
    const filters: unknown[] = []
    const calls = { token: 0, search: 0, form: 0, other: 0 }
    const fetchDouble = async (url: string, init: RequestInit) => {
      // Fixed synthetic implementation; never calls global fetch or opens a socket.
      if (init.method !== 'POST') { calls.other++; throw new Error('SYNTHETIC_UNEXPECTED_METHOD') }
      const pathname = new URL(url).pathname
      if (pathname === '/v1.0/oauth2/accessToken') {
        calls.token++
        return new Response(JSON.stringify({ accessToken: 'synthetic-token', expireIn: 3600 }), { status: 200 })
      }
      if (pathname === '/v1.0/yida/forms/instances/advances/query') {
        calls.search++
        if (held && calls.search === 1) {
          held.gate.enter()
          await held.gate.open
          if (held.failure) return new Response('{}', { status: 500 })
        }
        const body = JSON.parse(String(init.body)) as Row
        filters.push(JSON.parse(String(body.searchCondition)))
        // The abandoned first read must be repeated before advancing.
        const pageNumber = held?.twoPages ? [1, 1, 2][calls.search - 1] : 1
        expect([body.appType, body.formUuid, body.pageNumber]).toEqual(['synthetic_owner_app', 'synthetic_owner_form', pageNumber])
        return new Response(JSON.stringify({ pageNumber, totalCount: held?.twoPages ? 2 : 1,
          data: [{ formInstanceId: 'FINST-synthetic-legacy-' + pageNumber, formUuid: 'synthetic_owner_form', formData: legacy }] }), { status: 200 })
      }
      if (pathname === '/v1.0/yida/forms/instances') {
        calls.form++
        return new Response(JSON.stringify({ result: 'synthetic-instance' }), { status: 201 })
      }
      calls.other++; throw new Error('SYNTHETIC_UNEXPECTED_FETCH')
    }
    const reconciler = createYidaReconciliationPort({ db: first.db, security,
      context: { tenantId: 'synthetic-tenant', workspaceId: null, ownerId: 'synthetic-owner', actorId: 'synthetic-owner' },
      fetch: fetchDouble, readEnablement: () => 'true', readProjectSheetsEnablement: () => undefined, timeoutMs: 10000, sleep: async () => {} })
    return { reconciler, keyTargets, calls, draft, fetchDouble, filters, config: sevenKey.config }
  }

  it('uses the verified selection for this project while delivery is paused and refuses an unverified change', async () => {
    const { reconciler, keyTargets, config, calls, filters } = await reconciliationFixture()
    for (const sql of [YIDA_TARGET_SETTINGS_UP_SQL, YIDA_TARGET_SETTING_CLOSED_REASON_UP_SQL]) {
      await owner.query(sql.replaceAll('public.', ident(schema) + '.'))
    }
    await owner.query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id)
      VALUES ('synthetic-registration', $1, 'DEMO-P1', 'synthetic-sheet', 'synthetic-object')`, [fixed.tenantId])
    const setting = structuredClone(config)
    const project = (setting.fieldCatalog as Row[]).find(field => field.id === 'project')
    if (!project) throw new Error('SYNTHETIC_PROJECT_FIELD_MISSING')
    expect(project.control).toBe('text')
    Object.assign(project, { control: 'select', selection: { mode: 'raw' } })
    await owner.query(`INSERT INTO integration_yida_target_settings
      (tenant_id, owner_id, sheet_id, target_ref, enabled, definition, version)
      SELECT tenant_id, owner_id, 'synthetic-sheet', target_ref, false, $1::jsonb, 1
      FROM integration_yida_approved_target WHERE slot=1`, [JSON.stringify({ config: setting })])
    const count = () => reconciler.step({ commandId: randomUUID(), mode: 'count', projectNo: 'DEMO-P1',
      projectKeyTarget: 'project', expectedKeyTargets: keyTargets })
    expect(await count()).toMatchObject({ status: 'completed', canSend: false })
    expect(filters).toEqual([[{ key: 'project', value: 'DEMO-P1', type: 'ARRAY', operator: 'eq', componentName: 'SelectField' }]])
    await owner.query("UPDATE integration_yida_target_settings SET version=2, closed_reason='FORM_READ_REQUIRED'")
    await rejected(count(), 'YIDA_RECONCILE_CONFLICT')
    expect(calls).toEqual({ token: 1, search: 1, form: 0, other: 0 })
  })

  async function loggedReconciliation(gate?: Latch) {
    const { createYidaReconciliationRuntime } = await import('../../src/integration/yida-reconciliation-runtime')
    const { reconciler, keyTargets, calls } = await reconciliationFixture(gate ? { gate, failure: false, twoPages: true } : undefined)
    await owner.query(readFileSync(path.join(root, 'packages/core-backend/migrations/096_create_integration_yida_initialization.sql'), 'utf8'))
    await owner.query(YIDA_SAVED_CONNECTIONS_UP_SQL)
    await owner.query(YIDA_CONFIG_ACTIONS_UP_SQL)
    await owner.query('INSERT INTO integration_yida_initialization_anchor(slot,command_id,tenant_id,owner_id) VALUES (1,$1,$2,$3)',
      [randomUUID(), fixed.tenantId, fixed.actorId])
    const runtime = createYidaReconciliationRuntime({
      database: { transaction: work => second.database.transaction(async trx => { await trx.query(PIN); return work(trx) }) },
      readEnablement: () => 'true', readMultiTargetEnablement: () => 'true', fetch: async () => { throw new Error('Unexpected fetch') },
    })
    await runtime.createPluginCapability().activate({ createReconciliationPort: () => ({
      step: input => reconciler.step(input as Row), inspect: reconciler.inspect, abandon: reconciler.abandon,
    }) })
    const commandId = randomUUID()
    runtimes.push(runtime)
    const request = { commandId, mode: 'count' as const, projectNo: 'DEMO-P1', projectKeyTarget: 'project',
      expectedKeyTargets: keyTargets, pageSize: 1, pagesPerStep: 1 }
    const log = () => tableRows('integration_yida_config_actions')
    return { runtime, request, log, calls }
  }

  it.each([false, true])('logs both abandonments of a resumed command and deduplicates replays (role mode %s)', async role => {
    const gate = latch()
    const { runtime, request, log, calls } = await loggedReconciliation(gate)
    if (role) await enableMembers()
    const operator = role ? memberA : fixed, other = role ? memberB : fixed
    const { commandId } = request
    const attempt = outcome(runtime.step(operator, request))
    try {
      await reached(gate)
      const actions = await log()
      expect(actions.map(row => row.action).sort()).toEqual(['finish_reconciliation_step', 'start_reconciliation'])
      expect(actions.every(row => row.operator_id === operator.actorId && row.owner_id === fixed.actorId
        && row.command_id === commandId && row.outcome === 'started')).toBe(true)
      expect(await runtime.abandon(other, {})).toMatchObject({ status: 'failed', lastErrorCode: 'ABORTED', commandId })
    } finally { gate.release(); await attempt }
    const resumed = await runtime.step(operator, request)
    expect(resumed).toMatchObject({ status: 'running', nextPageNumber: 2 })
    expect(await runtime.abandon(operator, {})).toMatchObject({ status: 'failed', lastErrorCode: 'ABORTED', commandId })
    await rejected(runtime.abandon(operator, {}), 'YIDA_RECONCILE_NOT_FOUND')
    const abandoned = (await log()).filter(row => row.action === 'abandon_reconciliation')
    expect(abandoned.sort((a, b) => Number(a.result_version) - Number(b.result_version))).toMatchObject(
      [other, operator].map(({ actorId }, i) => ({ operator_id: actorId, target_ref: resumed.targetRef,
        outcome: 'started', command_id: commandId, result_version: i + 1 })))
    const completed = await runtime.step(operator, request)
    expect(completed.status).toBe('completed')
    expect((await runtime.step(other, request)).status).toBe('completed')
    await runtime.inspect(other, { runId: completed.runId })
    expect(await log()).toHaveLength(5)
    expect(calls).toMatchObject({ search: 3, form: 0 })
  })

  it('accepts only identical evidence on conflict, including a replay at the same run revision', async () => {
    const { appendYidaConfigAction } = await import('../../src/integration/yida-config-actions')
    const { request, log } = await loggedReconciliation()
    const targetRef = String((await tableRows(TARGET))[0].target_ref)
    const identity = { tenantId: fixed.tenantId, fixedOwnerId: fixed.actorId, operatorId: fixed.actorId }
    const append = (event: Parameters<typeof appendYidaConfigAction>[2]) =>
      second.database.transaction(trx => appendYidaConfigAction(trx, identity, event))
    const start = { action: 'start_reconciliation', outcome: 'started', targetRef, commandId: request.commandId, resultVersion: 1 } as const
    await append(start)
    await expect(append({ ...start, resultVersion: 2 })).rejects.toThrow('YIDA_CONFIG_ACTION_CONFLICT')
    const stop = { ...start, action: 'abandon_reconciliation', runUpdatedAt: '2026-12-28 09:00:00.000001+00' } as const
    await append(stop)
    await append(stop)
    await append({ ...stop, runUpdatedAt: '2026-12-28 09:00:00.000002+00' })
    expect(await log()).toHaveLength(3)
  })

  it('distinguishes a revoked credential from a missing reconciliation target with role mode off', async () => {
    const { runtime, request, calls, log } = await loggedReconciliation()
    const [target] = await tableRows(TARGET)
    await second.material.revoke({ credentialRef: target.credential_ref, expectedGeneration: 1 })
    await rejected(runtime.step(fixed, request), 'YIDA_RECONCILE_UNAVAILABLE')
    await rejected(runtime.step(fixed, { ...request, targetRef: randomUUID() }), 'YIDA_RECONCILE_NOT_FOUND')
    expect(await log()).toEqual([])
    expect(calls.search).toBe(0)
  })

  it.each(['page', 'failure'])('a late reconciliation %s cannot write or resume after a credential change', async kind => {
    const gate = latch()
    const { reconciler, keyTargets, calls } = await reconciliationFixture({ gate, failure: kind === 'failure' })
    const lib = path.join(root, 'plugins/plugin-integration-core/lib')
    const { createInternalYidaTargetReanchorWriter, createInternalYidaApprovedTargetTransactionReader } =
      await importNative(pathToFileURL(path.join(lib, 'yida-approved-target-store.mjs')).href)
    const { createYidaReconciliationStore } = requireCjs(path.join(lib, 'yida-reconciliation-store.cjs'))
    const store = createYidaReconciliationStore({ db: second.db, context: context() })
    const read = createInternalYidaApprovedTargetTransactionReader({ security, context: context() })
    const write = createInternalYidaTargetReanchorWriter({ security })
    const request = { commandId: randomUUID(), mode: 'register', projectNo: 'DEMO-P1', projectKeyTarget: 'project',
      expectedKeyTargets: keyTargets }
    const pending = outcome(reconciler.step(request))
    try {
      await reached(gate)
      const db = second.db as { transaction<T>(callback: (trx: unknown) => Promise<T>): Promise<T> }
      await db.transaction(async trx => {
        const { target } = await read(trx)
        const targetRef = target.target_ref
        await store.abandonRunningInTransaction(trx, { targetRef, credentialGeneration: target.credential_generation })
        const next = { ...material(), userId: 'synthetic-next-executor' }
        await write({ query: (sql: string, params: unknown[]) => second.client.query(sql, params) },
          { tenantId: context().tenantId, workspaceId: null, fixedOwnerId: context().ownerId, actingUserId: context().ownerId },
          { commandId: randomUUID(), targetRef, credentialRef: target.credential_ref, expectedGeneration: 1, material: next,
            executionIdentity: next.userId, organizationId: 'synthetic-organization' })
      })
    } finally { gate.release() }
    expect(await pending).toEqual({ ok: false, code: 'YIDA_RECONCILE_CONFLICT' })
    await rejected(reconciler.step(request), 'YIDA_RECONCILE_CONFLICT')
    expect(calls).toEqual({ token: 1, search: 1, form: 0, other: 0 })
    expect(await tableRows('integration_yida_reconciliation_runs')).toMatchObject([
      { status: 'failed', last_error_code: 'ABORTED', credential_generation: 1, pages_done: 0 }])
    expect(await tableRows('integration_yida_reconciliation_pages')).toEqual([])
    expect(await tableRows(LEDGER)).toEqual([])
    const fresh = await reconciler.step({ ...request, commandId: randomUUID() })
    expect([fresh.status, fresh.counts.registered]).toEqual(['completed', 1])
    expect((await tableRows(LEDGER))[0].credential_generation).toBe(2)
  })

  // R-71 ⑦.5 RC14 (plan §3.7 layer 2): a legacy record registered by the cut-over reconciliation occupies the
  // 091 create fence for its seven keys, so the full owner send stack never creates it again. The legacy record
  // carries the empty-allowed key (parentCode) as null, the planner folds it to '': the digests must still meet.
  it('R-71 ⑦.5 RC14: a reconciled legacy record blocks the same seven keys at admission with zero form POST; another key still sends', async () => {
    const { reconciler, keyTargets, calls, draft, fetchDouble } = await reconciliationFixture()
    const run = await reconciler.step({ commandId: randomUUID(), mode: 'register', projectNo: 'DEMO-P1', projectKeyTarget: 'project',
      expectedKeyTargets: keyTargets })
    expect([run.status, run.counts.registered, run.counts.key_unmatchable, run.lastErrorCode]).toEqual(['completed', 1, 0, null])
    expect(calls).toEqual({ token: 1, search: 1, form: 0, other: 0 })
    const ledgerRows = async () => (await owner.query(`SELECT status, intent, observed_instance_id, ack_instance_id, source_record_digest,
      creation_identity_digest, business_key_digest FROM ${ident(LEDGER)} ORDER BY status`)).rows as Row[]
    const [reconciled] = await ledgerRows()
    expect([reconciled.status, reconciled.intent, reconciled.observed_instance_id, reconciled.ack_instance_id,
      reconciled.source_record_digest, reconciled.creation_identity_digest])
      .toEqual(['reconciled_existing', 'create', 'FINST-synthetic-legacy-1', null, null, null])
    const members = (await owner.query('SELECT business_key_digest FROM integration_yida_draft_rows WHERE operation_id = $1 ORDER BY ordinal',
      [draft.operationId])).rows as Row[]
    expect(members[0].business_key_digest === reconciled.business_key_digest).toBe(true)
    expect(members[1].business_key_digest === reconciled.business_key_digest).toBe(false)
    // The same seven keys: drafted, approved, then refused at admission. No token, no form POST, no ledger row.
    const grant = await first.authority.approvals.approve({ operationId: draft.operationId, rowKey: draft.rows[0].rowKey,
      confirmationId: 'synthetic-confirmation' })
    const request = { grantId: grant.grantId, submissionId: 'synthetic-submission' }
    const before = await evidence()
    await rejected(first.authority.admitForExecution(request), 'YIDA_SEND_APPROVAL_UNAVAILABLE')
    await rejected(first.port({ fetch: fetchDouble } as FetchDouble).submit(request))
    expect(calls).toEqual({ token: 1, search: 1, form: 0, other: 0 })
    expect(await evidence()).toEqual(before)
    expect((await ledgerRows()).map(row => row.status)).toEqual(['reconciled_existing'])
    const audit = async (event: string) => Number((await owner.query(
      `SELECT count(*)::int AS n FROM ${ident(LEDGER_AUDIT)} WHERE event = $1`, [event])).rows[0].n)
    expect([await audit('reconcile'), await audit('prepare'), await audit('acknowledgement')]).toEqual([1, 0, 0])
    const view = await first.port({ fetch: fetchDouble } as FetchDouble).inspect({ grantId: grant.grantId })
    expect([view.delivery, view.approval.status, view.approval.remainingAttempts]).toEqual([null, 'approved', 1])
    // Another business key (row 1, parentCode set) is not over-blocked: it sends once.
    const other = await first.authority.approvals.approve({ operationId: draft.operationId, rowKey: draft.rows[1].rowKey,
      confirmationId: 'synthetic-confirmation-other' })
    const sent = await first.port({ fetch: fetchDouble } as FetchDouble).submit({ grantId: other.grantId, submissionId: 'synthetic-submission-other' })
    expect([sent.status, sent.reused, sent.externalWriteAttempted]).toEqual(['acknowledged', false, true])
    expect(calls).toEqual({ token: 2, search: 1, form: 1, other: 0 })
    expect((await ledgerRows()).map(row => row.status)).toEqual(['acknowledged', 'reconciled_existing'])
  })

  // Slice YE (external review recommendation 2, 2026-11-08): the host's draft source-verdict seam on the actual authority.
  // The real compiler reaches three of the four kinds (the HTTP real-DB cases in the initialization HTTP file); this pins
  // the mapping of all four — SOURCE_KEY_MISMATCH included, which no public input reaches — and the verdict's strictness.
  it('YE: each frozen { valid: false, code } source verdict is that fixed YIDA_SEND_APPROVAL_SOURCE_* code, a malformed verdict is UNAVAILABLE, nothing is written', async () => {
    await slot()
    let verdict: unknown = Object.freeze({ valid: true })
    const probe = await session(context(), undefined, { validateDraftSource: () => verdict })
    const before = await draftCounts()
    for (const code of ['SOURCE_UNBOUND', 'SOURCE_PROJECT_MISMATCH', 'SOURCE_KEY_MISMATCH', 'SOURCE_KEY_FIELD_MISMATCH', 'SOURCE_OPTION_UNMAPPED',
      'SOURCE_REQUIRED_EMPTY']) {
      verdict = Object.freeze({ valid: false, code })
      await rejected(probe.authority.prepareDraft(liftV3(input())), `YIDA_SEND_APPROVAL_${code}`)
    }
    for (const malformed of [{ valid: false, code: 'SOURCE_UNBOUND' }, Object.freeze({ valid: false, code: 'PLAN' }),
      Object.freeze({ valid: false, code: 'GENERATED_LAYOUT_CONFLICT' }), Object.freeze({ valid: false }),
      Object.freeze({ valid: true, code: 'SOURCE_UNBOUND' }), Object.freeze({ valid: 'true' }), Object.freeze({ valid: false, code: 'SOURCE_UNBOUND', extra: 1 }),
      Promise.resolve(Object.freeze({ valid: true })), new Proxy(Object.freeze({ valid: true }), {}), null]) {
      verdict = malformed
      await rejected(probe.authority.prepareDraft(liftV3(input())), 'YIDA_SEND_APPROVAL_UNAVAILABLE')
    }
    expect(await draftCounts()).toEqual(before)
    // Control: a valid verdict lets the same draft through, and the real verdict of a v3 draft without a generated entry is valid.
    verdict = Object.freeze({ valid: true })
    expect((await probe.authority.prepareDraft(liftV3(input()))).reused).toBe(false)
    expect((await first.authority.prepareDraft(liftV3(input()))).reused).toBe(true)
  })
})
