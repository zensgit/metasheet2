/**
 * AOI-13 (attendance org isolation) — the mirror read fence changes NOTHING while it does not apply.
 *
 * The host reads a sheet's authority through five functions: the listing filter, the request-keyed resolver, the
 * readable-id resolver, the user-keyed resolver and the transaction-bound resolver (`FENCED_GATES` below names
 * the ones that carry the fence). This file records, for each of the five, the RESULT and the ordered STATEMENT
 * LIST (collapsed text plus parameters) they produce for a client-id sheet and for a derived-shape sheet that no
 * plugin registered, for an admin, a reader, a writer, an identity with no code and a sheet-scoped member, with
 * and without an organization on the access — and compares them, as canonical JSON, with
 * tests/fixtures/attendance-mirror-fence-off-byte-identity.json.
 *
 * PROVENANCE. The fixture was captured on the claim commit of this slice, whose tree equals main
 * 1a79398632d512848a5de49ebd7591912813848f, BEFORE any file under packages/core-backend/src was edited
 * (`git diff --stat <base> HEAD -- packages/core-backend/src` was empty). This file imports nothing the slice
 * adds, so it ran there unchanged:
 *   AOI13_CAPTURE_BASELINE=<path> vitest run tests/unit/attendance-mirror-fence-off-byte-identity.test.ts
 * (the variable makes the run write the observed set instead of comparing). The sha256 of the fixture is in
 * the commit message that added it.
 *
 * RE-CAPTURE 2026-12-19, merging main 58a61a2208eb6720fb2062c152b68ab7a5dfdde5: the gate fixture was captured
 * again the same way, with packages/core-backend/src set to that main's tree (no file of this slice under src).
 * As a control, the same capture on the previous main 603aa74a161bea00a786ac4afa200b8c20f63e3d reproduced the
 * old fixture byte for byte. #7313 made the listing filter (gate 1) return a filtered copy of its input for
 * every access, so the 16 gate-1 cases that used to hand back the same array (the admin cases and the empty
 * input) now record `sameArray: false`. No other entry changed, no statement changed, and the runs API capture
 * came out byte-identical. The sha256 of the new fixture is in the commit message that replaced it.
 *
 * RE-CAPTURE 2026-12-23, iPaaS S4-d: only the runs API fixture. The run listing leaves out one more kind of row
 * (`triggered_by = 'steps_preview'`), so its statement carries one more parameter; the gate capture came out
 * byte-identical and nothing else in the runs API capture changed.
 *
 *   C1  enforcement switch off, in every spelling that is not the exact literal: equal to the capture.
 *   C2  switch on, client-id sheet: equal to the capture (no statement is added for an id that cannot be a
 *       host-derived sheet).
 *   C3  switch on, derived-shape sheet without a registry row of the attendance plugin: the same results, and
 *       exactly ONE more statement per call of a fenced gate — the registry read, asked only about the
 *       derived-shape ids. A gate that carries no fence adds none.
 *
 * Mock query, no database. Route-level identity is not captured here: this slice edits no route file.
 *
 * AOI-15 adds section A at the end (the formula taint check and the AI bulk-job routes), with its own capture.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { ResolvedRequestAccess } from '../../src/multitable/access'
import { usePinnedServer } from '../utils/pinned-server'

const rbacState = vi.hoisted(() => ({ admin: {} as Record<string, boolean>, perms: {} as Record<string, string[]> }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: vi.fn(async (userId: string) => rbacState.admin[userId] === true),
  userHasPermission: vi.fn(async () => false),
  listUserPermissions: vi.fn(async (userId: string) => rbacState.perms[userId] ?? []),
  invalidateUserPerms: vi.fn(),
  getPermCacheStatus: vi.fn(),
}))

/**
 * Route level (the R cases at the end): every statement channel of the automation runs API lands in ONE ordered
 * list — the Kysely singleton (log, job and suspension services; the service's own reads, `dbClient` included,
 * because the service is built on that same instance), the service's raw query function, and the main pool of
 * `poolManager`. The gate cases above use none of the three.
 */
const routeState = vi.hoisted(() => ({
  statements: [] as Array<{ channel: string; sql: string; params: unknown[] }>,
  answer: (_channel: string, _sql: string, _params: unknown[]): unknown[] => [],
}))
vi.mock('../../src/db/db', async () => {
  const kysely = await import('kysely')
  const connection = {
    async executeQuery(compiled: { sql: string; parameters: readonly unknown[] }) {
      const params = [...compiled.parameters]
      routeState.statements.push({
        channel: 'kysely',
        sql: compiled.sql.replace(/\s+/g, ' ').trim(),
        params: JSON.parse(JSON.stringify(params)) as unknown[],
      })
      return { rows: routeState.answer('kysely', compiled.sql, params) }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncIterableIterator<never> {
      throw new Error('streamQuery is not used by the runs API')
    },
  }
  const driver = {
    async init() {},
    async acquireConnection() { return connection },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  return {
    db: new kysely.Kysely({
      dialect: {
        createAdapter: () => new kysely.PostgresAdapter(),
        createDriver: () => driver as never,
        createIntrospector: (instance: unknown) => new kysely.PostgresIntrospector(instance as never),
        createQueryCompiler: () => new kysely.PostgresQueryCompiler(),
      },
    }),
  }
})
vi.mock('../../src/integration/db/connection-pool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integration/db/connection-pool')>()
  const query = async (sql: string, params: unknown[] = []) => {
    routeState.statements.push({
      channel: 'pool',
      sql: sql.replace(/\s+/g, ' ').trim(),
      params: JSON.parse(JSON.stringify(params)) as unknown[],
    })
    const rows = routeState.answer('pool', sql, params)
    return { rows, rowCount: rows.length }
  }
  // Only `query` is recorded; everything else (the internal pg pool that db/pg.ts takes at import, never
  // connected here) stays the real object.
  const delegate = <T extends object>(target: T, override: Record<PropertyKey, unknown>): T => new Proxy(target, {
    get(object, property) {
      if (Object.prototype.hasOwnProperty.call(override, property)) return override[property]
      const value = Reflect.get(object, property, object)
      return typeof value === 'function' ? value.bind(object) : value
    },
  })
  const pool = delegate(actual.poolManager.get(), { query })
  return { ...actual, poolManager: delegate(actual.poolManager, { get: () => pool }) }
})
// The runs API sits behind requireAdminRole(); the guard is not under test here (it is unchanged), so it passes
// through, and a stub middleware supplies the admin session the routes read.
vi.mock('../../src/guards/audit-integration', () => ({
  requireAdminRole: vi.fn(() => (_req: unknown, _res: unknown, next: () => void) => next()),
}))

const SWITCH = 'ATTENDANCE_SESSION_ORG_ENFORCE_V1'
const CAPTURE_TARGET = process.env.AOI13_CAPTURE_BASELINE
const BASELINE_PATH = join(__dirname, '..', 'fixtures', 'attendance-mirror-fence-off-byte-identity.json')

const BASE_ID = 'base_aoi13_identity'
const PLAIN = 'sht_aoi13_identity_plain'
/** A host-derived id (`sheet_` + 24 hex) that no plugin registered. Synthetic. */
const DERIVED = 'sheet_0123456789abcdef01234567'
const ORG = 'org-aoi13-identity'
const REGISTRY_TABLE = 'plugin_multitable_object_registry'
const MIRROR_PLUGIN = 'plugin-attendance'
/** The gates that carry the fence (the prefix of a case key). Any other gate must equal the capture in C3 as well. */
const FENCED_GATES: ReadonlySet<string> = new Set(['gate1', 'gate2', 'gate3', 'gate4', 'gate6', 'gate6-target'])
const ALL_GATES = ['gate1', 'gate2', 'gate3', 'gate4', 'gate6', 'gate6-target']
const gateOf = (caseKey: string) => caseKey.slice(0, caseKey.indexOf(':'))

const USERS = {
  admin: { id: 'u_aoi13_admin', admin: true, perms: [] as string[] },
  reader: { id: 'u_aoi13_reader', admin: false, perms: ['multitable:read'] },
  writer: { id: 'u_aoi13_writer', admin: false, perms: ['multitable:read', 'multitable:write', 'multitable:share'] },
  nocode: { id: 'u_aoi13_nocode', admin: false, perms: [] as string[] },
  // No global code; a user-subject spreadsheet:read row on both sheets (the sheet-grant path of gates 1 and 3).
  member: { id: 'u_aoi13_member', admin: false, perms: [] as string[] },
} as const
type UserKey = keyof typeof USERS

type Statement = { sql: string; params: unknown[] }
type Observation = { result: unknown; statements: Statement[] }

const collapse = (sql: string) => sql.replace(/\s+/g, ' ').trim()
const known = (id: unknown) => id === PLAIN || id === DERIVED
const rows = (list: unknown[]) => ({ rows: list, rowCount: list.length })

let recorded: Statement[] = []

function answer(sql: string, params: unknown[]): { rows: unknown[]; rowCount: number } {
  if (sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') {
    return rows(known(params[0]) ? [{ deleted_at: null }] : [])
  }
  if (sql.includes('FROM spreadsheet_permissions sp') && sql.includes('sp.sheet_id = ANY($2::text[])')) {
    const ids = ((params[1] as string[]) ?? []).filter(known)
    return rows(params[0] === USERS.member.id
      ? ids.map((sheetId) => ({ sheet_id: sheetId, perm_code: 'spreadsheet:read', subject_type: 'user' }))
      : [])
  }
  // The transaction-bound resolver reads the admin role and the codes through the query it was given.
  if (sql === 'SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = $2 LIMIT 1') {
    return rows(rbacState.admin[String(params[0])] === true && params[1] === 'admin' ? [{ present: 1 }] : [])
  }
  if (sql.startsWith('SELECT DISTINCT permission_code AS code FROM (')) {
    return rows((rbacState.perms[String(params[0])] ?? []).map((code) => ({ code })))
  }
  if (sql === 'SELECT id, base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
    return rows(known(params[0]) ? [{ id: params[0], base_id: BASE_ID }] : [])
  }
  if (sql === 'SELECT owner_id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL') {
    return rows(params[0] === BASE_ID ? [{ owner_id: null }] : [])
  }
  // Everything else answers "no row": no approval projection, no host stamp, no registry row of any plugin.
  return rows([])
}

async function query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
  const text = collapse(sql)
  recorded.push({ sql: text, params: JSON.parse(JSON.stringify(params)) as unknown[] })
  return answer(text, params)
}

let permissionService: typeof import('../../src/multitable/permission-service')
let sheetCapabilities: typeof import('../../src/multitable/sheet-capabilities')
let txnAuth: typeof import('../../src/services/approval-record-link-txn-auth')

/** Canonical JSON: object keys sorted, so the comparison is about content and key presence, not insertion order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = canonical((value as Record<string, unknown>)[key])
    return out
  }
  return value
}

type SheetChoice = 'plain' | 'derived' | 'both' | 'empty'
const SHEET_IDS: Record<SheetChoice, string[]> = { plain: [PLAIN], derived: [DERIVED], both: [PLAIN, DERIVED], empty: [] }
type Case = { key: string; sheets: SheetChoice; run: () => Promise<unknown> }

function buildCases(): Case[] {
  const cases: Case[] = []
  for (const userKey of Object.keys(USERS) as UserKey[]) {
    const user = USERS[userKey]
    for (const withOrg of [false, true]) {
      const tag = `${userKey}:${withOrg ? 'org' : 'no-org'}`
      const access = () => ({
        userId: user.id,
        permissions: [...user.perms],
        isAdminRole: user.admin,
        ...(withOrg ? { authenticatedTenantId: ORG } : {}),
      })
      for (const sheets of ['plain', 'derived', 'both', 'empty'] as const) {
        cases.push({
          key: `gate1:${tag}:${sheets}`,
          sheets,
          run: async () => {
            const input = SHEET_IDS[sheets].map((id) => ({ id }))
            const output = await permissionService.filterReadableSheetRowsForAccess(query as never, input, access())
            return { rows: output, sameArray: output === input }
          },
        })
        cases.push({
          key: `gate3:${tag}:${sheets}`,
          sheets,
          run: async () => {
            const readable = await permissionService.resolveReadableSheetIds(undefined, query as never, SHEET_IDS[sheets], access())
            return [...readable].sort()
          },
        })
      }
      for (const sheets of ['plain', 'derived'] as const) {
        const sheetId = SHEET_IDS[sheets][0]
        cases.push({
          key: `gate2:${tag}:${sheets}`,
          sheets,
          run: () => permissionService.resolveSheetCapabilitiesForAccess(query as never, sheetId, access()),
        })
        cases.push({
          key: `gate4:${tag}:${sheets}`,
          sheets,
          run: () => (withOrg
            ? sheetCapabilities.resolveSheetCapabilitiesForUser(query as never, sheetId, user.id, ORG)
            : sheetCapabilities.resolveSheetCapabilitiesForUser(query as never, sheetId, user.id)),
        })
      }
    }
    // The transaction-bound resolver takes no organization: one entry per identity and sheet, alone and behind
    // the dual base + sheet target gate that consumes it.
    for (const sheets of ['plain', 'derived'] as const) {
      const sheetId = SHEET_IDS[sheets][0]
      cases.push({
        key: `gate6:${userKey}:${sheets}`,
        sheets,
        run: async () => {
          const transcript: string[] = []
          const resolved = await txnAuth.resolveSheetCapabilitiesForUserOnQuery(query as never, sheetId, user.id, transcript)
          return { resolved, transcript }
        },
      })
      cases.push({
        key: `gate6-target:${userKey}:${sheets}`,
        sheets,
        run: () => txnAuth.resolveRecordLinkTargetAuthOnQuery(query as never, { userId: user.id, baseId: BASE_ID, sheetId }),
      })
    }
  }
  return cases
}

const CASES = buildCases()

async function observe(testCase: Case): Promise<Observation> {
  recorded = []
  const result = await testCase.run()
  const statements = recorded
  recorded = []
  return canonical({ result, statements }) as Observation
}

const priorSwitch = process.env[SWITCH]
function setSwitch(value: string | undefined): void {
  if (value === undefined) delete process.env[SWITCH]
  else process.env[SWITCH] = value
}

const captured: Record<string, unknown> = {}
let baseline: Record<string, Observation> = {}

beforeAll(async () => {
  for (const user of Object.values(USERS)) {
    rbacState.admin[user.id] = user.admin
    rbacState.perms[user.id] = [...user.perms]
  }
  permissionService = await import('../../src/multitable/permission-service')
  sheetCapabilities = await import('../../src/multitable/sheet-capabilities')
  txnAuth = await import('../../src/services/approval-record-link-txn-auth')
  if (!CAPTURE_TARGET) baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, Observation>
}, 180_000)

afterEach(() => {
  setSwitch(priorSwitch)
})

afterAll(() => {
  if (CAPTURE_TARGET) writeFileSync(CAPTURE_TARGET, `${JSON.stringify(canonical(captured), null, 2)}\n`, 'utf8')
})

const isMirrorRegistryRead = (statement: Statement) =>
  statement.sql.includes(REGISTRY_TABLE) && statement.params[1] === MIRROR_PLUGIN

describe('AOI-13 mirror fence — byte identity where the fence does not apply', () => {
  it.runIf(Boolean(CAPTURE_TARGET))('capture: records every case with the switch unset', async () => {
    setSwitch(undefined)
    for (const testCase of CASES) captured[testCase.key] = await observe(testCase)
    expect(Object.keys(captured)).toHaveLength(CASES.length)
  }, 120_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('the capture holds exactly the cases this file runs', () => {
    expect(Object.keys(baseline).sort()).toEqual(CASES.map((testCase) => testCase.key).sort())
    // The capture itself never saw the registry read of the mirror fence.
    for (const entry of Object.values(baseline)) expect(entry.statements.filter(isMirrorRegistryRead)).toEqual([])
  })

  // C1 — every value that is not the exact literal is "off".
  const OFF_SPELLINGS: Array<[string, string | undefined]> = [
    ['unset', undefined], ['empty', ''], ['false', 'false'], ['leading blank', ' true'], ['trailing blank', 'true '],
    ['upper case', 'TRUE'], ['capitalized', 'True'], ['one', '1'], ['yes', 'yes'], ['on', 'on'],
  ]
  it.skipIf(Boolean(CAPTURE_TARGET)).each(OFF_SPELLINGS)('C1 switch %s: results and statements equal the capture', async (_name, value) => {
    for (const testCase of CASES) {
      setSwitch(value)
      const observed = await observe(testCase)
      expect(JSON.stringify(observed), testCase.key).toBe(JSON.stringify(baseline[testCase.key]))
    }
  }, 120_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('C2 switch on, no derived-shape id in the call: equal to the capture, no statement added', async () => {
    const untouched = CASES.filter((testCase) => testCase.sheets === 'plain' || testCase.sheets === 'empty')
    expect(untouched.length).toBeGreaterThan(0)
    for (const testCase of untouched) {
      setSwitch('true')
      const observed = await observe(testCase)
      expect(JSON.stringify(observed), testCase.key).toBe(JSON.stringify(baseline[testCase.key]))
    }
  }, 120_000)

  it.skipIf(Boolean(CAPTURE_TARGET))('C3 switch on, derived-shape sheet without a registry row: same results; a fenced gate adds exactly one statement', async () => {
    expect([...new Set(CASES.map((testCase) => gateOf(testCase.key)))].sort()).toEqual([...ALL_GATES].sort())
    const candidates = CASES.filter((testCase) => testCase.sheets === 'derived' || testCase.sheets === 'both')
    expect(candidates.length).toBeGreaterThan(0)
    for (const testCase of candidates) {
      setSwitch('true')
      const observed = await observe(testCase)
      const expected = baseline[testCase.key]
      expect(JSON.stringify(observed.result), testCase.key).toBe(JSON.stringify(expected.result))
      const added = observed.statements.filter(isMirrorRegistryRead)
      expect(added, testCase.key).toHaveLength(FENCED_GATES.has(gateOf(testCase.key)) ? 1 : 0)
      // Asked about the derived-shape ids only: a client id never reaches the registry.
      for (const statement of added) expect(statement.params[0], testCase.key).toEqual([DERIVED])
      const rest = observed.statements.filter((statement) => !isMirrorRegistryRead(statement))
      expect(JSON.stringify(rest), testCase.key).toBe(JSON.stringify(expected.statements))
    }
  }, 120_000)
})

// ── R: the automation runs API (list, detail, retry, resume) ───────────────────────────────────────────────
//
// The four routes of routes/automation.ts that hand a stored execution, its trigger event, its steps or its rule
// snapshot to a platform administrator, driven through HTTP with the REAL route handlers and the REAL automation
// service (log, job and suspension services, retry and resume), on the recording channels declared at the top.
// Recorded per request: the status, the content type, the body text and the ordered statement list (collapsed text
// plus parameters). Compared with tests/fixtures/attendance-mirror-fence-off-runs-api.json, captured the same way as
// the gate capture (AOI13_CAPTURE_BASELINE set: this part writes `<that path minus .json>.runs-api.json`).
//
//   R1  enforcement switch off, in every spelling that is not the exact literal: equal to the capture.
//   R2  switch on, a request that meets no derived-shape sheet id: equal to the capture.
//   R3  switch on, a request that meets a derived-shape sheet id no plugin registered: the same response, and
//       exactly ONE more statement, the registry read of the fence, asked about the derived-shape id only.
// AOI-18 judges the view of a run about a record for its caller, so with the switch on R2 and R3 count that too: a run
// that stores no sheet is shown without its texts and its record's values (`aoi18Body`), and a run that is shown adds the
// reads of its sheet (`aoi18ViewReads`).

const RUNS_BASELINE_PATH = join(__dirname, '..', 'fixtures', 'attendance-mirror-fence-off-runs-api.json')
const RUNS_CAPTURE_TARGET = CAPTURE_TARGET ? `${CAPTURE_TARGET.replace(/\.json$/, '')}.runs-api.json` : undefined
const RUNS_ADMIN = 'u_aoi13_runs_admin'
const T0 = '2026-12-01T00:00:00.000Z'
const T1 = '2026-12-01T00:00:01.000Z'

type RouteObservation = { status: number; contentType: string; body: string; statements: Array<Statement & { channel: string }> }

/** One stored execution row as PostgreSQL hands it to the log service (timestamps as Date, JSONB as objects). */
function executionRow(id: string, sheetId: string | null, status: string, over: Record<string, unknown> = {}) {
  return {
    id,
    rule_id: 'atr_aoi13_runs',
    triggered_by: 'event',
    triggered_at: new Date(T0),
    status,
    steps: [{ actionType: 'update_record', status: status === 'success' ? 'success' : 'failed', durationMs: 3, output: { updatedFields: ['fld_a'] } }],
    error: status === 'failed' ? 'synthetic failure' : null,
    duration: 3,
    sheet_id: sheetId,
    trigger_event: { recordId: 'rec_aoi13_runs', sheetId, data: { fld_a: 'synthetic value' } },
    rule_snapshot: { id: 'atr_aoi13_runs', name: 'synthetic rule' },
    finished_at: new Date(T1),
    schema_version: 1,
    rule_action_fingerprint: null,
    rerun_of_execution_id: null,
    initiated_by: null,
    created_at: new Date(T0),
    ...over,
  }
}

/** The stored executions. `axe_aoi13_f1` is the only one dated relative to now (the retry window reads the clock). */
function storedExecutions(): Record<string, Record<string, unknown>> {
  return {
    axe_aoi13_m1: executionRow('axe_aoi13_m1', DERIVED, 'success'),
    axe_aoi13_p1: executionRow('axe_aoi13_p1', PLAIN, 'failed', { trigger_event: {} }),
    axe_aoi13_n1: executionRow('axe_aoi13_n1', null, 'skipped', { steps: [] }),
    axe_aoi13_f1: executionRow('axe_aoi13_f1', DERIVED, 'failed', {
      rule_id: 'atr_aoi13_gone', triggered_at: new Date(Date.now() - 60_000), created_at: new Date(Date.now() - 60_000),
    }),
  }
}

function suspensionRow(token: string, sheetId: string | null, status: string) {
  return {
    id: 'asu_' + token,
    execution_id: 'axe_aoi13_s1',
    root_execution_id: null,
    ledger_kind: 'execution',
    rule_id: 'atr_aoi13_gone',
    sheet_id: sheetId,
    record_id: 'rec_aoi13_runs',
    step_index: 0,
    resume_token: token,
    reason: 'external_event',
    action_fingerprint: { count: 1, hash: 'synthetic' },
    trigger_event: { recordId: 'rec_aoi13_runs', data: { fld_a: 'synthetic value' } },
    resume_cursor: null,
    status,
  }
}

const SUSPENSIONS: Record<string, ReturnType<typeof suspensionRow>> = {
  rt_aoi13_derived_pending: suspensionRow('rt_aoi13_derived_pending', DERIVED, 'pending'),
  rt_aoi13_derived_done: suspensionRow('rt_aoi13_derived_done', DERIVED, 'resumed'),
  rt_aoi13_plain_pending: suspensionRow('rt_aoi13_plain_pending', PLAIN, 'pending'),
}

let listRows: string[] = []

function answerRoute(_channel: string, sql: string, params: unknown[]): unknown[] {
  const text = sql.replace(/\s+/g, ' ').trim()
  const executions = storedExecutions()
  if (text.startsWith('select * from "multitable_automation_executions" where "id" = $1')) {
    const row = executions[String(params[0])]
    return row ? [row] : []
  }
  if (text.startsWith('select * from "multitable_automation_executions"')) {
    return listRows.map((id) => executions[id])
  }
  if (text.startsWith('select * from "multitable_automation_suspensions" where "resume_token" = $1')) {
    const row = SUSPENSIONS[String(params[0])]
    return row ? [row] : []
  }
  if (text.startsWith('select "id", "name" from "automation_rules"')) {
    return params.includes('atr_aoi13_runs') ? [{ id: 'atr_aoi13_runs', name: 'synthetic rule' }] : []
  }
  if (text.startsWith('select "id", "name" from "meta_sheets"')) {
    return params.filter((id) => id === DERIVED || id === PLAIN).map((id) => ({ id, name: `synthetic sheet ${String(id).slice(0, 5)}` }))
  }
  // AOI-18, switch on only: the current fields of the two sheets.
  if (text === AOI17_FIELDS_SQL && (params[0] === DERIVED || params[0] === PLAIN)) {
    return [{ id: 'fld_a', name: 'synthetic field', type: 'string', property: {}, order: 0 }]
  }
  // Jobs, rules, approval bridges, the retry marker, the registry and deleted fields: no row.
  return []
}

type RouteScenario = {
  key: string
  /** Whether the request meets a derived-shape sheet id (R3) or none (R2). */
  meets: 'derived' | 'ordinary'
  list?: string[]
  method: 'get' | 'post'
  path: string
  body?: Record<string, unknown>
}

const CONFIRM = { confirmSideEffects: true }
const ROUTE_SCENARIOS: RouteScenario[] = [
  { key: 'list:mixed', meets: 'derived', list: ['axe_aoi13_m1', 'axe_aoi13_p1', 'axe_aoi13_n1'], method: 'get', path: '/automation-executions' },
  { key: 'list:mixed-filtered', meets: 'derived', list: ['axe_aoi13_m1'], method: 'get', path: `/automation-executions?sheetId=${DERIVED}&limit=2` },
  { key: 'list:ordinary', meets: 'ordinary', list: ['axe_aoi13_p1', 'axe_aoi13_n1'], method: 'get', path: '/automation-executions?status=failed&ruleId=atr_aoi13_runs' },
  { key: 'list:empty', meets: 'ordinary', list: [], method: 'get', path: '/automation-executions?sheetId=sht_aoi13_none' },
  { key: 'list:future-status', meets: 'ordinary', method: 'get', path: '/automation-executions?status=suspended' },
  { key: 'list:invalid-status', meets: 'ordinary', method: 'get', path: '/automation-executions?status=bogus' },
  { key: 'detail:derived', meets: 'derived', method: 'get', path: '/automation-executions/axe_aoi13_m1' },
  { key: 'detail:ordinary', meets: 'ordinary', method: 'get', path: '/automation-executions/axe_aoi13_p1' },
  { key: 'detail:no-sheet', meets: 'ordinary', method: 'get', path: '/automation-executions/axe_aoi13_n1' },
  { key: 'detail:absent', meets: 'ordinary', method: 'get', path: '/automation-executions/axe_aoi13_absent' },
  { key: 'retry:derived-not-retryable', meets: 'derived', method: 'post', path: '/automation-executions/axe_aoi13_m1/retry', body: CONFIRM },
  { key: 'retry:derived-rule-missing', meets: 'derived', method: 'post', path: '/automation-executions/axe_aoi13_f1/retry', body: CONFIRM },
  { key: 'retry:ordinary-missing-trigger', meets: 'ordinary', method: 'post', path: '/automation-executions/axe_aoi13_p1/retry', body: CONFIRM },
  { key: 'retry:absent', meets: 'ordinary', method: 'post', path: '/automation-executions/axe_aoi13_absent/retry', body: CONFIRM },
  { key: 'retry:unconfirmed', meets: 'ordinary', method: 'post', path: '/automation-executions/axe_aoi13_m1/retry', body: {} },
  { key: 'resume:derived-rule-missing', meets: 'derived', method: 'post', path: '/automation/resume', body: { ...CONFIRM, resumeToken: 'rt_aoi13_derived_pending' } },
  { key: 'resume:derived-already-resumed', meets: 'derived', method: 'post', path: '/automation/resume', body: { ...CONFIRM, resumeToken: 'rt_aoi13_derived_done' } },
  { key: 'resume:ordinary-rule-missing', meets: 'ordinary', method: 'post', path: '/automation/resume', body: { ...CONFIRM, resumeToken: 'rt_aoi13_plain_pending' } },
  { key: 'resume:absent', meets: 'ordinary', method: 'post', path: '/automation/resume', body: { ...CONFIRM, resumeToken: 'rt_aoi13_absent' } },
  { key: 'resume:no-token', meets: 'ordinary', method: 'post', path: '/automation/resume', body: CONFIRM },
]
/** Every scenario once without and once with the session organization on the request. */
const ROUTE_CASES = ROUTE_SCENARIOS.flatMap((scenario) => [false, true].map((withOrg) => ({
  ...scenario, withOrg, caseKey: `${scenario.key}:${withOrg ? 'org' : 'no-org'}`,
})))

const pinned = usePinnedServer()
let runsRoutes: typeof import('../../src/routes/automation')
let runsService: unknown
const runsCaptured: Record<string, RouteObservation> = {}
let runsBaseline: Record<string, RouteObservation> = {}

function runsApp(withOrg: boolean) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    const session = req as unknown as { user: { id: string }; authenticatedTenantId?: string }
    session.user = { id: RUNS_ADMIN }
    if (withOrg) session.authenticatedTenantId = ORG
    next()
  })
  app.use('/api/multitable', runsRoutes.createAutomationRoutes(runsService as never))
  return app
}

async function observeRoute(routeCase: (typeof ROUTE_CASES)[number]): Promise<RouteObservation> {
  listRows = routeCase.list ?? []
  pinned.setApp(runsApp(routeCase.withOrg))
  // The list body carries the instance business timezone (an env read); blank → the built-in default, whatever
  // the runner sets, so the capture does not depend on the machine it runs on.
  const priorZone = process.env.MULTITABLE_BUSINESS_TIMEZONE
  process.env.MULTITABLE_BUSINESS_TIMEZONE = ''
  routeState.statements = []
  try {
    const path = '/api/multitable' + routeCase.path
    const res = routeCase.method === 'get'
      ? await request(pinned.url()).get(path)
      : await request(pinned.url()).post(path).send(routeCase.body ?? {})
    return canonical({
      status: res.status,
      contentType: String(res.headers['content-type'] ?? ''),
      body: res.text,
      statements: routeState.statements,
    }) as RouteObservation
  } finally {
    routeState.statements = []
    if (priorZone === undefined) delete process.env.MULTITABLE_BUSINESS_TIMEZONE
    else process.env.MULTITABLE_BUSINESS_TIMEZONE = priorZone
  }
}

/** AOI-18, switch on: the captured body as it is shown then. Only `axe_aoi13_n1` differs: it is about a record and stores no
 *  sheet, so nothing says whose values it holds. */
function aoi18Body(captured: string): unknown {
  const body = JSON.parse(captured) as Record<string, unknown> & { executions?: Array<Record<string, unknown>> }
  const shown = (run: Record<string, unknown>) => run.id !== 'axe_aoi13_n1' ? run : {
    ...run,
    textWithheld: true,
    ...(run.triggerEvent ? { triggerEvent: { ...(run.triggerEvent as Record<string, unknown>), data: {} } } : {}),
  }
  return body.executions ? { ...body, executions: body.executions.map(shown) } : shown(body)
}

/** AOI-18, switch on: the reads of a view that shows `axe_aoi13_m1`, besides the registry read: its sheet's current
 *  fields and the deleted ones. `axe_aoi13_p1` stores an event without a record and adds none. */
const AOI18_DELETED_FIELDS_SQL = "SELECT DISTINCT entity_id, before->>'type' AS type FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = 'field' AND action = 'delete'"
const aoi18ViewReads = (routeCase: RouteScenario) => /^(list|detail):/.test(routeCase.key)
  ? [{ params: [DERIVED], sql: AOI17_FIELDS_SQL }, { params: [DERIVED], sql: AOI18_DELETED_FIELDS_SQL }]
  : []

describe('AOI-13 mirror fence — the automation runs API where the fence does not apply', () => {
  beforeAll(async () => {
    routeState.answer = answerRoute
    runsRoutes = await import('../../src/routes/automation')
    const { AutomationService } = await import('../../src/multitable/automation-service')
    const { EventBus } = await import('../../src/integration/events/event-bus')
    const { db } = await import('../../src/db/db')
    const queryFn = async (sql: string, params: unknown[] = []) => {
      routeState.statements.push({ channel: 'query', sql: collapse(sql), params: JSON.parse(JSON.stringify(params)) as unknown[] })
      const rows = answerRoute('query', sql, params)
      return { rows, rowCount: rows.length }
    }
    const service = new AutomationService(new EventBus(), db as never, queryFn as never)
    // The retry lane kicks a time-gated ledger sweep that runs on its own; it is not part of any route's answer.
    ;(service as unknown as { kickAutomationRetryLedgerSweepIfDue: (nowMs: number) => void }).kickAutomationRetryLedgerSweepIfDue = () => undefined
    runsService = service
    if (!RUNS_CAPTURE_TARGET) runsBaseline = JSON.parse(readFileSync(RUNS_BASELINE_PATH, 'utf8')) as Record<string, RouteObservation>
  }, 180_000)

  afterAll(() => {
    if (RUNS_CAPTURE_TARGET) writeFileSync(RUNS_CAPTURE_TARGET, `${JSON.stringify(canonical(runsCaptured), null, 2)}\n`, 'utf8')
  })

  it.runIf(Boolean(RUNS_CAPTURE_TARGET))('capture: records every runs API case with the switch unset', async () => {
    setSwitch(undefined)
    for (const routeCase of ROUTE_CASES) runsCaptured[routeCase.caseKey] = await observeRoute(routeCase)
    expect(Object.keys(runsCaptured)).toHaveLength(ROUTE_CASES.length)
  }, 120_000)

  it.skipIf(Boolean(RUNS_CAPTURE_TARGET))('the runs API capture holds exactly the cases this file runs, none of them a registry read', () => {
    expect(Object.keys(runsBaseline).sort()).toEqual(ROUTE_CASES.map((routeCase) => routeCase.caseKey).sort())
    for (const entry of Object.values(runsBaseline)) expect(entry.statements.filter(isMirrorRegistryRead)).toEqual([])
    // Each route family answered with a body, and the capture saw statements on the paths that read.
    for (const family of ['list', 'detail', 'retry', 'resume']) {
      const entries = Object.entries(runsBaseline).filter(([key]) => key.startsWith(family + ':'))
      expect(entries.length, family).toBeGreaterThan(0)
      expect(entries.some(([, entry]) => entry.statements.length > 0), family).toBe(true)
    }
  })

  const OFF_SPELLINGS: Array<[string, string | undefined]> = [
    ['unset', undefined], ['empty', ''], ['false', 'false'], ['leading blank', ' true'], ['trailing blank', 'true '],
    ['upper case', 'TRUE'], ['capitalized', 'True'], ['one', '1'], ['yes', 'yes'], ['on', 'on'],
  ]
  it.skipIf(Boolean(RUNS_CAPTURE_TARGET)).each(OFF_SPELLINGS)('R1 switch %s: every runs API response and statement equals the capture', async (_name, value) => {
    for (const routeCase of ROUTE_CASES) {
      setSwitch(value)
      const observed = await observeRoute(routeCase)
      expect(JSON.stringify(observed), routeCase.caseKey).toBe(JSON.stringify(runsBaseline[routeCase.caseKey]))
    }
  }, 120_000)

  it.skipIf(Boolean(RUNS_CAPTURE_TARGET))('R2 switch on, no derived-shape sheet id met: equal to the capture, no statement added; a run about a record without a sheet keeps no text (AOI-18)', async () => {
    const untouched = ROUTE_CASES.filter((routeCase) => routeCase.meets === 'ordinary')
    expect(untouched.length).toBeGreaterThan(0)
    let changed = 0
    for (const routeCase of untouched) {
      setSwitch('true')
      const { body, ...observed } = await observeRoute(routeCase)
      const { body: capturedBody, ...expected } = runsBaseline[routeCase.caseKey]
      expect(JSON.stringify(observed), routeCase.caseKey).toBe(JSON.stringify(expected))
      if (capturedBody.includes('axe_aoi13_n1')) {
        expect(JSON.parse(body), routeCase.caseKey).toEqual(aoi18Body(capturedBody))
        changed += 1
      } else {
        expect(body, routeCase.caseKey).toBe(capturedBody)
      }
    }
    // The list and the detail that show that run, each with and without a session organization.
    expect(changed).toBe(4)
  }, 120_000)

  it.skipIf(Boolean(RUNS_CAPTURE_TARGET))('R3 switch on, derived-shape sheet without a registry row: the same response; one registry read added, and for a run about a record that is shown its view\'s reads (AOI-18)', async () => {
    const candidates = ROUTE_CASES.filter((routeCase) => routeCase.meets === 'derived')
    expect(new Set(candidates.map((routeCase) => routeCase.key.slice(0, routeCase.key.indexOf(':'))))).toEqual(new Set(['list', 'detail', 'retry', 'resume']))
    for (const routeCase of candidates) {
      setSwitch('true')
      const observed = await observeRoute(routeCase)
      const expected = runsBaseline[routeCase.caseKey]
      expect({ status: observed.status, contentType: observed.contentType, body: JSON.parse(observed.body) as unknown }, routeCase.caseKey)
        .toEqual({ status: expected.status, contentType: expected.contentType, body: aoi18Body(expected.body) })
      const viewReads = aoi18ViewReads(routeCase)
      const added = observed.statements.filter(isMirrorRegistryRead)
      expect(added, routeCase.caseKey).toHaveLength(viewReads.length > 0 ? 2 : 1)
      for (const statement of added) expect(statement.params[0], routeCase.caseKey).toEqual([DERIVED])
      const rest = observed.statements.filter((statement) => !isMirrorRegistryRead(statement))
      expect(JSON.stringify(aoi17AddedStatements(expected.statements, rest)), routeCase.caseKey).toBe(JSON.stringify(viewReads))
    }
  }, 120_000)
})

// ── A: AOI-15 — the formula taint check and the AI bulk-job routes ─────────────────────────────────────────
//
// AOI-15 gives two more sites the mirror verdict under enforcement:
//   - the formula taint check (`classifyFormulaTaint`, routes/univer-meta.ts), reached here through its two exported
//     recompute entries: the explicit-authority helpers (`createRecoveryComputedHelpers`) and the actor entry the
//     collaborative bridge uses (`recalculateFormulaFieldsForActor`, a request without a session);
//   - the job gate of the four AI bulk-job routes (`resolveBulkJobForActor`, routes/multitable-ai.ts), driven through
//     HTTP with the REAL route handlers on the recording pool channel declared at the top.
// Recorded per case: the result (taint) or the status, content type and body (routes), and the ordered statement list.
// Compared with tests/fixtures/attendance-mirror-fence-off-aoi15.json.
//
// PROVENANCE. That fixture was captured with `AOI15_CAPTURE_BASELINE=<path>` on the branch's first commit, whose
// packages/core-backend/src equals main 9a0d38b7b0 (no file under src edited yet): this section imports nothing AOI-15
// adds, so it ran there unchanged. The sha256 of the fixture is in the commit message.
//
//   A1  enforcement switch off, in every spelling that is not the exact literal: equal to the capture.
//   A2  switch on, nothing of the derived shape met: equal to the capture.
//   A3  switch on, a derived-shape sheet no plugin registered: the same results, and the registry reads added are the
//       gates' own (gate 2, on the foreign sheet of the taint check) plus exactly ONE for the new site.
//   A4  control, switch on, a registered mirror of another organization: the sites now refuse it (the formula over it
//       is not recomputed; its job answers as an absent one), so A1 to A3 ran through the new code.

const AOI15_CAPTURE_TARGET = process.env.AOI15_CAPTURE_BASELINE
const AOI15_BASELINE_PATH = join(__dirname, '..', 'fixtures', 'attendance-mirror-fence-off-aoi15.json')
const AOI15_USER = 'u_aoi15_writer'
const AOI15_OTHER_USER = 'u_aoi15_other'
const AOI15_OWNER_ORG = 'org-aoi15-owner'
/** A well-formed mirror id: derived from the owner's attendance project and the records object, as the host does. */
const AOI15_MIRROR = 'sheet_' + createHash('sha1').update(`${AOI15_OWNER_ORG}:attendance:attendance_report_records`).digest('hex').slice(0, 24)
const AI_BULK_JOB_HEADER_TABLE = 'multitable_ai_bulk_job'
const AOI15_FOREIGN_FIELD = 'fld_aoi15_foreign_target'
const AOI15_RECORD = 'rec_aoi15_identity'
const AOI15_FIELDS = {
  title: 'fld_aoi15_title',
  link: 'fld_aoi15_link',
  lookup: 'fld_aoi15_lookup',
  lookupOptOut: 'fld_aoi15_lookup_opt_out',
  formula: 'fld_aoi15_formula',
  formulaOptOut: 'fld_aoi15_formula_opt_out',
  formulaPlain: 'fld_aoi15_formula_plain',
} as const
type Aoi15Foreign = 'plain' | 'derived' | 'mirror'
const AOI15_FOREIGN_SHEET: Record<Aoi15Foreign, string> = { plain: PLAIN, derived: DERIVED, mirror: AOI15_MIRROR }
const AOI15_SOURCE: Record<Aoi15Foreign, string> = {
  plain: 'sht_aoi15_source_plain', derived: 'sht_aoi15_source_derived', mirror: 'sht_aoi15_source_mirror',
}
const aoi15ForeignOf = (sourceId: unknown): Aoi15Foreign | null =>
  (Object.keys(AOI15_SOURCE) as Aoi15Foreign[]).find((key) => AOI15_SOURCE[key] === sourceId) ?? null

/** The source sheet's fields as the field loader reads them: two lookups over the foreign sheet (one with the same-base
 *  opt-out), two formulas over them, and a formula over the title alone. */
function aoi15SourceFieldRows(foreign: Aoi15Foreign) {
  return aoi15LookupSheetFieldRows(AOI15_FOREIGN_SHEET[foreign])
}
function aoi15LookupSheetFieldRows(foreignSheetId: string) {
  const lookup = (skip: boolean) => ({
    linkFieldId: AOI15_FIELDS.link, targetFieldId: AOI15_FOREIGN_FIELD, foreignSheetId, ...(skip ? { skipForeignFieldMasking: true } : {}),
  })
  return [
    { id: AOI15_FIELDS.title, name: 'Title', type: 'string', property: {}, order: 0 },
    { id: AOI15_FIELDS.link, name: 'Link', type: 'link', property: { foreignSheetId }, order: 1 },
    { id: AOI15_FIELDS.lookup, name: 'Lookup', type: 'lookup', property: lookup(false), order: 2 },
    { id: AOI15_FIELDS.lookupOptOut, name: 'Lookup opt-out', type: 'lookup', property: lookup(true), order: 3 },
    { id: AOI15_FIELDS.formula, name: 'Formula', type: 'formula',
      property: { expression: `=CONCATENATE({${AOI15_FIELDS.title}}, {${AOI15_FIELDS.lookup}})` }, order: 4 },
    { id: AOI15_FIELDS.formulaOptOut, name: 'Formula opt-out', type: 'formula',
      property: { expression: `=CONCATENATE({${AOI15_FIELDS.title}}, {${AOI15_FIELDS.lookupOptOut}})` }, order: 5 },
    { id: AOI15_FIELDS.formulaPlain, name: 'Formula plain', type: 'formula', property: { expression: `={${AOI15_FIELDS.title}}` }, order: 6 },
  ]
}

type Aoi15Job = { sheetId: string; actorId: string; status: string }
const AOI15_JOBS: Record<string, Aoi15Job> = {
  aibulkjob_aoi15_plain: { sheetId: PLAIN, actorId: AOI15_USER, status: 'queued' },
  aibulkjob_aoi15_derived: { sheetId: DERIVED, actorId: AOI15_USER, status: 'queued' },
  aibulkjob_aoi15_other_actor: { sheetId: DERIVED, actorId: AOI15_OTHER_USER, status: 'queued' },
  aibulkjob_aoi15_mirror: { sheetId: AOI15_MIRROR, actorId: AOI15_USER, status: 'queued' },
}

function aoi15Answer(sql: string, params: unknown[]): { rows: unknown[]; rowCount: number } {
  if (sql.includes(REGISTRY_TABLE)) {
    const asked = (params[0] as string[] | undefined) ?? []
    return rows(asked.includes(AOI15_MIRROR) && params[1] === MIRROR_PLUGIN
      ? [{ sheet_id: AOI15_MIRROR, project_id: `${AOI15_OWNER_ORG}:attendance`, object_id: 'attendance_report_records' }]
      : [])
  }
  const id = params[0]
  const ownSheet = aoi15ForeignOf(id) !== null || id === AOI15_MIRROR
  if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
    return rows(ownSheet || known(id) ? [{ id, base_id: BASE_ID, name: `synthetic ${String(id).slice(0, 12)}`, description: null }] : [])
  }
  if (ownSheet && sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') return rows([{ deleted_at: null }])
  if (ownSheet && sql === 'SELECT id, base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') return rows([{ id, base_id: BASE_ID }])
  if (sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC') {
    const foreign = aoi15ForeignOf(id)
    if (foreign) return rows(aoi15SourceFieldRows(foreign))
    if (known(id) || id === AOI15_MIRROR) return rows([{ id: AOI15_FOREIGN_FIELD, name: 'Target', type: 'string', property: {}, order: 0 }])
    return rows([])
  }
  if (sql === `SELECT * FROM ${AI_BULK_JOB_HEADER_TABLE} WHERE job_id = $1`) {
    const job = AOI15_JOBS[String(id)]
    return rows(job ? [{
      job_id: id, actor_id: job.actorId, sheet_id: job.sheetId, field_id: 'fld_aoi15_job_target', scope_fingerprint: 'sheet:all',
      status: job.status, total: 1, generated: 0, settled_cost: 0, quota_paused: false, aggregate: null, suspend_reason: null,
      commit_claim_id: null, created_at: new Date(T0), updated_at: new Date(T1), expires_at: null,
    }] : [])
  }
  if (sql.startsWith(`SELECT state, COUNT(*)::int AS n FROM ${AI_BULK_JOB_HEADER_TABLE}_rows`)) return rows([{ state: 'pending', n: 1 }])
  if (sql.startsWith(`SELECT record_id, ordinal, state, current_value`)) {
    return rows([{ record_id: AOI15_RECORD, ordinal: 1, state: 'pending', current_value: 'synthetic current value', preview_version: null,
      proposed_value: null, masked: false, reason: null, usage_tokens: 0, cost_usd: 0 }])
  }
  return answer(sql, params)
}

let aoi15Recorded: Statement[] = []
async function aoi15Query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
  const text = collapse(sql)
  aoi15Recorded.push({ sql: text, params: JSON.parse(JSON.stringify(params)) as unknown[] })
  return aoi15Answer(text, params)
}

/** The stored row of the source sheet: a title, a link to the foreign row and the formula values stored earlier. */
const aoi15StoredData = () => ({
  [AOI15_FIELDS.title]: 'synthetic title',
  [AOI15_FIELDS.link]: ['rec_aoi15_foreign'],
  [AOI15_FIELDS.formula]: 'stored formula value',
  [AOI15_FIELDS.formulaOptOut]: 'stored opt-out formula value',
  [AOI15_FIELDS.formulaPlain]: 'stored plain formula value',
})

type Aoi15Case = { key: string; meets: 'derived' | 'ordinary'; registryReadsAdded: number; run: () => Promise<unknown> }
type Aoi15Observation = { result: unknown; statements: Array<Statement & { channel?: string }> }

let univerMeta: typeof import('../../src/routes/univer-meta')
let loaders: typeof import('../../src/multitable/loaders')
let aiRoutes: typeof import('../../src/routes/multitable-ai')

/** The recompute of the formulas that read the title, after the title changed: what the taint check lets through. */
async function aoi15Recompute(foreign: Aoi15Foreign, entry: 'access' | 'actor', access?: ResolvedRequestAccess) {
  const sourceId = AOI15_SOURCE[foreign]
  const fields = await loaders.loadFieldsForSheet(async (sql: string, params?: unknown[]) => aoi15Answer(collapse(sql), params ?? []), sourceId)
  const hydrated = new Map([[AOI15_RECORD, aoi15StoredData()]])
  return entry === 'access'
    ? univerMeta.createRecoveryComputedHelpers(access!).recalculateFormulaFields(
      aoi15Query as never, sourceId, fields as never, [AOI15_RECORD], [AOI15_FIELDS.title], hydrated)
    : univerMeta.recalculateFormulaFieldsForActor(
      AOI15_USER, aoi15Query as never, sourceId, fields as never, [AOI15_RECORD], [AOI15_FIELDS.title], hydrated)
}

const AOI15_ACCESSES: Array<[string, ResolvedRequestAccess]> = [
  ['writer:no-org', { userId: AOI15_USER, permissions: ['multitable:read', 'multitable:write'], isAdminRole: false }],
  ['writer:org', { userId: AOI15_USER, permissions: ['multitable:read', 'multitable:write'], isAdminRole: false, authenticatedTenantId: ORG }],
  ['admin:org', { userId: USERS.admin.id, permissions: [], isAdminRole: true, authenticatedTenantId: ORG }],
]

function buildAoi15TaintCases(): Aoi15Case[] {
  const cases: Aoi15Case[] = []
  for (const foreign of ['plain', 'derived'] as const) {
    const meets = foreign === 'derived' ? 'derived' : 'ordinary'
    for (const [tag, access] of AOI15_ACCESSES) {
      // Gate 2 on the foreign sheet, inside the taint check, and the new site.
      cases.push({ key: `taint-access:${tag}:${foreign}`, meets, registryReadsAdded: 2, run: () => aoi15Recompute(foreign, 'access', access) })
    }
    cases.push({ key: `taint-actor:${foreign}`, meets, registryReadsAdded: 2, run: () => aoi15Recompute(foreign, 'actor') })
  }
  return cases
}

const AOI15_JOB_ROUTES = [
  ['poll', 'get', ''],
  ['rows', 'get', '/rows'],
  ['cancel', 'post', '/cancel'],
  ['commit', 'post', '/commit'],
] as const

/** `withOrg`: true puts the identity organization in the session claim; a string puts that organization there. */
async function aoi15JobRequest(route: (typeof AOI15_JOB_ROUTES)[number], urlSheetId: string, jobId: string, withOrg: boolean | string) {
  const [, method, suffix] = route
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    const session = req as unknown as { user: { id: string }; authenticatedTenantId?: string }
    session.user = { id: AOI15_USER }
    if (withOrg) session.authenticatedTenantId = withOrg === true ? ORG : withOrg
    next()
  })
  app.use('/api/multitable', aiRoutes.createMultitableAiRoutes({ fetchFn: (async () => new Response('{}')) as unknown as typeof fetch }))
  pinned.setApp(app)
  const path = `/api/multitable/sheets/${urlSheetId}/ai/shortcut/bulk-job/${jobId}${suffix}`
  const res = method === 'get'
    ? await request(pinned.url()).get(path)
    : await request(pinned.url()).post(path).send(suffix === '/commit' ? { recordIds: [AOI15_RECORD] } : {})
  return { status: res.status, contentType: String(res.headers['content-type'] ?? ''), body: res.text }
}

function buildAoi15JobCases(): Aoi15Case[] {
  const cases: Aoi15Case[] = []
  const scenarios: Array<[string, string, string, 'derived' | 'ordinary']> = [
    ['own-plain', PLAIN, 'aibulkjob_aoi15_plain', 'ordinary'],
    ['own-derived', DERIVED, 'aibulkjob_aoi15_derived', 'derived'],
    // These three stop at the owner and cross-sheet checks: the new site is never reached.
    ['other-actor-derived', DERIVED, 'aibulkjob_aoi15_other_actor', 'ordinary'],
    ['cross-sheet-derived', PLAIN, 'aibulkjob_aoi15_derived', 'ordinary'],
    ['absent', DERIVED, 'aibulkjob_aoi15_absent', 'ordinary'],
  ]
  for (const route of AOI15_JOB_ROUTES) {
    for (const [tag, urlSheetId, jobId, meets] of scenarios) {
      for (const withOrg of [false, true]) {
        cases.push({
          key: `job-${route[0]}:${tag}:${withOrg ? 'org' : 'no-org'}`,
          meets,
          registryReadsAdded: 1,
          run: () => aoi15JobRequest(route, urlSheetId, jobId, withOrg),
        })
      }
    }
  }
  return cases
}

const AOI15_CASES = [...buildAoi15TaintCases(), ...buildAoi15JobCases()]

async function observeAoi15(testCase: Aoi15Case): Promise<Aoi15Observation> {
  aoi15Recorded = []
  routeState.statements = []
  routeState.answer = (_channel, sql, params) => aoi15Answer(collapse(sql), params).rows
  try {
    const result = await testCase.run()
    const statements = [...aoi15Recorded, ...routeState.statements]
    return canonical({ result, statements }) as Aoi15Observation
  } finally {
    aoi15Recorded = []
    routeState.statements = []
  }
}

describe('AOI-15 mirror fence — the formula taint check and the AI bulk-job routes where the fence does not apply', () => {
  const aoi15Captured: Record<string, Aoi15Observation> = {}
  let aoi15Baseline: Record<string, Aoi15Observation> = {}
  const priorBurst = process.env.MULTITABLE_AI_TENANT_BURST_RPM

  beforeAll(async () => {
    rbacState.admin[AOI15_USER] = false
    rbacState.perms[AOI15_USER] = ['multitable:read', 'multitable:write']
    // Every request builds its own router, so each has a fresh burst window; the cap is only kept out of the way.
    process.env.MULTITABLE_AI_TENANT_BURST_RPM = '100000'
    univerMeta = await import('../../src/routes/univer-meta')
    loaders = await import('../../src/multitable/loaders')
    aiRoutes = await import('../../src/routes/multitable-ai')
    if (!AOI15_CAPTURE_TARGET) aoi15Baseline = JSON.parse(readFileSync(AOI15_BASELINE_PATH, 'utf8')) as Record<string, Aoi15Observation>
  }, 180_000)

  afterAll(() => {
    if (priorBurst === undefined) delete process.env.MULTITABLE_AI_TENANT_BURST_RPM
    else process.env.MULTITABLE_AI_TENANT_BURST_RPM = priorBurst
    if (AOI15_CAPTURE_TARGET) writeFileSync(AOI15_CAPTURE_TARGET, `${JSON.stringify(canonical(aoi15Captured), null, 2)}\n`, 'utf8')
  })

  it.runIf(Boolean(AOI15_CAPTURE_TARGET))('capture: records every AOI-15 case with the switch unset', async () => {
    setSwitch(undefined)
    for (const testCase of AOI15_CASES) aoi15Captured[testCase.key] = await observeAoi15(testCase)
    expect(Object.keys(aoi15Captured)).toHaveLength(AOI15_CASES.length)
  }, 120_000)

  it.skipIf(Boolean(AOI15_CAPTURE_TARGET))('the AOI-15 capture holds exactly the cases this file runs, none of them a registry read', () => {
    expect(Object.keys(aoi15Baseline).sort()).toEqual(AOI15_CASES.map((testCase) => testCase.key).sort())
    for (const entry of Object.values(aoi15Baseline)) expect(entry.statements.filter(isMirrorRegistryRead)).toEqual([])
    // Non-vacuous: the taint cases recomputed through the foreign sheet's readability, and the own-job cases answered.
    for (const [key, entry] of Object.entries(aoi15Baseline)) {
      if (key.startsWith('taint-')) {
        expect(entry.statements.some((statement) => statement.sql.startsWith('SELECT field_id, depends_on_field_id FROM formula_dependencies')), key).toBe(true)
        expect(JSON.stringify(entry.result), key).toContain(AOI15_FIELDS.formula)
      }
      if (/^job-(poll|rows):own-/.test(key)) expect((entry.result as { status: number }).status, key).toBe(200)
    }
  })

  const OFF_SPELLINGS: Array<[string, string | undefined]> = [
    ['unset', undefined], ['empty', ''], ['false', 'false'], ['leading blank', ' true'], ['trailing blank', 'true '],
    ['upper case', 'TRUE'], ['capitalized', 'True'], ['one', '1'], ['yes', 'yes'], ['on', 'on'],
  ]
  it.skipIf(Boolean(AOI15_CAPTURE_TARGET)).each(OFF_SPELLINGS)('A1 switch %s: every AOI-15 result and statement equals the capture', async (_name, value) => {
    for (const testCase of AOI15_CASES) {
      setSwitch(value)
      const observed = await observeAoi15(testCase)
      expect(JSON.stringify(observed), testCase.key).toBe(JSON.stringify(aoi15Baseline[testCase.key]))
    }
  }, 120_000)

  it.skipIf(Boolean(AOI15_CAPTURE_TARGET))('A2 switch on, no derived-shape sheet met: equal to the capture, no statement added', async () => {
    const untouched = AOI15_CASES.filter((testCase) => testCase.meets === 'ordinary')
    expect(untouched.length).toBeGreaterThan(0)
    for (const testCase of untouched) {
      setSwitch('true')
      const observed = await observeAoi15(testCase)
      expect(JSON.stringify(observed), testCase.key).toBe(JSON.stringify(aoi15Baseline[testCase.key]))
    }
  }, 120_000)

  it.skipIf(Boolean(AOI15_CAPTURE_TARGET))('A3 switch on, derived-shape sheet without a registry row: the same results; the gates\' reads plus exactly one for the new site', async () => {
    const candidates = AOI15_CASES.filter((testCase) => testCase.meets === 'derived')
    expect(candidates.some((testCase) => testCase.key.startsWith('taint-'))).toBe(true)
    expect(candidates.some((testCase) => testCase.key.startsWith('job-'))).toBe(true)
    for (const testCase of candidates) {
      setSwitch('true')
      const observed = await observeAoi15(testCase)
      const expected = aoi15Baseline[testCase.key]
      expect(JSON.stringify(observed.result), testCase.key).toBe(JSON.stringify(expected.result))
      const added = observed.statements.filter(isMirrorRegistryRead)
      expect(added, testCase.key).toHaveLength(testCase.registryReadsAdded)
      for (const statement of added) expect(statement.params[0], testCase.key).toEqual([DERIVED])
      const rest = observed.statements.filter((statement) => !isMirrorRegistryRead(statement))
      expect(JSON.stringify(rest), testCase.key).toBe(JSON.stringify(expected.statements))
    }
  }, 120_000)

  it.skipIf(Boolean(AOI15_CAPTURE_TARGET))('A4 control, switch on: a mirror of another organization taints the formulas over it and its job answers as an absent one', async () => {
    setSwitch('true')
    const recomputedKeys = (result: unknown) => (result as Array<{ data: Record<string, unknown> }>).flatMap((entry) => Object.keys(entry.data)).sort()
    // Taint: only the formula over the title alone is recomputed, for every access that is not the owner's, the same-base
    // opt-out included; the owning organization's access recomputes all three, as with a sheet that is not a mirror.
    for (const [tag, access] of AOI15_ACCESSES) {
      const fenced = await observeAoi15({ key: `mirror:${tag}`, meets: 'derived', registryReadsAdded: 0, run: () => aoi15Recompute('mirror', 'access', access) })
      expect(recomputedKeys(fenced.result), tag).toEqual([AOI15_FIELDS.formulaPlain])
    }
    const actor = await observeAoi15({ key: 'mirror:actor', meets: 'derived', registryReadsAdded: 0, run: () => aoi15Recompute('mirror', 'actor') })
    expect(recomputedKeys(actor.result), 'actor entry, no session').toEqual([AOI15_FIELDS.formulaPlain])
    const ownerAccess: ResolvedRequestAccess = { ...AOI15_ACCESSES[1][1], authenticatedTenantId: AOI15_OWNER_ORG }
    const owner = await observeAoi15({ key: 'mirror:owner', meets: 'derived', registryReadsAdded: 0, run: () => aoi15Recompute('mirror', 'access', ownerAccess) })
    expect(recomputedKeys(owner.result), 'owner').toEqual([AOI15_FIELDS.formula, AOI15_FIELDS.formulaOptOut, AOI15_FIELDS.formulaPlain].sort())
    // Jobs: every route answers the mirror job exactly as an absent job id, and reads nothing after the header.
    for (const route of AOI15_JOB_ROUTES) {
      for (const withOrg of [false, true]) {
        const absent = await observeAoi15({ key: 'absent', meets: 'ordinary', registryReadsAdded: 0, run: () => aoi15JobRequest(route, AOI15_MIRROR, 'aibulkjob_aoi15_absent', withOrg) })
        const fenced = await observeAoi15({ key: 'fenced', meets: 'derived', registryReadsAdded: 0, run: () => aoi15JobRequest(route, AOI15_MIRROR, 'aibulkjob_aoi15_mirror', withOrg) })
        const absentResult = absent.result as { status: number; body: string }
        expect(absentResult.status, route[0]).toBe(404)
        expect(fenced.result, `${route[0]} ${withOrg}`).toEqual({ ...absentResult, body: absentResult.body.split('aibulkjob_aoi15_absent').join('aibulkjob_aoi15_mirror') })
        expect(fenced.statements.map((statement) => statement.sql.includes(REGISTRY_TABLE) ? 'registry' : statement.sql), route[0])
          .toEqual([`SELECT * FROM ${AI_BULK_JOB_HEADER_TABLE} WHERE job_id = $1`, 'registry'])
      }
    }
  }, 120_000)
})

// ── A (continued): formula chains, the sheet copy, malformed registry rows, the job owner ────────────────────
//
// Three more things the two AOI-15 sites do under enforcement, and their identity where the fence does not apply:
//   - a relation-aggregation formula over a mirror the session may not read is a masked dependency for the formulas
//     of the sheet over it, directly or through other formulas of the sheet (`chain` sheets below: a RELLOOKUP over
//     the foreign sheet, a formula over it, and a formula over that one);
//   - a sheet copy's recompute (`recalculateAllFormulaFieldsForActor`) judges the lookups and rollups it hydrated with
//     the copier's verified claim, so the owning organization's copy keeps its formulas;
//   - a malformed registry row of the plugin refuses at both sites, and the owning organization's session reads its
//     own job.
// Recorded as above and compared with tests/fixtures/attendance-mirror-fence-off-aoi15-chain.json.
//
// PROVENANCE. That fixture was captured with `AOI15_CHAIN_CAPTURE_BASELINE=<path>` with packages/core-backend/src set to
// main 9a0d38b7b0's tree (the slice's src changes reverse-applied for the run, then restored): this part imports
// nothing the slice adds, so it ran there unchanged. The sha256 of the fixture is in the commit message.
//
//   A5  enforcement switch off, in every spelling that is not the exact literal: equal to the capture.
//   A6  switch on, nothing of the derived shape met: equal to the capture.
//   A7  switch on, a derived-shape sheet no plugin registered: the same results, and the registry reads added are the
//       gates' own plus exactly ONE per taint check (the gates' own, counted on main's src with the switch on: none for
//       the write and the actor entry, one for the chain copy, three for the lookup copy).
//   A8  control, switch on: a mirror of another organization and a malformed registry row, at both sites.

const AOI15_CHAIN_CAPTURE_TARGET = process.env.AOI15_CHAIN_CAPTURE_BASELINE
const AOI15_CHAIN_BASELINE_PATH = join(__dirname, '..', 'fixtures', 'attendance-mirror-fence-off-aoi15-chain.json')
/** A derived-shape id whose registry row of the plugin names the owner's attendance project and the records object,
 *  which do not derive this id: a malformed row. Synthetic. */
const AOI15_BROKEN = 'sheet_fedcba9876543210fedcba98'
const AOI15_CHAIN = {
  title: 'fld_aoi15c_title',
  link: 'fld_aoi15c_link',
  rel: 'fld_aoi15c_rel',
  chained: 'fld_aoi15c_chained',
  chained2: 'fld_aoi15c_chained2',
  plain: 'fld_aoi15c_plain',
} as const
type Aoi15FixForeign = 'plain' | 'derived' | 'mirror' | 'broken'
const AOI15_FIX_FOREIGN_SHEET: Record<Aoi15FixForeign, string> = { plain: PLAIN, derived: DERIVED, mirror: AOI15_MIRROR, broken: AOI15_BROKEN }
const aoi15ChainSource = (foreign: Aoi15FixForeign) => `sht_aoi15_chain_${foreign}`
const aoi15LookupSource = (foreign: Aoi15FixForeign) => (foreign === 'broken' ? 'sht_aoi15_source_broken' : AOI15_SOURCE[foreign])

/** A chain sheet's fields: a link to the foreign sheet, a relation lookup of its field, a formula over the title and
 *  the relation lookup, a formula over the title and that formula, and a formula over the title alone. */
function aoi15ChainFieldRows(foreignSheetId: string) {
  const formula = (id: string, name: string, expression: string, order: number) => ({ id, name, type: 'formula', property: { expression }, order })
  return [
    { id: AOI15_CHAIN.title, name: 'Title', type: 'string', property: {}, order: 0 },
    { id: AOI15_CHAIN.link, name: 'Link', type: 'link', property: { foreignSheetId }, order: 1 },
    formula(AOI15_CHAIN.rel, 'Relation lookup',
      `=RELLOOKUP("${AOI15_CHAIN.link}", "${AOI15_FOREIGN_FIELD}", "${AOI15_FOREIGN_FIELD}", "isNotEmpty", "x")`, 2),
    formula(AOI15_CHAIN.chained, 'Chained', `=CONCATENATE({${AOI15_CHAIN.title}}, {${AOI15_CHAIN.rel}})`, 3),
    formula(AOI15_CHAIN.chained2, 'Chained twice', `=CONCATENATE({${AOI15_CHAIN.title}}, {${AOI15_CHAIN.chained}})`, 4),
    formula(AOI15_CHAIN.plain, 'Plain', `={${AOI15_CHAIN.title}}`, 5),
  ]
}
const aoi15ChainStoredData = () => ({
  [AOI15_CHAIN.title]: 'synthetic title',
  [AOI15_CHAIN.link]: ['rec_aoi15_foreign'],
  [AOI15_CHAIN.rel]: 'stored relation value',
  [AOI15_CHAIN.chained]: 'stored chained value',
  [AOI15_CHAIN.chained2]: 'stored chained twice value',
  [AOI15_CHAIN.plain]: 'stored plain value',
})

/** source sheet id → its field rows and its stored row */
const AOI15_FIX_SOURCES = new Map<string, { fields: () => unknown[]; data: () => Record<string, unknown> }>()
for (const foreign of Object.keys(AOI15_FIX_FOREIGN_SHEET) as Aoi15FixForeign[]) {
  const foreignSheetId = AOI15_FIX_FOREIGN_SHEET[foreign]
  AOI15_FIX_SOURCES.set(aoi15ChainSource(foreign), { fields: () => aoi15ChainFieldRows(foreignSheetId), data: aoi15ChainStoredData })
  AOI15_FIX_SOURCES.set(aoi15LookupSource(foreign), { fields: () => aoi15LookupSheetFieldRows(foreignSheetId), data: aoi15StoredData })
}
const AOI15_FIX_JOBS: Record<string, Aoi15Job> = {
  aibulkjob_aoi15_broken: { sheetId: AOI15_BROKEN, actorId: AOI15_USER, status: 'queued' },
}

function aoi15FixAnswer(sql: string, params: unknown[]): { rows: unknown[]; rowCount: number } {
  if (sql.includes(REGISTRY_TABLE)) {
    const asked = (params[0] as string[] | undefined) ?? []
    if (params[1] !== MIRROR_PLUGIN) return rows([])
    const project = `${AOI15_OWNER_ORG}:attendance`
    return rows([
      ...(asked.includes(AOI15_MIRROR) ? [{ sheet_id: AOI15_MIRROR, project_id: project, object_id: 'attendance_report_records' }] : []),
      ...(asked.includes(AOI15_BROKEN) ? [{ sheet_id: AOI15_BROKEN, project_id: project, object_id: 'attendance_report_records' }] : []),
    ])
  }
  const id = params[0]
  const source = typeof id === 'string' ? AOI15_FIX_SOURCES.get(id) : undefined
  if (source || id === AOI15_BROKEN) {
    if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
      return rows([{ id, base_id: BASE_ID, name: `synthetic ${String(id).slice(0, 12)}`, description: null }])
    }
    if (sql === 'SELECT deleted_at FROM meta_sheets WHERE id = $1') return rows([{ deleted_at: null }])
    if (sql === 'SELECT id, base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') return rows([{ id, base_id: BASE_ID }])
    if (sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC') {
      return rows(source ? source.fields() : [{ id: AOI15_FOREIGN_FIELD, name: 'Target', type: 'string', property: {}, order: 0 }])
    }
  }
  // The stored row of a source sheet, as the copy's hydration and the record reloads read it.
  if (source && sql === 'SELECT id, version, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])') {
    return rows(((params[1] as string[] | undefined) ?? []).includes(AOI15_RECORD) ? [{ id: AOI15_RECORD, version: 1, data: source.data() }] : [])
  }
  const reloaded = typeof params[1] === 'string' ? AOI15_FIX_SOURCES.get(params[1]) : undefined
  if (reloaded && id === AOI15_RECORD && sql === 'SELECT id, data FROM meta_records WHERE id = $1 AND sheet_id = $2') {
    return rows([{ id: AOI15_RECORD, data: reloaded.data() }])
  }
  if (reloaded && id === AOI15_RECORD && sql === 'SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2') {
    return rows([{ data: reloaded.data() }])
  }
  if (sql === `SELECT * FROM ${AI_BULK_JOB_HEADER_TABLE} WHERE job_id = $1` && AOI15_FIX_JOBS[String(id)]) {
    const job = AOI15_FIX_JOBS[String(id)]
    return rows([{
      job_id: id, actor_id: job.actorId, sheet_id: job.sheetId, field_id: 'fld_aoi15_job_target', scope_fingerprint: 'sheet:all',
      status: job.status, total: 1, generated: 0, settled_cost: 0, quota_paused: false, aggregate: null, suspend_reason: null,
      commit_claim_id: null, created_at: new Date(T0), updated_at: new Date(T1), expires_at: null,
    }])
  }
  return aoi15Answer(sql, params)
}

async function aoi15FixQuery(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
  const text = collapse(sql)
  aoi15Recorded.push({ sql: text, params: JSON.parse(JSON.stringify(params)) as unknown[] })
  return aoi15FixAnswer(text, params)
}

type Aoi15FixEntry = 'patch' | 'actor' | 'copy'
/** A recompute of a source sheet through one of three entries: the write after its title changed (explicit
 *  authority), the same through the actor entry without a session, or the sheet copy's recompute of every formula
 *  (hydrating the lookups and rollups under `access`). */
async function aoi15FixRecompute(entry: Aoi15FixEntry, sourceId: string, access?: ResolvedRequestAccess) {
  const fields = await loaders.loadFieldsForSheet(async (sql: string, params?: unknown[]) => aoi15FixAnswer(collapse(sql), params ?? []), sourceId)
  const source = AOI15_FIX_SOURCES.get(sourceId)!
  const title = String((source.fields()[0] as { id: string }).id)
  const hydrated = new Map([[AOI15_RECORD, source.data()]])
  if (entry === 'patch') {
    return univerMeta.createRecoveryComputedHelpers(access!).recalculateFormulaFields(
      aoi15FixQuery as never, sourceId, fields as never, [AOI15_RECORD], [title], hydrated)
  }
  if (entry === 'actor') {
    return univerMeta.recalculateFormulaFieldsForActor(
      AOI15_USER, aoi15FixQuery as never, sourceId, fields as never, [AOI15_RECORD], [title], hydrated)
  }
  return univerMeta.recalculateAllFormulaFieldsForActor(
    access!.userId, aoi15FixQuery as never, sourceId, fields as never, [AOI15_RECORD], { hydrateLookupRollupFor: access })
}

function buildAoi15FixCases(): Aoi15Case[] {
  const cases: Aoi15Case[] = []
  for (const foreign of ['plain', 'derived'] as const) {
    const meets = foreign === 'derived' ? 'derived' : 'ordinary'
    const chain = aoi15ChainSource(foreign)
    const lookups = aoi15LookupSource(foreign)
    for (const [tag, access] of AOI15_ACCESSES) {
      // The write reaches the formulas over the title only, so the relation lookup is not a candidate: no gate runs in
      // the taint check, only the seal's read.
      cases.push({ key: `chain-patch:${tag}:${foreign}`, meets, registryReadsAdded: 1, run: () => aoi15FixRecompute('patch', chain, access) })
      // The copy recomputes every formula: gate 2 on the foreign sheet of the relation lookup, and the seal's read.
      cases.push({ key: `chain-copy:${tag}:${foreign}`, meets, registryReadsAdded: 2, run: () => aoi15FixRecompute('copy', chain, access) })
      // The copy hydrates the lookups first (two gate reads on the foreign sheet), then the taint check: gate 2 and the seal.
      cases.push({ key: `copy:${tag}:${foreign}`, meets, registryReadsAdded: 4, run: () => aoi15FixRecompute('copy', lookups, access) })
    }
    cases.push({ key: `chain-actor:${foreign}`, meets, registryReadsAdded: 1, run: () => aoi15FixRecompute('actor', chain) })
  }
  return cases
}

const AOI15_FIX_CASES = buildAoi15FixCases()

/** AOI-17: the field list the source walk reads under enforcement. A write or recompute that reaches only the formulas over
 *  the title still checks the relation lookup outside the candidates, so it reads the field list of the sheet that
 *  lookup reads. No other statement is added. */
const AOI17_FIELDS_SQL = 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC'
const aoi17WalkReads = (testCase: Aoi15Case) => /^chain-(patch|actor):/.test(testCase.key)
  ? [{ params: [testCase.key.endsWith(':derived') ? DERIVED : PLAIN], sql: AOI17_FIELDS_SQL }]
  : []
/** The statements of `observed` that are not the capture's, in order, when the capture's are a subsequence of it (null otherwise). */
function aoi17AddedStatements(captured: ReadonlyArray<{ sql: string; params: unknown[] }>, observed: ReadonlyArray<{ sql: string; params: unknown[] }>) {
  const added: Array<{ params: unknown[]; sql: string }> = []
  let next = 0
  for (const statement of observed) {
    if (next < captured.length && JSON.stringify(statement) === JSON.stringify(captured[next])) next += 1
    else added.push({ params: statement.params, sql: statement.sql })
  }
  return next === captured.length ? added : null
}

async function observeAoi15Fix(testCase: Aoi15Case): Promise<Aoi15Observation> {
  aoi15Recorded = []
  routeState.statements = []
  routeState.answer = (_channel, sql, params) => aoi15FixAnswer(collapse(sql), params).rows
  try {
    const result = await testCase.run()
    const statements = [...aoi15Recorded, ...routeState.statements]
    return canonical({ result, statements }) as Aoi15Observation
  } finally {
    aoi15Recorded = []
    routeState.statements = []
  }
}

describe('AOI-15 mirror fence — formula chains, the sheet copy, malformed registry rows and the job owner', () => {
  const fixCaptured: Record<string, Aoi15Observation> = {}
  let fixBaseline: Record<string, Aoi15Observation> = {}
  const priorBurst = process.env.MULTITABLE_AI_TENANT_BURST_RPM

  beforeAll(async () => {
    rbacState.admin[AOI15_USER] = false
    rbacState.perms[AOI15_USER] = ['multitable:read', 'multitable:write']
    process.env.MULTITABLE_AI_TENANT_BURST_RPM = '100000'
    univerMeta = await import('../../src/routes/univer-meta')
    loaders = await import('../../src/multitable/loaders')
    aiRoutes = await import('../../src/routes/multitable-ai')
    if (!AOI15_CHAIN_CAPTURE_TARGET) fixBaseline = JSON.parse(readFileSync(AOI15_CHAIN_BASELINE_PATH, 'utf8')) as Record<string, Aoi15Observation>
  }, 180_000)

  afterAll(() => {
    if (priorBurst === undefined) delete process.env.MULTITABLE_AI_TENANT_BURST_RPM
    else process.env.MULTITABLE_AI_TENANT_BURST_RPM = priorBurst
    if (AOI15_CHAIN_CAPTURE_TARGET) writeFileSync(AOI15_CHAIN_CAPTURE_TARGET, `${JSON.stringify(canonical(fixCaptured), null, 2)}\n`, 'utf8')
  })

  it.runIf(Boolean(AOI15_CHAIN_CAPTURE_TARGET))('capture: records every case of this part with the switch unset', async () => {
    setSwitch(undefined)
    for (const testCase of AOI15_FIX_CASES) fixCaptured[testCase.key] = await observeAoi15Fix(testCase)
    expect(Object.keys(fixCaptured)).toHaveLength(AOI15_FIX_CASES.length)
  }, 120_000)

  it.skipIf(Boolean(AOI15_CHAIN_CAPTURE_TARGET))('the capture of this part holds exactly its cases, none of them a registry read', () => {
    expect(Object.keys(fixBaseline).sort()).toEqual(AOI15_FIX_CASES.map((testCase) => testCase.key).sort())
    for (const entry of Object.values(fixBaseline)) expect(entry.statements.filter(isMirrorRegistryRead)).toEqual([])
    // Non-vacuous: every case recomputed formulas, the chain cases the formulas over the relation lookup among them.
    for (const [key, entry] of Object.entries(fixBaseline)) {
      const keys = JSON.stringify(entry.result)
      if (key.startsWith('chain-')) expect(keys, key).toContain(AOI15_CHAIN.chained2)
      else expect(keys, key).toContain(JSON.stringify(AOI15_FIELDS.formula))
    }
  })

  const OFF_SPELLINGS: Array<[string, string | undefined]> = [
    ['unset', undefined], ['empty', ''], ['false', 'false'], ['leading blank', ' true'], ['trailing blank', 'true '],
    ['upper case', 'TRUE'], ['capitalized', 'True'], ['one', '1'], ['yes', 'yes'], ['on', 'on'],
  ]
  it.skipIf(Boolean(AOI15_CHAIN_CAPTURE_TARGET)).each(OFF_SPELLINGS)('A5 switch %s: every result and statement equals the capture', async (_name, value) => {
    for (const testCase of AOI15_FIX_CASES) {
      setSwitch(value)
      const observed = await observeAoi15Fix(testCase)
      expect(JSON.stringify(observed), testCase.key).toBe(JSON.stringify(fixBaseline[testCase.key]))
    }
  }, 120_000)

  it.skipIf(Boolean(AOI15_CHAIN_CAPTURE_TARGET))('A6 switch on, no derived-shape sheet met: equal to the capture, no statement added but the source walk\'s field list (AOI-17)', async () => {
    const untouched = AOI15_FIX_CASES.filter((testCase) => testCase.meets === 'ordinary')
    expect(untouched.length).toBeGreaterThan(0)
    for (const testCase of untouched) {
      setSwitch('true')
      const observed = await observeAoi15Fix(testCase)
      const expected = fixBaseline[testCase.key]
      expect(JSON.stringify(observed.result), testCase.key).toBe(JSON.stringify(expected.result))
      expect(JSON.stringify(aoi17AddedStatements(expected.statements, observed.statements)), testCase.key).toBe(JSON.stringify(aoi17WalkReads(testCase)))
    }
  }, 120_000)

  it.skipIf(Boolean(AOI15_CHAIN_CAPTURE_TARGET))('A7 switch on, derived-shape sheet without a registry row: the same results; the gates\' reads plus exactly one per taint check', async () => {
    const candidates = AOI15_FIX_CASES.filter((testCase) => testCase.meets === 'derived')
    expect(candidates.length).toBeGreaterThan(0)
    for (const testCase of candidates) {
      setSwitch('true')
      const observed = await observeAoi15Fix(testCase)
      const expected = fixBaseline[testCase.key]
      expect(JSON.stringify(observed.result), testCase.key).toBe(JSON.stringify(expected.result))
      const added = observed.statements.filter(isMirrorRegistryRead)
      expect(added, testCase.key).toHaveLength(testCase.registryReadsAdded)
      for (const statement of added) expect(statement.params[0], testCase.key).toEqual([DERIVED])
      const rest = observed.statements.filter((statement) => !isMirrorRegistryRead(statement))
      expect(JSON.stringify(aoi17AddedStatements(expected.statements, rest)), testCase.key).toBe(JSON.stringify(aoi17WalkReads(testCase)))
    }
  }, 120_000)

  const recomputedKeys = (result: unknown) => (result as Array<{ data: Record<string, unknown> }>).flatMap((entry) => Object.keys(entry.data)).sort()
  const ownerAccess = (): ResolvedRequestAccess => ({ ...AOI15_ACCESSES[1][1], authenticatedTenantId: AOI15_OWNER_ORG })
  const recomputeOf = async (entry: Aoi15FixEntry, sourceId: string, access?: ResolvedRequestAccess) =>
    recomputedKeys((await observeAoi15Fix({ key: 'control', meets: 'derived', registryReadsAdded: 0, run: () => aoi15FixRecompute(entry, sourceId, access) })).result)

  it.skipIf(Boolean(AOI15_CHAIN_CAPTURE_TARGET))('A8 control, switch on: the formulas over a relation lookup of another organization\'s mirror are not recomputed, directly or through another formula', async () => {
    setSwitch('true')
    const chain = aoi15ChainSource('mirror')
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [tag, access] of AOI15_ACCESSES) {
      seen[`patch ${tag}`] = await recomputeOf('patch', chain, access)
      expected[`patch ${tag}`] = [AOI15_CHAIN.plain]
      seen[`copy ${tag}`] = await recomputeOf('copy', chain, access)
      expected[`copy ${tag}`] = [AOI15_CHAIN.plain]
    }
    seen.actor = await recomputeOf('actor', chain)
    expected.actor = [AOI15_CHAIN.plain]
    // The owning organization's write recomputes both formulas over the relation lookup, as with a sheet that is not a
    // mirror. Its copy resolves relation lookups without a session, so there the three stay sealed.
    seen['patch owner'] = await recomputeOf('patch', chain, ownerAccess())
    expected['patch owner'] = [AOI15_CHAIN.chained, AOI15_CHAIN.chained2, AOI15_CHAIN.plain].sort()
    seen['copy owner'] = await recomputeOf('copy', chain, ownerAccess())
    expected['copy owner'] = [AOI15_CHAIN.plain]
    expect(seen).toEqual(expected)
  }, 120_000)

  it.skipIf(Boolean(AOI15_CHAIN_CAPTURE_TARGET))('A8 control, switch on: the owning organization\'s sheet copy recomputes the formulas over its mirror\'s lookups; another organization\'s does not', async () => {
    setSwitch('true')
    const lookups = aoi15LookupSource('mirror')
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [tag, access] of AOI15_ACCESSES) {
      seen[tag] = await recomputeOf('copy', lookups, access)
      expected[tag] = [AOI15_FIELDS.formulaPlain]
    }
    seen.owner = await recomputeOf('copy', lookups, ownerAccess())
    expected.owner = [AOI15_FIELDS.formula, AOI15_FIELDS.formulaOptOut, AOI15_FIELDS.formulaPlain].sort()
    expect(seen).toEqual(expected)
  }, 120_000)

  it.skipIf(Boolean(AOI15_CHAIN_CAPTURE_TARGET))('A8 control, switch on: a malformed registry row of the plugin refuses at both sites, for the organization it names too', async () => {
    setSwitch('true')
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [tag, access] of [...AOI15_ACCESSES, ['owner', ownerAccess()] as [string, ResolvedRequestAccess]]) {
      seen[`lookups patch ${tag}`] = await recomputeOf('patch', aoi15LookupSource('broken'), access)
      expected[`lookups patch ${tag}`] = [AOI15_FIELDS.formulaPlain]
      seen[`chain patch ${tag}`] = await recomputeOf('patch', aoi15ChainSource('broken'), access)
      expected[`chain patch ${tag}`] = [AOI15_CHAIN.plain]
    }
    seen['lookups actor'] = await recomputeOf('actor', aoi15LookupSource('broken'))
    expected['lookups actor'] = [AOI15_FIELDS.formulaPlain]
    expect(seen).toEqual(expected)
    // Jobs: every route answers the job on that sheet exactly as an absent job id, and reads nothing after the header.
    for (const route of AOI15_JOB_ROUTES) {
      for (const withOrg of [false, true, AOI15_OWNER_ORG]) {
        const absent = await observeAoi15Fix({ key: 'absent', meets: 'ordinary', registryReadsAdded: 0, run: () => aoi15JobRequest(route, AOI15_BROKEN, 'aibulkjob_aoi15_absent', withOrg) })
        const fenced = await observeAoi15Fix({ key: 'broken', meets: 'derived', registryReadsAdded: 0, run: () => aoi15JobRequest(route, AOI15_BROKEN, 'aibulkjob_aoi15_broken', withOrg) })
        const absentResult = absent.result as { status: number; body: string }
        expect(absentResult.status, route[0]).toBe(404)
        expect(fenced.result, `${route[0]} ${withOrg}`).toEqual({ ...absentResult, body: absentResult.body.split('aibulkjob_aoi15_absent').join('aibulkjob_aoi15_broken') })
        expect(fenced.statements.map((statement) => statement.sql.includes(REGISTRY_TABLE) ? 'registry' : statement.sql), route[0])
          .toEqual([`SELECT * FROM ${AI_BULK_JOB_HEADER_TABLE} WHERE job_id = $1`, 'registry'])
      }
    }
  }, 120_000)

  it.skipIf(Boolean(AOI15_CHAIN_CAPTURE_TARGET))('A8 control, switch on: the creator whose session names the mirror\'s organization reads its job on the mirror', async () => {
    setSwitch('true')
    const seen: Record<string, unknown> = {}
    for (const route of AOI15_JOB_ROUTES.filter(([name]) => name === 'poll' || name === 'rows')) {
      const own = await observeAoi15Fix({ key: 'owner', meets: 'derived', registryReadsAdded: 0, run: () => aoi15JobRequest(route, AOI15_MIRROR, 'aibulkjob_aoi15_mirror', AOI15_OWNER_ORG) })
      const reply = own.result as { status: number; body: string }
      seen[route[0]] = { status: reply.status, names: reply.body.includes('aibulkjob_aoi15_mirror') || reply.body.includes(AOI15_RECORD) }
    }
    expect(seen).toEqual({ poll: { status: 200, names: true }, rows: { status: 200, names: true } })
  }, 120_000)
})

// A9: A chain sheet that ALSO carries a lookup of an
// ordinary sheet, so the taint check does not take its early branch: the write that reaches only the formulas over the
// relation lookup must still leave them alone.
describe('A9: a chain sheet with a lookup of an ordinary sheet next to the relation lookup of the mirror', () => {
  const MIXED = 'sht_aoi15_chain_mixed'
  const MIXED_LINK = 'fld_aoi15c_link_plain'
  const MIXED_LOOKUP = 'fld_aoi15c_lookup_plain'

  beforeAll(async () => {
    rbacState.admin[AOI15_USER] = false
    rbacState.perms[AOI15_USER] = ['multitable:read', 'multitable:write']
    univerMeta = await import('../../src/routes/univer-meta')
    loaders = await import('../../src/multitable/loaders')
    AOI15_FIX_SOURCES.set(MIXED, {
      fields: () => [
        ...aoi15ChainFieldRows(AOI15_MIRROR),
        { id: MIXED_LINK, name: 'Link plain', type: 'link', property: { foreignSheetId: PLAIN }, order: 6 },
        { id: MIXED_LOOKUP, name: 'Lookup plain', type: 'lookup',
          property: { linkFieldId: MIXED_LINK, targetFieldId: AOI15_FOREIGN_FIELD, foreignSheetId: PLAIN }, order: 7 },
      ],
      data: () => ({ ...aoi15ChainStoredData(), [MIXED_LINK]: ['rec_aoi15_foreign'] }),
    })
  }, 180_000)

  it('A9 switch on: the write recomputes neither formula over the relation lookup, except for the owning organization', async () => {
    setSwitch('true')
    const keysOf = (result: unknown) => (result as Array<{ data: Record<string, unknown> }>).flatMap((entry) => Object.keys(entry.data)).sort()
    const seen: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [tag, access] of AOI15_ACCESSES) {
      const observed = await observeAoi15Fix({ key: 'a9', meets: 'derived', registryReadsAdded: 0, run: () => aoi15FixRecompute('patch', MIXED, access) })
      seen[tag] = keysOf(observed.result)
      expected[tag] = [AOI15_CHAIN.plain]
    }
    const owner: ResolvedRequestAccess = { ...AOI15_ACCESSES[1][1], authenticatedTenantId: AOI15_OWNER_ORG }
    const observedOwner = await observeAoi15Fix({ key: 'a9', meets: 'derived', registryReadsAdded: 0, run: () => aoi15FixRecompute('patch', MIXED, owner) })
    seen.owner = keysOf(observedOwner.result)
    expected.owner = [AOI15_CHAIN.chained, AOI15_CHAIN.chained2, AOI15_CHAIN.plain].sort()
    expect(seen).toEqual(expected)
  }, 120_000)
})
