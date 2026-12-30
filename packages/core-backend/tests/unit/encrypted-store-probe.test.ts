/**
 * #6164 step 1 — the read-only encrypted-store probe (src/security/encrypted-store-probe.ts).
 *
 * Fixtures are sealed by the REAL writers of each store, so a probe that misreads an envelope fails
 * here rather than in production:
 *   - platform `enc:`          encryptStoredSecretValue (security/encrypted-secrets.ts)
 *   - attendance `enc:`        plugin-attendance's own copy (encryptIntegrationSecretValue)
 *   - system_configs           ConfigService SecretManager.encrypt (bare payload, no `enc:`), and the
 *                              `enc:`-prefixed shape DatabaseConfigSource decrypts
 *   - integration credentials  plugin-integration-core credential store: host security service (`enc:`)
 *                              and the legacy `v1:` cipher under the plugin's own key
 *   - YiDa's five durable fields: actual credential/draft/approved-target/send-approval writers,
 *                              real PluginRuntimeSecurityService encryption, memory persistence ports
 * Every secret below is an obvious fake marker; material A / B are fixture strings. The database is a
 * memory-level fake keyed by the catalog's own SQL; it records every statement it receives.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { encryptStoredSecretValue } from '../../src/security/encrypted-secrets'
import ts from 'typescript'

import { SENSITIVE_CREDENTIAL_KEYS } from '../../src/data-adapters/DataSourceManager'
import {
  ENCRYPTED_STORE_CATALOG,
  ENCRYPTED_STORE_COLUMNS_SQL,
  ENCRYPTED_STORE_REENTER_HINT,
  probeEncryptedStores,
  probeEncryptedStoresShared,
  runEncryptedStoreProbeAtStartup,
  type EncryptedStoreCatalogEntry,
  type EncryptedStoreProbeReport,
} from '../../src/security/encrypted-store-probe'
import { PluginRuntimeSecurityService } from '../../src/security/plugin-runtime-security-service'
import { createYidaSendApprovalService, type YidaSendAuthoritySelection } from '../../src/integration/yida-send-approval-service'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { SecretManager } from '../../src/services/ConfigService'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const attendancePlugin = require('../../../../plugins/plugin-attendance/index.cjs')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const credentialStoreModule = require('../../../../plugins/plugin-integration-core/lib/credential-store.cjs')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const yidaCredentialModule = require('../../../../plugins/plugin-integration-core/lib/yida-credential-material-store.cjs')

const MATERIAL_A = { key: 'probe-fixture-material-A-key-0123456789abcdef', salt: 'probe-fixture-material-A-salt-0123456789ab' }
const MATERIAL_B = { key: 'probe-fixture-material-B-key-fedcba9876543210', salt: 'probe-fixture-material-B-salt-ba9876543210' }
const ENV_A = { NODE_ENV: 'test', ENCRYPTION_KEY: MATERIAL_A.key, ENCRYPTION_SALT: MATERIAL_A.salt }
const ENV_B = { NODE_ENV: 'test', ENCRYPTION_KEY: MATERIAL_B.key, ENCRYPTION_SALT: MATERIAL_B.salt }
/** The plugin's own `v1:` key — a fixture, never platform material. */
const V1_FIXTURE_KEY = Buffer.alloc(32, 7)

const M = (name: string) => `MARKER-probe-${name}-7c41e0a9`

type Material = typeof MATERIAL_A
type FixtureRows = Record<string, unknown[] | Error>

/** Run `fn` with process.env carrying `material` (the writers read process.env), then restore. */
async function under<T>(material: Material, fn: () => T | Promise<T>): Promise<T> {
  const saved = { node: process.env.NODE_ENV, key: process.env.ENCRYPTION_KEY, salt: process.env.ENCRYPTION_SALT }
  process.env.NODE_ENV = 'test'
  process.env.ENCRYPTION_KEY = material.key
  process.env.ENCRYPTION_SALT = material.salt
  try {
    return await fn()
  } finally {
    for (const [name, value] of [['NODE_ENV', saved.node], ['ENCRYPTION_KEY', saved.key], ['ENCRYPTION_SALT', saved.salt]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

const sealPlatform = (m: Material, plaintext: string) => under(m, () => encryptStoredSecretValue(plaintext))
const sealAttendance = (m: Material, plaintext: string) =>
  under(m, () => attendancePlugin.__attendanceIntegrationSecretForTests.encryptIntegrationSecretValue(plaintext) as string)
const sealSystemConfigBare = (m: Material, plaintext: string) => under(m, () => new SecretManager().encrypt(plaintext))
const sealIntegrationHost = (m: Material, plaintext: string) =>
  under(m, () => credentialStoreModule.createCredentialStore({ security: new PluginRuntimeSecurityService() }).encrypt(plaintext) as Promise<string>)
const sealIntegrationV1 = (plaintext: string) => credentialStoreModule.__internals.encrypt(plaintext, V1_FIXTURE_KEY) as string

/** A memory-level database keyed by the catalog's SQL. Records every statement. */
/**
 * The live schema the fake database reports through the existence precheck: every catalog table with
 * every column its entries reference (plus an unrelated `id`), unless a test overrides a table —
 * `null` = the table does not exist, an array = exactly those columns.
 */
function fixtureSchema(overrides: Record<string, string[] | null> = {}): Map<string, string[] | null> {
  const schema = new Map<string, string[] | null>()
  for (const entry of ENCRYPTED_STORE_CATALOG) {
    schema.set(entry.store, [...new Set([...(schema.get(entry.store) ?? ['id']), ...entry.columns])])
  }
  for (const [table, columns] of Object.entries(overrides)) schema.set(table, columns)
  return schema
}

/** A memory-level database: answers the existence precheck from a schema, the catalog SQL from rows. */
function fakeDatabase(rowsByField: FixtureRows, schema: Map<string, string[] | null> = fixtureSchema()) {
  const statements: Array<{ sql: string; params: unknown[] | undefined }> = []
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    statements.push({ sql, params })
    if (sql === ENCRYPTED_STORE_COLUMNS_SQL) {
      const columns = schema.get(String(params?.[0])) ?? null
      return { rows: (columns ?? []).map((attname) => ({ attname })) }
    }
    const entry = ENCRYPTED_STORE_CATALOG.find((candidate) => candidate.sql === sql)
    if (!entry) throw new Error('fixture database: unexpected statement')
    // Like PostgreSQL: a SELECT on an absent relation / column is REJECTED (a server-side ERROR).
    const live = schema.get(entry.store) ?? null
    if (live === null) throw sqlError('42P01', 'fixture database: relation does not exist')
    if (entry.columns.some((column) => !live.includes(column))) throw sqlError('42703', 'fixture database: column does not exist')
    const rows = rowsByField[`${entry.store}.${entry.field}`] ?? []
    if (rows instanceof Error) throw rows
    const limit = Number(params?.[0])
    return { rows: rows.slice(0, Number.isFinite(limit) ? limit : rows.length).map((value) => ({ value })) }
  })
  const catalogStatements = () => statements.filter((s) => s.sql !== ENCRYPTED_STORE_COLUMNS_SQL)
  const prechecks = () => statements.filter((s) => s.sql === ENCRYPTED_STORE_COLUMNS_SQL)
  return { query, statements, catalogStatements, prechecks }
}

const CATALOG_TABLES = [...new Set(ENCRYPTED_STORE_CATALOG.map((e) => e.store))]

function sqlError(code: string | undefined, message: string): Error {
  const error = new Error(message)
  if (code !== undefined) (error as Error & { code?: string }).code = code
  return error
}

/** The stable, comparable part of a report: one line per store field. */
function table(report: EncryptedStoreProbeReport) {
  return report.stores.map((s) => [
    `${s.store}.${s.field}`, s.status, s.rows, s.encrypted, s.undecryptable, s.plaintext, s.legacyNotChecked ?? null,
  ])
}

const YIDA_FIELDS = [
  ['integration_yida_credential_materials', 'material_encrypted'],
  ['integration_yida_draft_targets', 'target_encrypted'],
  ['integration_yida_draft_operations', 'snapshot_encrypted'],
  ['integration_yida_approved_target', 'evidence_encrypted'],
  ['integration_yida_target_reanchors', 'evidence_encrypted'],
  ['integration_yida_send_approvals', 'snapshot_encrypted'],
] as const
/** maxRows per YiDa store: the two snapshot stores (largest rows) sample 20, the others 50. */
const yidaCap = (store: string) => store === 'integration_yida_draft_operations' || store === 'integration_yida_send_approvals' ? 20 : 50

const EXPECTED_STORE_FIELDS = [
  'data_sources.config.credentials.password',
  'data_sources.config.credentials.apiKey',
  'data_sources.config.credentials.token',
  'data_sources.config.credentials.bearerToken',
  'directory_integrations.config.appSecret',
  'directory_integrations.config.workNotificationAgentId|agentId',
  'directory_integrations.config.approvalCardLinkSecret',
  'dingtalk_group_destinations.webhook_url',
  'dingtalk_group_destinations.secret',
  'integration_external_systems.credentials_encrypted',
  'attendance_integrations.config.appSecret|appsecret|app_secret',
  'system_configs.value (is_encrypted)',
  `${YIDA_FIELDS[0][0]}.${YIDA_FIELDS[0][1]}`,
  'integration_yida_saved_connections.material_encrypted',
  'integration_yida_setup_drafts.payload_encrypted',
  'integration_yida_target_edit_drafts.payload_encrypted',
  ...YIDA_FIELDS.slice(1).map(([store, field]) => `${store}.${field}`),
  'dingtalk_login_repairs.before_identity',
]

const fixture: { rows: FixtureRows; sealed: string[]; plaintexts: string[] } = { rows: {}, sealed: [], plaintexts: [] }


type YidaFixtureModule = {
  createYidaDraftPlanStore(options: unknown): { createDraft(input: unknown): Promise<{ operationId: string; rows: Array<{ rowKey: string }> }> }
  createYidaApprovedTargetStore(options: unknown): { register(input: unknown): Promise<{ targetRef: string }> }
  createYidaProtocolExample(): { config: unknown; text: string }
  compileYidaStoredDraft(input: unknown): { planDigest: string; rowSpecs: Array<{ businessKeyDigest: string; payloadDigest: string }>; source: unknown; plan: unknown }
}
const importYidaFixture = (specifier: string): Promise<YidaFixtureModule> => import(/* @vite-ignore */ specifier)

/**
 * Actual YiDa writers and real host encryption; only their database/selection ports are synthetic.
 * This captures their five persisted fields in memory, not PostgreSQL transaction or ACL evidence.
 * No runtime owner binding, token client or sender is constructed or invoked.
 */
async function yidaWriterFixtures(): Promise<Record<string, string>> {
  return under(MATERIAL_A, async () => {
    const lib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../plugins/plugin-integration-core/lib')
    const [draftModule, targetModule, planner, compiler] = await Promise.all(
      ['yida-draft-plan-store.mjs', 'yida-approved-target-store.mjs', 'yida-static-plan.mjs', 'yida-draft-compiler.mjs']
        .map((name) => importYidaFixture(pathToFileURL(path.join(lib, name)).href)),
    )
    type Row = Record<string, unknown>
    const state = new Map<string, Row[]>()
    const rows = (table: string) => state.get(table) ?? []
    const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => row[key] === value)
    const find = async (table: string, where: Row) => structuredClone(rows(table).find((row) => matches(row, where)) ?? null)
    const crud = {
      async setTransactionIsolationLevel(level: string) { expect(level).toBe('read committed') },
      selectOne: find,
      selectOneForUpdate: find,
      async select(table: string, { where, orderBy, limit = 1000 }: { where: Row; orderBy?: [string, string]; limit?: number }) {
        const selected = rows(table).filter((row) => matches(row, where))
        if (orderBy) selected.sort((a, b) => Number(a[orderBy[0]]) - Number(b[orderBy[0]]))
        return { rows: structuredClone(selected.slice(0, limit)) }
      },
      async insertOne(table: string, row: Row) {
        state.set(table, [...rows(table), structuredClone(row)])
        return [structuredClone(row)]
      },
      async updateRow(table: string, set: Row, where: Row) {
        const row = rows(table).find((entry) => matches(entry, where))
        if (!row) return []
        Object.assign(row, set)
        return [structuredClone(row)]
      },
    }
    const db = { async transaction<T>(callback: (trx: typeof crud) => Promise<T>) { return callback(crud) } }
    const host = new PluginRuntimeSecurityService()
    const security = {
      async encrypt(text: string) { fixture.plaintexts.push(text); return host.encrypt(text) },
      async decrypt(value: string) { return host.decrypt(value) },
    }
    const context = { tenantId: 'synthetic-probe-tenant', workspaceId: null, ownerId: 'synthetic-probe-owner' }
    const options = { db, security, context }
    const credential = await yidaCredentialModule.createYidaCredentialMaterialStore(options).create({
      material: { appKey: M('yida-app-key'), appSecret: M('yida-app-secret'), systemToken: M('yida-system-token'), userId: M('yida-executor') },
    })
    const example = planner.createYidaProtocolExample()
    const input = { config: example.config, rowsText: example.text, allocation: { mode: 'original' } }
    const draft = await draftModule.createYidaDraftPlanStore(options).createDraft(input)
    const target = await targetModule.createYidaApprovedTargetStore(options).register({
      operationId: draft.operationId, credentialRef: credential.credentialRef, credentialGeneration: credential.credentialGeneration,
      attestation: { kind: 'owner-reviewed-target', reviewRef: M('yida-review'), organizationId: M('yida-organization'), executionIdentity: M('yida-executor') },
    })
    const compiled = compiler.compileYidaStoredDraft(input)
    const selection: YidaSendAuthoritySelection = Object.freeze({
      ...context, operationId: draft.operationId, rowKey: draft.rows[0].rowKey, targetRef: target.targetRef,
      targetRevision: 'evidence-1', planRevision: compiled.planDigest, planDigest: compiled.planDigest,
      credentialRef: credential.credentialRef, credentialGeneration: credential.credentialGeneration,
      businessKeyDigest: compiled.rowSpecs[0].businessKeyDigest, rowPayloadDigest: compiled.rowSpecs[0].payloadDigest,
      config: example.config, selectedRow: JSON.parse(example.text)[0], source: compiled.source, plan: compiled.plan,
      // Pasted rows carry no source binding (design baseline v2.3 §7.2): the selection names the three binding
      // members as null, exactly as the private primitive does for an unbound row.
      sourceRecordDigest: null, creationIdentityDigest: null, sourceBinding: null,
    })
    const instant = 1_700_000_000_000
    // Memory answers to the actual service's SQL shapes; they do not establish live host authority.
    const query: Queryable['query'] = async (sql, params = []) => {
      if (sql.startsWith('SET TRANSACTION')) return { rows: [] }
      if (sql.includes("current_setting('transaction_isolation')")) return { rows: [{ isolation: 'read committed' }] }
      if (sql.includes('pg_current_xact_id')) return { rows: [{ xid: 'synthetic-probe-xid' }] }
      // D21 phase 1 (slice Y5): approve() ensures and holds the actor's subject version row before the live-actor rows.
      if (sql.includes('subject_authorization_versions')) return sql.includes('FOR SHARE') ? { rows: [{ subject_id: context.ownerId, version: '1' }] } : { rows: [] }
      if (sql.includes('FROM user_roles')) return { rows: [{ role_id: 'admin' }] }
      if (sql.includes('FROM users')) return { rows: [{ id: context.ownerId, role: 'admin', is_active: true, activation_status: 'activated', permissions: [] }] }
      if (sql.includes('FROM user_orgs')) return { rows: [{ user_id: context.ownerId, org_id: context.tenantId, is_active: true }] }
      if (/FROM (role_permissions|user_permissions|user_namespace_admissions)\b/.test(sql)) return { rows: [] }
      if (sql.startsWith('SELECT slot, target_ref')) return { rows: structuredClone(rows('integration_yida_approved_target')) }
      if (sql.includes('FROM integration_yida_send_')) return { rows: [] }
      if (sql.startsWith('WITH instant')) return { rows: [{ approved_at_ms: String(instant), expires_at_ms: String(instant + Number(params[0])) }] }
      if (sql.includes('clock_timestamp()')) return { rows: [{ now_ms: String(instant) }] }
      const insert = /^INSERT INTO (integration_yida_send_approvals|integration_yida_send_approval_audit)\s*\(([^)]+)\)/.exec(sql)
      if (insert) {
        const row = Object.fromEntries(insert[2].split(',').map((column, index) => [column.trim(), params[index]]))
        return { rows: await crud.insertOne(insert[1], row) }
      }
      throw new Error('YiDa fixture: unexpected SQL shape')
    }
    const service = createYidaSendApprovalService({
      database: { async transaction<T>(callback: (trx: Queryable) => Promise<T>) { return callback({ query }) } },
      security, context: { actorId: context.ownerId, tenantId: context.tenantId, workspaceId: null },
      primitives: {
        async resolveSelectionInTransaction() { return selection },
        executionPayloadDigest(value, grant) { return crypto.createHash('sha256').update(JSON.stringify({ value, grant })).digest('hex') },
        // Gate 4: the approval service requires the send-budget primitive; this synthetic row is within it.
        sendBudget() { return Object.freeze({ withinBudget: true }) },
        // P1 generated-layout seal: this v2 probe row carries no generated entry, so the real primitive would answer this too.
        async sealGeneratedLayoutInTransaction() { return Object.freeze({ admissible: true, sealed: false }) },
        async prepareInTransaction() { throw new Error('YiDa fixture: no admission or sending') },
      },
    })
    await service.approve({ operationId: draft.operationId, rowKey: draft.rows[0].rowKey, confirmationId: 'synthetic-probe-confirmation' })
    const writerFields = YIDA_FIELDS.filter(([store]) => store !== 'integration_yida_target_reanchors')
    return Object.fromEntries(writerFields.map(([store, field]) => {
      expect(rows(store)).toHaveLength(1)
      const value = rows(store)[0][field]
      expect(typeof value).toBe('string')
      expect(String(value).startsWith('enc:')).toBe(true)
      fixture.sealed.push(value as string)
      return [`${store}.${field}`, value as string]
    }))
  })
}

beforeAll(async () => {
  const p = async (name: string) => {
    fixture.plaintexts.push(M(name))
    const sealed = await sealPlatform(MATERIAL_A, M(name))
    fixture.sealed.push(sealed)
    return sealed
  }
  const webhook = `https://robot.fixture.invalid/send?access_token=${M('robot-token')}`
  fixture.plaintexts.push(webhook, M('robot-token'), M('ies-pw'), M('ies-v1'), M('att-secret'), M('sys-1'), M('sys-2'))
  const sealedWebhook = await sealPlatform(MATERIAL_A, webhook)
  const hostSealed = await sealIntegrationHost(MATERIAL_A, JSON.stringify({ password: M('ies-pw') }))
  const v1Sealed = sealIntegrationV1(M('ies-v1'))
  const attendanceSealed = await sealAttendance(MATERIAL_A, M('att-secret'))
  const sysPrefixed = `enc:${await sealSystemConfigBare(MATERIAL_A, JSON.stringify(M('sys-1')))}`
  const sysBare = await sealSystemConfigBare(MATERIAL_A, JSON.stringify(M('sys-2')))
  const agentSealed = await sealPlatform(MATERIAL_A, '1234567')
  fixture.sealed.push(sealedWebhook, hostSealed, v1Sealed, attendanceSealed, sysPrefixed, sysBare, agentSealed)

  fixture.rows = {
    'data_sources.config.credentials.password': [await p('ds-pw-1'), await p('ds-pw-2'), M('ds-pw-plain')],
    'data_sources.config.credentials.apiKey': [await p('ds-key')],
    'data_sources.config.credentials.token': [],
    'data_sources.config.credentials.bearerToken': [],
    'directory_integrations.config.appSecret': [await p('dir-secret')],
    'directory_integrations.config.workNotificationAgentId|agentId': [agentSealed, '7654321'],
    'directory_integrations.config.approvalCardLinkSecret': [await p('card-link')],
    'dingtalk_group_destinations.webhook_url': [sealedWebhook],
    'dingtalk_group_destinations.secret': [await p('robot-secret'), M('robot-secret-plain')],
    'integration_external_systems.credentials_encrypted': [hostSealed, v1Sealed, M('ies-plain')],
    'attendance_integrations.config.appSecret|appsecret|app_secret': [attendanceSealed],
    // jsonb or text column: an `enc:` reader shape, a bare SecretManager payload, JSON, an object, short text
    'system_configs.value (is_encrypted)': [sysPrefixed, sysBare, '"plain-config-value"', { nested: true }, 'short'],
  }
  const yida = await yidaWriterFixtures()
  for (const [field, value] of Object.entries(yida)) {
    const plain = M(field)
    fixture.plaintexts.push(plain)
    fixture.rows[field] = [value, plain]
  }
  // #7066: the saved-connection store has no plugin writer in this fixture; seed the same pair directly.
  fixture.rows['integration_yida_saved_connections.material_encrypted'] = [await p('yida-connection'), M('yida-connection-plain')]
  fixture.plaintexts.push(M('yida-connection-plain'))
  // #7066 setup drafts: same, seeded directly.
  fixture.rows['integration_yida_setup_drafts.payload_encrypted'] = [await p('yida-setup-draft'), M('yida-setup-draft-plain')]
  fixture.plaintexts.push(M('yida-setup-draft-plain'))
  fixture.rows['integration_yida_target_edit_drafts.payload_encrypted'] = [await p('yida-target-edit'), M('yida-target-edit-plain')]
  fixture.plaintexts.push(M('yida-target-edit-plain'))
  // The private rotation writer requires a caller-owned transaction, exercised in yida-effective-binding-realdb.
  fixture.rows['integration_yida_target_reanchors.evidence_encrypted'] = [await p('yida-reanchor'), M('yida-reanchor-plain')]
  fixture.plaintexts.push(M('yida-reanchor-plain'))
  fixture.plaintexts.push(M('ds-pw-plain'), M('robot-secret-plain'), M('ies-plain'))
}, 60_000)

afterEach(() => {
  vi.restoreAllMocks()
})

const EXPECTED_UNDER_A = [
  ['data_sources.config.credentials.password', 'ok', 3, 2, 0, 1, null],
  ['data_sources.config.credentials.apiKey', 'ok', 1, 1, 0, 0, null],
  ['data_sources.config.credentials.token', 'ok', 0, 0, 0, 0, null],
  ['data_sources.config.credentials.bearerToken', 'ok', 0, 0, 0, 0, null],
  ['directory_integrations.config.appSecret', 'ok', 1, 1, 0, 0, null],
  ['directory_integrations.config.workNotificationAgentId|agentId', 'ok', 2, 1, 0, 1, null],
  ['directory_integrations.config.approvalCardLinkSecret', 'ok', 1, 1, 0, 0, null],
  ['dingtalk_group_destinations.webhook_url', 'ok', 1, 1, 0, 0, null],
  ['dingtalk_group_destinations.secret', 'ok', 2, 1, 0, 1, null],
  ['integration_external_systems.credentials_encrypted', 'ok', 3, 1, 0, 1, 1],
  ['attendance_integrations.config.appSecret|appsecret|app_secret', 'ok', 1, 1, 0, 0, null],
  ['system_configs.value (is_encrypted)', 'ok', 5, 2, 0, 3, null],
  [`${YIDA_FIELDS[0][0]}.${YIDA_FIELDS[0][1]}`, 'ok', 2, 1, 0, 1, null],
  // #7066: no plugin writer seeds this one in the in-memory fixture; the pair is set directly in beforeAll.
  ['integration_yida_saved_connections.material_encrypted', 'ok', 2, 1, 0, 1, null],
  ['integration_yida_setup_drafts.payload_encrypted', 'ok', 2, 1, 0, 1, null],
  ['integration_yida_target_edit_drafts.payload_encrypted', 'ok', 2, 1, 0, 1, null],
  ...YIDA_FIELDS.slice(1).map(([store, field]) => [`${store}.${field}`, 'ok', 2, 1, 0, 1, null]),
  ['dingtalk_login_repairs.before_identity', 'ok', 0, 0, 0, 0, null],
]

describe('probeEncryptedStores: trial decrypt with the current material', () => {
  it('login repair history uses the raw platform envelope and caps trial decryption at twenty rows', async () => {
    const entry = ENCRYPTED_STORE_CATALOG.find(e => e.store === 'dingtalk_login_repairs')!
    expect(entry).toMatchObject({field:'before_identity',scheme:'platform-enc',prefixOn:'raw',columns:['before_identity'],maxRows:20})
    const sealed = (fixture.rows['data_sources.config.credentials.apiKey'] as string[])[0]
    const db = fakeDatabase({'dingtalk_login_repairs.before_identity':Array.from({length:30},()=>sealed)})
    const report = await probeEncryptedStores({query:db.query,env:ENV_A})
    expect(db.catalogStatements().find(s=>s.sql===entry.sql)?.params).toEqual([21])
    expect(report.stores.find(s=>s.store===entry.store)).toMatchObject({status:'ok',rows:20,encrypted:20,undecryptable:0,truncated:true,sampled:20})
  })


  function assertYidaCatalog(catalog: readonly EncryptedStoreCatalogEntry[]) {
    for (const [store, field] of YIDA_FIELDS) {
      expect(catalog.find((entry) => entry.store === store && entry.field === field)).toMatchObject({
        store, field, scheme: 'platform-enc', prefixOn: 'raw', columns: [field], maxRows: yidaCap(store),
        sql: `SELECT ${field} AS value FROM ${store} WHERE ${field} <> '' LIMIT $1`,
      })
    }
  }

  it('the YiDa durable fields have exact raw host-envelope catalog entries and bounded single-column SQL', () => {
    assertYidaCatalog(ENCRYPTED_STORE_CATALOG)
  })

  it('in-memory mutation: removing or retargeting any YiDa catalog entry makes its declaration assertion red', () => {
    for (const [store, field] of YIDA_FIELDS) {
      const removed = ENCRYPTED_STORE_CATALOG.filter((entry) => entry.store !== store)
      expect(() => assertYidaCatalog(removed)).toThrow()
      console.log(`MUTATION YiDa catalog ${store}.${field} removal: RED`)
      for (const override of [
        { scheme: 'integration-credential' as const }, { prefixOn: 'trimmed' as const },
        { columns: ['other_column'] }, { sql: `SELECT ${field} AS value FROM ${store}` },
        { maxRows: undefined }, { maxRows: 10_000 }, { maxRows: yidaCap(store) === 20 ? 50 : 20 },
      ]) {
        const mutated = ENCRYPTED_STORE_CATALOG.map((entry) => entry.store === store ? { ...entry, ...override } : entry)
        expect(() => assertYidaCatalog(mutated)).toThrow()
        console.log(`MUTATION YiDa catalog ${store}.${field} ${Object.keys(override)[0]}: RED`)
      }
    }
  })

  it.each(YIDA_FIELDS)('YiDa %s.%s: raw space and v1 are plaintext buckets, malformed enc is undecryptable, empty values are skipped', async (store, field) => {
    const label = `${store}.${field}`
    const sealed = (fixture.rows[label] as string[])[0]
    const db = fakeDatabase({ [label]: [sealed, ` ${sealed}`, sealIntegrationV1(M('yida-v1')), 'enc:AAAA', null, '', ' \t\n'] })
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    const result = report.stores.find((entry) => entry.store === store && entry.field === field)
    expect(result).toMatchObject({ scheme: 'platform-enc', status: 'ok', rows: 4, encrypted: 2, undecryptable: 1, plaintext: 2 })
    expect(result).not.toHaveProperty('legacyNotChecked')
    // This counts persisted non-enc values; strict YiDa readers reject them, without a plaintext fallback.
    expect(report.totals.legacyNotChecked).toBe(0)
  })
  it('material A opens every value sealed under A: undecryptable 0 in every store, exact counts', async () => {
    const db = fakeDatabase(fixture.rows)
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    expect(report.material).toEqual({ status: 'ok', issues: [] })
    expect(report.decryptChecked).toBe(true)
    expect(table(report)).toEqual(EXPECTED_UNDER_A)
    expect(report.totals).toEqual({ encrypted: 21, undecryptable: 0, plaintext: 16, legacyNotChecked: 1, unreadable: 0, missing: 0 })
  })

  it('material B (the key changed): every encrypted value is undecryptable; plaintext and legacy counts unchanged', async () => {
    const db = fakeDatabase(fixture.rows)
    const report = await probeEncryptedStores({ query: db.query, env: ENV_B })
    expect(table(report)).toEqual(EXPECTED_UNDER_A.map((row) => {
      const copy = [...row]
      copy[4] = row[3] // undecryptable = encrypted
      return copy
    }))
    expect(report.totals).toMatchObject({ encrypted: 21, undecryptable: 21, plaintext: 16, legacyNotChecked: 1 })
  })

  it('mixed material: only the values sealed under the OTHER material count as undecryptable', async () => {
    const underB = await sealPlatform(MATERIAL_B, M('ds-pw-b'))
    const db = fakeDatabase({
      'data_sources.config.credentials.password': [(fixture.rows['data_sources.config.credentials.password'] as string[])[0], underB],
    })
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    expect(report.stores[0]).toMatchObject({ status: 'ok', rows: 2, encrypted: 2, undecryptable: 1, plaintext: 0 })
    expect(report.totals.undecryptable).toBe(1)
  })

  it('system_configs: BOTH SecretManager envelopes are encrypted (bare rotateKey shape and the `enc:` reader shape); JSON / short text / objects are plaintext', async () => {
    const [prefixed, bare] = fixture.rows['system_configs.value (is_encrypted)'] as string[]
    expect(prefixed.startsWith('enc:')).toBe(true)
    expect(bare.startsWith('enc:')).toBe(false)
    for (const [label, rows, expected] of [
      ['bare only', [bare], { encrypted: 1, plaintext: 0 }],
      ['prefixed only', [prefixed], { encrypted: 1, plaintext: 0 }],
      ['JSON, object, short text, digits', ['"plain-config-value"', { nested: true }, 'short', '1234567890123456789012345678901234567890123456789012'], { encrypted: 0, plaintext: 4 }],
    ] as const) {
      const db = fakeDatabase({ 'system_configs.value (is_encrypted)': [...rows] })
      for (const [env, undecryptable] of [[ENV_A, 0], [ENV_B, expected.encrypted]] as const) {
        const report = await probeEncryptedStores({ query: db.query, env })
        const store = report.stores.find((s) => s.store === 'system_configs')
        expect({ label, ...expected, undecryptable, status: 'ok' }).toEqual({
          label, encrypted: store?.encrypted, plaintext: store?.plaintext, undecryptable: store?.undecryptable, status: store?.status,
        })
      }
    }
  })

  it('NULL / empty / whitespace-only values are not stored secrets: counted nowhere, not even in `rows`', async () => {
    const db = fakeDatabase({ 'directory_integrations.config.appSecret': ['   ', null, '', '\t\n'] })
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    expect(report.stores[4]).toMatchObject({ store: 'directory_integrations', field: 'config.appSecret', rows: 0, encrypted: 0, plaintext: 0, undecryptable: 0 })
  })

  it('rows = encrypted + plaintext + legacyNotChecked in every store field', async () => {
    for (const env of [ENV_A, ENV_B]) {
      const report = await probeEncryptedStores({ query: fakeDatabase(fixture.rows).query, env })
      for (const s of report.stores) {
        expect({ field: `${s.store}.${s.field}`, rows: s.rows }).toEqual({
          field: `${s.store}.${s.field}`, rows: s.encrypted + s.plaintext + (s.legacyNotChecked ?? 0),
        })
      }
    }
  })

  it('the `enc:` prefix is tested on the string each store\'s READER tests: raw where the reader is raw, trimmed where it trims', async () => {
    const sealed = (fixture.rows['data_sources.config.credentials.apiKey'] as string[])[0]
    const padded = ` ${sealed} `
    const db = fakeDatabase({
      // DataSourceManager.decryptCredentials / dingtalk destinations / attendance / credential store:
      // isEncryptedSecretValue(raw) — a leading space makes it plaintext to the reader
      'data_sources.config.credentials.password': [padded],
      'dingtalk_group_destinations.secret': [padded],
      'attendance_integrations.config.appSecret|appsecret|app_secret': [padded],
      'integration_external_systems.credentials_encrypted': [padded, ` ${sealIntegrationV1('MARKER-probe-pad-v1')}`],
      'system_configs.value (is_encrypted)': [padded],
      // directory readers normalizeText() first — the reader decrypts it, so it is encrypted here too
      'directory_integrations.config.appSecret': [padded],
      'directory_integrations.config.approvalCardLinkSecret': [padded],
    })
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    const by = Object.fromEntries(report.stores.map((s) => [`${s.store}.${s.field}`, s]))
    for (const field of [
      'data_sources.config.credentials.password',
      'dingtalk_group_destinations.secret',
      'attendance_integrations.config.appSecret|appsecret|app_secret',
      'system_configs.value (is_encrypted)',
    ]) {
      expect({ field, encrypted: by[field].encrypted, plaintext: by[field].plaintext }).toEqual({ field, encrypted: 0, plaintext: 1 })
    }
    expect(by['integration_external_systems.credentials_encrypted']).toMatchObject({ encrypted: 0, plaintext: 2, legacyNotChecked: 0 })
    for (const field of ['directory_integrations.config.appSecret', 'directory_integrations.config.approvalCardLinkSecret']) {
      expect({ field, encrypted: by[field].encrypted, undecryptable: by[field].undecryptable, plaintext: by[field].plaintext })
        .toEqual({ field, encrypted: 1, undecryptable: 0, plaintext: 0 })
    }
    expect(ENCRYPTED_STORE_CATALOG.filter((e) => e.prefixOn === 'trimmed').map((e) => e.store)).toEqual([
      'directory_integrations', 'directory_integrations', 'directory_integrations',
    ])
  })

  it('the data_sources catalog fields are EXACTLY DataSourceManager\'s SENSITIVE_CREDENTIAL_KEYS (a new key needs a catalog entry)', () => {
    const catalogKeys = ENCRYPTED_STORE_CATALOG
      .filter((e) => e.store === 'data_sources')
      .map((e) => /^config\.credentials\.(\w+)$/.exec(e.field)?.[1] ?? `<unparsed ${e.field}>`)
    expect([...catalogKeys].sort()).toEqual([...SENSITIVE_CREDENTIAL_KEYS].sort())
    // ...and each entry's SQL reads exactly its own key.
    for (const entry of ENCRYPTED_STORE_CATALOG.filter((e) => e.store === 'data_sources')) {
      const key = entry.field.slice('config.credentials.'.length)
      expect(entry.sql.match(/config->'credentials'->>'(\w+)'/g)).toEqual([`config->'credentials'->>'${key}'`, `config->'credentials'->>'${key}'`])
    }
  })

  it('the catalog is frozen to the entry: retargeting a statement or a scheme throws (strict mode) and changes nothing', () => {
    expect(Object.isFrozen(ENCRYPTED_STORE_CATALOG)).toBe(true)
    const before = ENCRYPTED_STORE_CATALOG.map((e) => e.sql)
    for (const entry of ENCRYPTED_STORE_CATALOG) {
      expect(Object.isFrozen(entry)).toBe(true)
      expect(() => { (entry as { sql: string }).sql = 'DELETE FROM system_configs' }).toThrow(TypeError)
      expect(() => { (entry as { scheme: string }).scheme = 'platform-enc' }).toThrow(TypeError)
      expect(() => { (entry as { prefixOn: string }).prefixOn = 'trimmed' }).toThrow(TypeError)
    }
    expect(() => { (ENCRYPTED_STORE_CATALOG as EncryptedStoreCatalogEntry[]).push(ENCRYPTED_STORE_CATALOG[0]) }).toThrow(TypeError)
    expect(ENCRYPTED_STORE_CATALOG.map((e) => e.sql)).toEqual(before)
  })

  it('covers EVERY catalog store field, in order, one bounded statement each', async () => {
    const db = fakeDatabase(fixture.rows)
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    expect(report.stores.map((s) => `${s.store}.${s.field}`)).toEqual(EXPECTED_STORE_FIELDS)
    expect(ENCRYPTED_STORE_CATALOG.map((e) => `${e.store}.${e.field}`)).toEqual(EXPECTED_STORE_FIELDS)
    expect(db.catalogStatements().map((s) => s.sql)).toEqual(ENCRYPTED_STORE_CATALOG.map((e) => e.sql))
    // ...after ONE existence precheck per distinct table, all issued before the first catalog SELECT
    expect(db.prechecks().map((s) => s.params)).toEqual(CATALOG_TABLES.map((t) => [t]))
    expect(db.statements.slice(0, CATALOG_TABLES.length).every((s) => s.sql === ENCRYPTED_STORE_COLUMNS_SQL)).toBe(true)
  })

  it('every statement it issues is ONE SELECT — the per-table precheck and the bounded catalog reads — nothing that writes or locks', async () => {
    const db = fakeDatabase(fixture.rows)
    await probeEncryptedStores({ query: db.query, env: ENV_A })
    const forbidden = /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE|LOCK|COPY|CALL|DO|VACUUM|REINDEX|CLUSTER|COMMENT|SET|RESET|BEGIN|COMMIT|NOTIFY|INTO|FOR\s+(NO\s+KEY\s+)?(UPDATE|SHARE)|nextval|setval|pg_advisory\w*)\b/i
    const shapes = [...db.statements.map((s) => s.sql), ...ENCRYPTED_STORE_CATALOG.map((e) => e.sql), ENCRYPTED_STORE_COLUMNS_SQL]
    for (const sql of shapes) {
      expect({ sql, select: /^SELECT\s/.test(sql) }).toEqual({ sql, select: true })
      expect({ sql, forbidden: forbidden.exec(sql)?.[0] ?? null }).toEqual({ sql, forbidden: null })
      expect({ sql, statements: sql.includes(';') }).toEqual({ sql, statements: false })
    }
    // Catalog reads are bounded by LIMIT $1 = rowLimit + 1 (YiDa: maxRows 50, or 20 for the two
    // snapshot stores, + 1); the precheck reads one table's columns, through to_regclass (NULL, not
    // an ERROR, for a missing relation).
    for (const s of db.catalogStatements()) {
      const entry = ENCRYPTED_STORE_CATALOG.find((e) => e.sql === s.sql) as EncryptedStoreCatalogEntry
      const yida = s.sql.includes(' FROM integration_yida_')
      expect({ sql: s.sql, bounded: /\sLIMIT \$1$/.test(s.sql), params: s.params }).toEqual({ sql: s.sql, bounded: true, params: [entry.store === 'dingtalk_login_repairs' ? 21 : yida ? yidaCap(entry.store) + 1 : 10_001] })
    }
    expect(ENCRYPTED_STORE_COLUMNS_SQL).toBe('SELECT attname FROM pg_attribute WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped')
    expect(db.prechecks().every((s) => s.params?.length === 1 && CATALOG_TABLES.includes(String(s.params[0])))).toBe(true)
  })

  it('every catalog entry lists exactly the top-level columns its SELECT references (what the precheck checks)', () => {
    const KEYWORDS = new Set(['select', 'as', 'from', 'where', 'and', 'is', 'null', 'true', 'limit', 'coalesce'])
    for (const entry of ENCRYPTED_STORE_CATALOG) {
      const tokens = entry.sql.replace(/'[^']*'/g, ' ').replace(/\$\d+/g, ' ').toLowerCase().match(/[a-z_]+/g) ?? []
      const referenced = new Set<string>()
      tokens.forEach((token, i) => {
        if (KEYWORDS.has(token) || token === entry.store || tokens[i - 1] === 'as') return
        referenced.add(token)
      })
      expect({ field: `${entry.store}.${entry.field}`, columns: [...entry.columns].sort() })
        .toEqual({ field: `${entry.store}.${entry.field}`, columns: [...referenced].sort() })
    }
  })

  it('bounded read: past rowLimit it counts the first rowLimit rows and says `truncated`', async () => {
    const rows = fixture.rows['data_sources.config.credentials.password'] as string[]
    const db = fakeDatabase({ 'data_sources.config.credentials.password': rows })
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A, rowLimit: 2 })
    expect(db.catalogStatements()[0].params).toEqual([3])
    expect(report.stores[0]).toMatchObject({ rows: 2, encrypted: 2, plaintext: 0, truncated: true, sampled: 2 })
    expect(report.stores[1].truncated).toBeUndefined()
    expect(report.stores[1].sampled).toBeUndefined()
  })

  it('YiDa stores read at most maxRows (50; 20 for draft operations and send approvals): more rows are sampled with LIMIT maxRows + 1 and say `truncated`; other stores keep rowLimit', async () => {
    expect(ENCRYPTED_STORE_CATALOG.filter((e) => e.maxRows !== undefined).map((e) => `${e.store}.${e.field}`))
      .toEqual([`${YIDA_FIELDS[0][0]}.${YIDA_FIELDS[0][1]}`, 'integration_yida_saved_connections.material_encrypted',
        'integration_yida_setup_drafts.payload_encrypted', 'integration_yida_target_edit_drafts.payload_encrypted', ...YIDA_FIELDS.slice(1).map(([store, field]) => `${store}.${field}`), 'dingtalk_login_repairs.before_identity'])
    const many = (label: string) => Array.from({ length: 120 }, () => (fixture.rows[label] as string[])[0])
    const rows: FixtureRows = { 'data_sources.config.credentials.password': many('data_sources.config.credentials.password') }
    for (const [store, field] of YIDA_FIELDS) rows[`${store}.${field}`] = many(`${store}.${field}`)
    const db = fakeDatabase(rows)
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    for (const [store, field] of YIDA_FIELDS) {
      const entry = ENCRYPTED_STORE_CATALOG.find((e) => e.store === store && e.field === field) as EncryptedStoreCatalogEntry
      const cap = yidaCap(store)
      expect({ store, params: db.catalogStatements().filter((s) => s.sql === entry.sql).map((s) => s.params) })
        .toEqual({ store, params: [[cap + 1]] })
      expect(report.stores.find((s) => s.store === store && s.field === field))
        .toMatchObject({ status: 'ok', rows: cap, encrypted: cap, undecryptable: 0, plaintext: 0, truncated: true, sampled: cap })
    }
    expect(report.stores[0]).toMatchObject({ rows: 120, encrypted: 120 })
    expect(report.stores[0].truncated).toBeUndefined()
    // A smaller run rowLimit still wins over the entry's cap.
    const small = fakeDatabase(rows)
    const capped = await probeEncryptedStores({ query: small.query, env: ENV_A, rowLimit: 3 })
    for (const [store, field] of YIDA_FIELDS) {
      expect(capped.stores.find((s) => s.store === store && s.field === field)).toMatchObject({ rows: 3, truncated: true, sampled: 3 })
    }
    expect(small.catalogStatements().map((s) => s.params)).toEqual(ENCRYPTED_STORE_CATALOG.map(() => [4]))
  })
})

describe('probeEncryptedStores: an absent table / column is decided by the precheck — no statement that would ERROR', () => {
  /** A database that records every statement it REJECTS (each one is a server-side ERROR in real life). */
  function recordingRejections(db: ReturnType<typeof fakeDatabase>) {
    const rejected: string[] = []
    const query = async (sql: string, params?: unknown[]) => {
      try {
        return await db.query(sql, params)
      } catch (error) {
        rejected.push(sql)
        throw error
      }
    }
    return { query, rejected }
  }


  it('each YiDa field missing table/column is prechecked without issuing or rejecting its SELECT', async () => {
    for (const [store, field] of YIDA_FIELDS) {
      for (const [columns, status] of [[null, 'table_missing'], [['id'], 'column_missing']] as const) {
        const db = fakeDatabase(fixture.rows, fixtureSchema({ [store]: columns === null ? null : [...columns] }))
        const spy = recordingRejections(db)
        const report = await probeEncryptedStores({ query: spy.query, env: ENV_A })
        expect(report.stores.find((entry) => entry.store === store && entry.field === field)).toMatchObject({
          status, rows: 0, encrypted: 0, undecryptable: 0, plaintext: 0,
        })
        const catalogEntry = ENCRYPTED_STORE_CATALOG.find((entry) => entry.store === store && entry.field === field)!
        expect(db.catalogStatements().map((statement) => statement.sql)).not.toContain(catalogEntry.sql)
        expect(db.prechecks().filter((statement) => statement.params?.[0] === store)).toHaveLength(1)
        expect(spy.rejected).toEqual([])
        expect(report.totals).toMatchObject({ missing: 1, unreadable: 0 })
      }
    }
  })

  it('missing table: table_missing for all its fields, NO catalog SELECT issued for it, nothing rejected', async () => {
    const db = fakeDatabase(fixture.rows, fixtureSchema({ directory_integrations: null, system_configs: null }))
    const spy = recordingRejections(db)
    const report = await probeEncryptedStores({ query: spy.query, env: ENV_A })
    const missing = report.stores.filter((s) => s.status === 'table_missing').map((s) => `${s.store}.${s.field}`)
    expect(missing).toEqual([
      'directory_integrations.config.appSecret',
      'directory_integrations.config.workNotificationAgentId|agentId',
      'directory_integrations.config.approvalCardLinkSecret',
      'system_configs.value (is_encrypted)',
    ])
    for (const s of report.stores.filter((r) => r.status === 'table_missing')) {
      expect(s).toMatchObject({ rows: 0, encrypted: 0, undecryptable: 0, plaintext: 0 })
      expect(s.sqlState).toBeUndefined() // nothing was raised
    }
    const issued = db.catalogStatements().map((s) => s.sql)
    for (const entry of ENCRYPTED_STORE_CATALOG.filter((e) => e.store === 'directory_integrations' || e.store === 'system_configs')) {
      expect(issued).not.toContain(entry.sql)
    }
    expect(issued).toHaveLength(EXPECTED_STORE_FIELDS.length - 4)
    expect(spy.rejected).toEqual([])
    expect(report.totals).toMatchObject({ missing: 4, unreadable: 0 })
  })

  it('missing column: column_missing for the entry that needs it, its SELECT never issued; a sibling field of the same table is still read', async () => {
    const db = fakeDatabase(fixture.rows, fixtureSchema({ dingtalk_group_destinations: ['id', 'webhook_url'] }))
    const spy = recordingRejections(db)
    const report = await probeEncryptedStores({ query: spy.query, env: ENV_A })
    const secret = report.stores.find((s) => s.store === 'dingtalk_group_destinations' && s.field === 'secret')
    const webhook = report.stores.find((s) => s.store === 'dingtalk_group_destinations' && s.field === 'webhook_url')
    expect(secret).toMatchObject({ status: 'column_missing', rows: 0 })
    expect(secret?.sqlState).toBeUndefined()
    expect(webhook).toMatchObject({ status: 'ok', rows: 1, encrypted: 1 })
    const issued = db.catalogStatements().map((s) => s.sql)
    expect(issued).not.toContain(ENCRYPTED_STORE_CATALOG.find((e) => e.field === 'secret')?.sql)
    expect(issued).toContain(ENCRYPTED_STORE_CATALOG.find((e) => e.field === 'webhook_url')?.sql)
    // data_sources needs is_active / deleted_at too, not only config
    const noDeletedAt = fakeDatabase(fixture.rows, fixtureSchema({ data_sources: ['id', 'config', 'is_active'] }))
    const r2 = await probeEncryptedStores({ query: noDeletedAt.query, env: ENV_A })
    expect(r2.stores.slice(0, 4).map((s) => s.status)).toEqual(['column_missing', 'column_missing', 'column_missing', 'column_missing'])
    expect(noDeletedAt.catalogStatements().some((s) => s.sql.includes('FROM data_sources'))).toBe(false)
    expect(spy.rejected).toEqual([])
  })

  it('present table and columns: the SELECT is issued and read', async () => {
    const db = fakeDatabase(fixture.rows)
    const spy = recordingRejections(db)
    const report = await probeEncryptedStores({ query: spy.query, env: ENV_A })
    expect(db.catalogStatements().map((s) => s.sql)).toEqual(ENCRYPTED_STORE_CATALOG.map((e) => e.sql))
    expect(report.stores.every((s) => s.status === 'ok')).toBe(true)
    expect(spy.rejected).toEqual([])
  })

  it('a failing precheck makes that table read_failed (its SQLSTATE, no text) without issuing its SELECTs; other tables are still probed', async () => {
    const db = fakeDatabase(fixture.rows)
    const query = async (sql: string, params?: unknown[]) => {
      if (sql === ENCRYPTED_STORE_COLUMNS_SQL && params?.[0] === 'integration_external_systems') {
        throw Object.assign(new Error('MARKER-permission-text'), { code: '42501' })
      }
      return db.query(sql, params)
    }
    const report = await probeEncryptedStores({ query, env: ENV_A })
    expect(report.stores[9]).toMatchObject({ store: 'integration_external_systems', status: 'read_failed', sqlState: '42501', rows: 0 })
    expect(db.catalogStatements().map((s) => s.sql)).not.toContain(ENCRYPTED_STORE_CATALOG[9].sql)
    expect(table(report).filter((_, i) => i !== 9)).toEqual(EXPECTED_UNDER_A.filter((_, i) => i !== 9))
    expect(JSON.stringify(report)).not.toContain('MARKER')
  })
})

describe('probeEncryptedStoresShared: concurrent on-demand callers share ONE run; nothing is cached', () => {
  it('two concurrent calls run the probe once and get the same report; a later call runs again', async () => {
    const db = fakeDatabase(fixture.rows)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const query = async (sql: string, params?: unknown[]) => {
      await gate
      return db.query(sql, params)
    }
    const makeDeps = vi.fn(() => ({ query, env: ENV_A }))
    const first = probeEncryptedStoresShared(makeDeps)
    const second = probeEncryptedStoresShared(makeDeps)
    expect(second).toBe(first)
    expect(makeDeps).toHaveBeenCalledTimes(1)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(b).toBe(a)
    const oneRun = db.statements.length
    expect(oneRun).toBe(CATALOG_TABLES.length + EXPECTED_STORE_FIELDS.length)

    const later = await probeEncryptedStoresShared(makeDeps)
    expect(makeDeps).toHaveBeenCalledTimes(2)
    expect(later).not.toBe(a)
    expect(db.statements.length).toBe(2 * oneRun)
  })

  it('a makeDeps that throws shares nothing: the throw reaches the caller and the next call starts a run', async () => {
    expect(() => probeEncryptedStoresShared(() => { throw new Error('no pool') })).toThrow('no pool')
    const db = fakeDatabase(fixture.rows)
    const report = await probeEncryptedStoresShared(() => ({ query: db.query, env: ENV_A }))
    expect(report.stores).toHaveLength(EXPECTED_STORE_FIELDS.length)
  })
})

describe('probeEncryptedStores: unreadable stores are classified by SQLSTATE, and never stop the probe', () => {
  it('race fallback: a catalog SELECT that still fails with 42P01 / 42703 after the precheck is table_missing / column_missing, whatever the (localized) message says', async () => {
    const db = fakeDatabase({
      ...fixture.rows,
      'dingtalk_group_destinations.webhook_url': sqlError('42P01', 'MARKER-localized-message-a'),
      'dingtalk_group_destinations.secret': sqlError('42703', 'MARKER-localized-message-b'),
    })
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    expect(report.stores[7]).toEqual({
      store: 'dingtalk_group_destinations', field: 'webhook_url', scheme: 'platform-enc',
      status: 'table_missing', rows: 0, encrypted: 0, undecryptable: 0, plaintext: 0, sqlState: '42P01',
    })
    expect(report.stores[8]).toMatchObject({ status: 'column_missing', sqlState: '42703', rows: 0 })
    expect(report.totals).toMatchObject({ missing: 2, unreadable: 0 })
    expect(JSON.stringify(report)).not.toContain('MARKER-localized-message')
  })

  it('message text is never the classifier: "does not exist" without the SQLSTATE is read_failed, and a SQLSTATE beats the message', async () => {
    const db = fakeDatabase({
      'data_sources.config.credentials.password': sqlError(undefined, 'relation "data_sources" does not exist'),
      'data_sources.config.credentials.apiKey': sqlError('28P01', 'column "config" does not exist'),
    })
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    expect(report.stores[0]).toMatchObject({ status: 'read_failed' })
    expect(report.stores[0].sqlState).toBeUndefined()
    expect(report.stores[1]).toMatchObject({ status: 'read_failed', sqlState: '28P01' })
  })

  it('sqlState is reported only for the exact SQLSTATE shape /^[0-9A-Z]{5}$/', async () => {
    const cases: Array<[unknown, string | undefined]> = [
      ['42P01', '42P01'], ['28P01', '28P01'], ['XX000', 'XX000'],
      ['42p01', undefined], ['42P011', undefined], ['4P01', undefined], ['ECONNRESET', undefined], [42701, undefined], [undefined, undefined],
    ]
    for (const [code, expected] of cases) {
      const error = Object.assign(new Error('relation does not exist'), code === undefined ? {} : { code })
      const report = await probeEncryptedStores({ query: fakeDatabase({ 'data_sources.config.credentials.token': error }).query, env: ENV_A })
      const store = report.stores[2]
      expect({ code, sqlState: store.sqlState }).toEqual({ code, sqlState: expected })
      // Only the exact 42P01 is table_missing — a lowercase look-alike is just unreadable.
      expect({ code, status: store.status }).toEqual({ code, status: expected === '42P01' ? 'table_missing' : 'read_failed' })
    }
  })

  it('a query that throws a non-SQLSTATE error fails THAT store only; every other store is still probed', async () => {
    const db = fakeDatabase({
      ...fixture.rows,
      'directory_integrations.config.appSecret': Object.assign(new Error('MARKER-socket-text'), { code: 'ECONNRESET' }),
    })
    const report = await probeEncryptedStores({ query: db.query, env: ENV_A })
    expect(report.stores[4]).toMatchObject({ store: 'directory_integrations', status: 'read_failed', rows: 0, encrypted: 0 })
    expect(report.stores[4].sqlState).toBeUndefined()
    expect(table(report).filter((_, i) => i !== 4)).toEqual(EXPECTED_UNDER_A.filter((_, i) => i !== 4))
    expect(db.catalogStatements()).toHaveLength(EXPECTED_STORE_FIELDS.length)
    expect(report.totals.unreadable).toBe(1)
    expect(JSON.stringify(report)).not.toContain('MARKER-socket-text')
  })

  it('never throws: a query returning garbage, a throwing clock, a non-object row', async () => {
    const schema = fakeDatabase({})
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === ENCRYPTED_STORE_COLUMNS_SQL) return schema.query(sql, params)
      if (sql.includes('data_sources')) return undefined as never
      if (sql.includes('directory_integrations')) return { rows: 'not-an-array' } as never
      return { rows: [7, null, 'x'] }
    })
    const report = await probeEncryptedStores({ query, env: ENV_A, now: () => { throw new Error('clock') } })
    expect(report.stores.filter((s) => s.status === 'read_failed').map((s) => s.store)).toEqual([
      'data_sources', 'data_sources', 'data_sources', 'data_sources', 'directory_integrations', 'directory_integrations', 'directory_integrations',
    ])
    expect(report.stores.filter((s) => s.status === 'ok')).toHaveLength(EXPECTED_STORE_FIELDS.length - 7)
    expect(typeof report.checkedAt).toBe('string')

    // ...and garbage from the precheck itself: no rows array -> read_failed; rows without a column
    // name -> the required columns are not there -> column_missing.
    const garbagePrecheck = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql !== ENCRYPTED_STORE_COLUMNS_SQL) return { rows: [] }
      return params?.[0] === 'data_sources' ? (undefined as never) : { rows: [7, null, { attname: 42 }] }
    })
    const r2 = await probeEncryptedStores({ query: garbagePrecheck, env: ENV_A })
    expect(r2.stores.map((s) => s.status)).toEqual([
      'read_failed', 'read_failed', 'read_failed', 'read_failed',
      ...Array(EXPECTED_STORE_FIELDS.length - 4).fill('column_missing'),
    ])
  })
})

describe('probeEncryptedStores: material and key derivation', () => {
  it('production with unusable material: material unavailable, ZERO key derivations and ZERO decrypt attempts; values still counted', async () => {
    for (const env of [
      { NODE_ENV: 'production' },
      { NODE_ENV: 'production', ENCRYPTION_KEY: 'default-key-change-in-production', ENCRYPTION_SALT: 'default-salt-change-in-production' },
    ]) {
      const pbkdf2 = vi.spyOn(crypto, 'pbkdf2')
      const pbkdf2Sync = vi.spyOn(crypto, 'pbkdf2Sync')
      const decipher = vi.spyOn(crypto, 'createDecipheriv')
      const db = fakeDatabase(fixture.rows)
      const report = await probeEncryptedStores({ query: db.query, env })
      expect(report.material.status).toBe('unavailable')
      expect(report.material.issues.length).toBe(2)
      expect(report.material.issues.join(' ')).toMatch(/ENCRYPTION_KEY/)
      expect(report.decryptChecked).toBe(false)
      expect(pbkdf2).not.toHaveBeenCalled()
      expect(pbkdf2Sync).not.toHaveBeenCalled()
      expect(decipher).not.toHaveBeenCalled()
      expect(report.totals).toMatchObject({ encrypted: 21, undecryptable: 0, plaintext: 16 })
      vi.restoreAllMocks()
    }
  })

  it('non-production defaults stay usable and are named in `issues` (values-free)', async () => {
    const db = fakeDatabase({})
    const report = await probeEncryptedStores({ query: db.query, env: { NODE_ENV: 'development' } })
    expect(report.material.status).toBe('ok')
    expect(report.material.issues).toEqual(['ENCRYPTION_KEY not configured / not set', 'ENCRYPTION_SALT not configured / not set'])
  })

  it('derives the key ONCE per run (async pbkdf2, never pbkdf2Sync), then one decipher per encrypted value', async () => {
    const pbkdf2 = vi.spyOn(crypto, 'pbkdf2')
    const pbkdf2Sync = vi.spyOn(crypto, 'pbkdf2Sync')
    const decipher = vi.spyOn(crypto, 'createDecipheriv')
    const db = fakeDatabase(fixture.rows)
    const report = await probeEncryptedStores({ query: db.query, env: ENV_B })
    expect(pbkdf2).toHaveBeenCalledTimes(1)
    expect(pbkdf2Sync).not.toHaveBeenCalled()
    expect(decipher).toHaveBeenCalledTimes(report.totals.encrypted)
    expect(report.totals.encrypted).toBe(21)
  })

  it('the async derivation yields the byte-identical key the writers derive synchronously', async () => {
    const pbkdf2Sync = vi.spyOn(crypto, 'pbkdf2Sync')
    const sealed = await sealPlatform(MATERIAL_A, M('identity'))
    fixture.sealed.push(sealed)
    fixture.plaintexts.push(M('identity'))
    const writerKey = pbkdf2Sync.mock.results[0].value as Buffer
    vi.restoreAllMocks()
    const original = crypto.pbkdf2
    let probeKey: Buffer | undefined
    vi.spyOn(crypto, 'pbkdf2').mockImplementation(((...args: unknown[]) => {
      const callback = args[5] as (error: Error | null, key: Buffer) => void
      return (original as (...a: unknown[]) => void)(...args.slice(0, 5), (error: Error | null, key: Buffer) => {
        probeKey = key
        callback(error, key)
      })
    }) as never)
    const report = await probeEncryptedStores({ query: fakeDatabase({ 'data_sources.config.credentials.apiKey': [sealed] }).query, env: ENV_A })
    expect(report.stores[1]).toMatchObject({ encrypted: 1, undecryptable: 0 })
    expect(probeKey?.equals(writerKey)).toBe(true)
  })
})

describe('values-free: nothing secret leaves the probe', () => {
  function forbiddenFragments(): string[] {
    const derive = (m: Material) => crypto.pbkdf2Sync(m.key, Buffer.from(m.salt), 100_000, 32, 'sha256')
    const keys = [derive(MATERIAL_A), derive(MATERIAL_B)]
    return [
      'MARKER',
      ...fixture.plaintexts,
      ...fixture.sealed,
      // any recognisable slice of a ciphertext payload
      ...fixture.sealed.map((s) => s.replace(/^(enc:|v1:)/, '').slice(0, 16)),
      MATERIAL_A.key, MATERIAL_A.salt, MATERIAL_B.key, MATERIAL_B.salt,
      ...keys.flatMap((k) => [k.toString('hex'), k.toString('base64'), k.toString('hex').slice(0, 16)]),
    ]
  }

  it('the serialized report (under A and under B) carries no plaintext, ciphertext, material or derived key', async () => {
    const fragments = forbiddenFragments()
    for (const env of [ENV_A, ENV_B]) {
      const report = await probeEncryptedStores({ query: fakeDatabase(fixture.rows).query, env })
      const serialized = JSON.stringify(report)
      for (const fragment of fragments) expect({ fragment, leaked: serialized.includes(fragment) }).toEqual({ fragment, leaked: false })
    }
  })

  it('the startup log lines (summary + per-store warnings) carry none of them either', async () => {
    const lines: string[] = []
    const logger = {
      info: vi.fn((message: string, meta?: unknown) => { lines.push(message, JSON.stringify(meta ?? null)) }),
      warn: vi.fn((message: string, meta?: unknown) => { lines.push(message, JSON.stringify(meta ?? null)) }),
    }
    await runEncryptedStoreProbeAtStartup({ resolvePool: () => fakeDatabase(fixture.rows), env: ENV_B, logger })
    expect(logger.warn).toHaveBeenCalled()
    const serialized = lines.join('\n')
    for (const fragment of forbiddenFragments()) expect({ fragment, leaked: serialized.includes(fragment) }).toEqual({ fragment, leaked: false })
  })
})

describe('runEncryptedStoreProbeAtStartup: one summary, one warning per broken store field, never throws', () => {
  const captureLogger = () => ({ info: vi.fn(), warn: vi.fn() })

  it('key changed: one info summary + one warn per store field with undecryptable values, each with the fixed re-enter hint', async () => {
    const logger = captureLogger()
    const report = await runEncryptedStoreProbeAtStartup({ resolvePool: () => fakeDatabase(fixture.rows), env: ENV_B, logger })
    expect(report?.totals.undecryptable).toBe(21)
    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(logger.info.mock.calls[0][0]).toMatch(/^Encrypted store probe: 21 encrypted value\(s\) across 22 store field\(s\); 21 undecryptable/)
    const broken = EXPECTED_UNDER_A.filter((row) => (row[3] as number) > 0).map((row) => row[0])
    expect(logger.warn).toHaveBeenCalledTimes(broken.length)
    expect(logger.warn.mock.calls.map((call) => `${call[1].store}.${call[1].field}`)).toEqual(broken)
    for (const [message, meta] of logger.warn.mock.calls) {
      expect(message).toContain(ENCRYPTED_STORE_REENTER_HINT)
      // Nothing was truncated here, so no warning claims a sample.
      expect(message).not.toContain('Checked a sample')
      expect(meta).toEqual({ store: expect.any(String), field: expect.any(String), encrypted: expect.any(Number), undecryptable: expect.any(Number) })
      expect(meta.undecryptable).toBeGreaterThan(0)
    }
  })

  it('a truncated store field warns that only an unordered sample of N rows was checked (a count, never a value)', async () => {
    const logger = captureLogger()
    const label = 'integration_yida_send_approvals.snapshot_encrypted'
    const rows: FixtureRows = { [label]: Array.from({ length: 30 }, () => (fixture.rows[label] as string[])[0]) }
    await runEncryptedStoreProbeAtStartup({ resolvePool: () => fakeDatabase(rows), env: ENV_B, logger })
    expect(logger.warn).toHaveBeenCalledTimes(1)
    const [message, meta] = logger.warn.mock.calls[0]
    expect(message).toBe(`Encrypted store probe: ${label} has 20 of 20 encrypted value(s) the current material cannot decrypt. ` +
      `Checked a sample of 20 row(s) (unordered LIMIT); other rows were not checked. ${ENCRYPTED_STORE_REENTER_HINT}`)
    expect(meta).toEqual({ store: 'integration_yida_send_approvals', field: 'snapshot_encrypted', encrypted: 20, undecryptable: 20 })
  })

  it('material intact: the info summary only, no warning', async () => {
    const logger = captureLogger()
    await runEncryptedStoreProbeAtStartup({ resolvePool: () => fakeDatabase(fixture.rows), env: ENV_A, logger })
    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('material unavailable: the summary says nothing was trial-decrypted and one warning names the issues', async () => {
    const logger = captureLogger()
    await runEncryptedStoreProbeAtStartup({ resolvePool: () => fakeDatabase(fixture.rows), env: { NODE_ENV: 'production' }, logger })
    expect(logger.info.mock.calls[0][0]).toContain('not trial-decrypted (encryption material unavailable)')
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn.mock.calls[0][1]).toEqual({ issues: ['ENCRYPTION_KEY not configured / not set', 'ENCRYPTION_SALT not configured / not set'] })
  })

  it('no database pool: skipped quietly (no query, no log line)', async () => {
    for (const resolvePool of [() => null, () => undefined, () => ({}) as never]) {
      const logger = captureLogger()
      await expect(runEncryptedStoreProbeAtStartup({ resolvePool, env: ENV_A, logger })).resolves.toBeNull()
      expect(logger.info).not.toHaveBeenCalled()
      expect(logger.warn).not.toHaveBeenCalled()
    }
  })

  it('swallows every error: a throwing pool resolver, a throwing logger, a throwing fallback warn', async () => {
    const throwingResolver = captureLogger()
    await expect(runEncryptedStoreProbeAtStartup({
      resolvePool: () => { throw new Error('MARKER-pool-unavailable') },
      env: ENV_A,
      logger: throwingResolver,
    })).resolves.toBeNull()
    expect(throwingResolver.warn).toHaveBeenCalledWith('Encrypted store probe could not run; startup continues without it.')

    const throwingInfo = { info: vi.fn(() => { throw new Error('log sink down') }), warn: vi.fn() }
    await expect(runEncryptedStoreProbeAtStartup({ resolvePool: () => fakeDatabase(fixture.rows), env: ENV_A, logger: throwingInfo })).resolves.toBeNull()
    expect(throwingInfo.warn).toHaveBeenCalledTimes(1)

    const throwingEverything = { info: vi.fn(() => { throw new Error('a') }), warn: vi.fn(() => { throw new Error('b') }) }
    await expect(runEncryptedStoreProbeAtStartup({ resolvePool: () => fakeDatabase(fixture.rows), env: ENV_B, logger: throwingEverything })).resolves.toBeNull()
  })

  it('every query failing (database down) still resolves: one summary, and ONE values-free warn naming the unreadable store fields', async () => {
    const logger = captureLogger()
    const pool = { query: vi.fn(async () => { throw Object.assign(new Error('MARKER-down 203.0.113.9:5432'), { code: 'ECONNREFUSED' }) }) }
    const report = await runEncryptedStoreProbeAtStartup({ resolvePool: () => pool, env: ENV_A, logger })
    expect(report?.totals.unreadable).toBe(EXPECTED_STORE_FIELDS.length)
    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(logger.info.mock.calls[0][0]).toContain(`${EXPECTED_STORE_FIELDS.length} store field(s) unreadable`)
    expect(logger.warn).toHaveBeenCalledTimes(1)
    const [message, meta] = logger.warn.mock.calls[0]
    expect(message).toBe(`Encrypted store probe: ${EXPECTED_STORE_FIELDS.length} store field(s) could not be read, so their values were not checked: ${EXPECTED_STORE_FIELDS.join(', ')}.`)
    expect(meta).toEqual({
      unreadable: EXPECTED_STORE_FIELDS.length,
      stores: ENCRYPTED_STORE_CATALOG.map((e) => ({ store: e.store, field: e.field, sqlState: null })),
    })
    const serialized = JSON.stringify(logger.warn.mock.calls) + JSON.stringify(logger.info.mock.calls)
    for (const fragment of ['MARKER', '203.0.113.9', '5432', 'ECONNREFUSED']) expect(serialized).not.toContain(fragment)
  })

  it('a missing table / column is not a warning; one unreadable store field is, next to the per-store undecryptable warns', async () => {
    const logger = captureLogger()
    const db = fakeDatabase({
      ...fixture.rows,
      'system_configs.value (is_encrypted)': sqlError('42P01', 'relation missing'),
      'dingtalk_group_destinations.secret': sqlError('42501', 'MARKER-permission-text'),
    })
    await runEncryptedStoreProbeAtStartup({ resolvePool: () => db, env: ENV_B, logger })
    const unreadableWarns = logger.warn.mock.calls.filter(([message]) => String(message).includes('could not be read'))
    expect(unreadableWarns).toEqual([[
      'Encrypted store probe: 1 store field(s) could not be read, so their values were not checked: dingtalk_group_destinations.secret.',
      { unreadable: 1, stores: [{ store: 'dingtalk_group_destinations', field: 'secret', sqlState: '42501' }] },
    ]])
    const undecryptableWarns = logger.warn.mock.calls.filter(([message]) => String(message).includes(ENCRYPTED_STORE_REENTER_HINT))
    expect(undecryptableWarns).toHaveLength(EXPECTED_UNDER_A.filter((row) => Number(row[3]) > 0).length - 2)
    expect(logger.warn).toHaveBeenCalledTimes(undecryptableWarns.length + 1)
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('MARKER')
  })
})

describe('startup wiring in src/index.ts', () => {
  it('ONE call site, fire-and-forget: `void import(...)` with a .catch — never awaited, so it cannot block or fail startup', () => {
    const indexSource = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/index.ts'),
      'utf8',
    )
    expect(indexSource.split('encrypted-store-probe')).toHaveLength(2)
    const statement = /(\S+)\s+import\('\.\/security\/encrypted-store-probe'\)([\s\S]*?)\r?\n\r?\n/.exec(indexSource)
    expect(statement?.[1]).toBe('void')
    expect(statement?.[2]).toContain('runEncryptedStoreProbeAtStartup({ resolvePool: () => poolManager.get() })')
    expect(statement?.[2]).toMatch(/\.catch\(/)
    expect(indexSource).not.toMatch(/await\s+import\('\.\/security\/encrypted-store-probe'\)/)
  })

  /**
   * The index.ts statement itself, executed: its text is cut out of src/index.ts, the dynamic import is
   * replaced by an injected loader, and it runs with `this.logger` / `poolManager` doubles. Whatever
   * fails — the module load, the hook, AND the logger inside the .catch — the promise it leaves behind
   * must resolve, never reject (a rejection there is an unhandled rejection in the server process).
   */
  function runIndexStatement(load: () => Promise<unknown>, warn: (message: string) => void, pool: unknown): Promise<unknown> {
    const indexSource = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/index.ts'), 'utf8')
    const statement = /void\s+import\('\.\/security\/encrypted-store-probe'\)([\s\S]*?)\r?\n\r?\n/.exec(indexSource)
    expect(statement).not.toBeNull()
    const js = ts.transpile(`const __statement = __load()${statement![1]}`, { target: ts.ScriptTarget.ES2020 })
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const run = new Function('__load', 'poolManager', `${js}\nreturn __statement`) as (this: unknown, ...args: unknown[]) => Promise<unknown>
    return run.call({ logger: { warn } }, load, { get: () => pool })
  }

  it('the statement never rejects: module load failing, hook throwing, and the logger throwing inside the .catch', async () => {
    const throwingWarn = vi.fn(() => { throw new Error('log sink down') })
    await expect(runIndexStatement(() => Promise.reject(new Error('module load failed')), throwingWarn, null)).resolves.toBeUndefined()
    expect(throwingWarn).toHaveBeenCalledTimes(1)
    const hookThrows = async () => ({ runEncryptedStoreProbeAtStartup: () => { throw new Error('hook threw') } })
    await expect(runIndexStatement(hookThrows, throwingWarn, null)).resolves.toBeUndefined()
    expect(throwingWarn).toHaveBeenCalledTimes(2)
  })

  it('the statement wires the real hook to poolManager.get()', async () => {
    const warn = vi.fn()
    const db = fakeDatabase(fixture.rows)
    const real = () => import('../../src/security/encrypted-store-probe')
    const env = { ...process.env }
    try {
      Object.assign(process.env, ENV_A)
      const report = (await runIndexStatement(real, warn, db)) as EncryptedStoreProbeReport
      expect(report.stores).toHaveLength(EXPECTED_STORE_FIELDS.length)
      expect(db.catalogStatements()).toHaveLength(EXPECTED_STORE_FIELDS.length)
    } finally {
      for (const key of ['NODE_ENV', 'ENCRYPTION_KEY', 'ENCRYPTION_SALT']) {
        if (env[key] === undefined) delete process.env[key]
        else process.env[key] = env[key]
      }
    }
    expect(warn).not.toHaveBeenCalled()
  })
})
