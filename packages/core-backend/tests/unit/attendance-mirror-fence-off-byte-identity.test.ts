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
 *   C1  enforcement switch off, in every spelling that is not the exact literal: equal to the capture.
 *   C2  switch on, client-id sheet: equal to the capture (no statement is added for an id that cannot be a
 *       host-derived sheet).
 *   C3  switch on, derived-shape sheet without a registry row of the attendance plugin: the same results, and
 *       exactly ONE more statement per call of a fenced gate — the registry read, asked only about the
 *       derived-shape ids. A gate that carries no fence adds none.
 *
 * Mock query, no database. Route-level identity is not captured here: this slice edits no route file.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const rbacState = vi.hoisted(() => ({ admin: {} as Record<string, boolean>, perms: {} as Record<string, string[]> }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: vi.fn(async (userId: string) => rbacState.admin[userId] === true),
  userHasPermission: vi.fn(async () => false),
  listUserPermissions: vi.fn(async (userId: string) => rbacState.perms[userId] ?? []),
  invalidateUserPerms: vi.fn(),
  getPermCacheStatus: vi.fn(),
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
