import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'

// What the attendance API answers a session that carries no organization.
//
// With ATTENDANCE_SESSION_ORG_ENFORCE_V1 on, the helpers that read the organization without the shared
// session-org resolver answer as it does, 403 SESSION_ORG_REQUIRED; the web pages offer the organization
// switcher on that code. With the switch off those helpers answer 403 FORBIDDEN 'Authenticated
// organization not found' (the record reads: 'Attendance access denied'), byte for byte.
// In those helpers the switch changes the code and the message only: who is refused, the 401 before it
// and the refusal of another organization after it (404 or 403, by the route) are the same in both
// positions. GET /api/attendance/requests/:id gives the older answer too, but is on the shared resolver,
// which words its 404 for another organization differently in the two positions.

const transactionMock = vi.fn()
const queryMock = vi.fn()
vi.mock('../../src/db/pg', () => ({
  query: (...args: unknown[]) => queryMock(...args),
  transaction: (...args: unknown[]) => transactionMock(...args),
  pool: { query: (...args: unknown[]) => queryMock(...args) },
}))
vi.mock('../../src/rbac/service', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/rbac/service')>(),
  isAdmin: vi.fn(async () => false),
  userHasPermission: vi.fn(async () => true),
}))
const { attendanceAdminRouter } = await import('../../src/routes/attendance-admin')

const require = createRequire(import.meta.url)
const repoRoot = resolve(__dirname, '../../../..')
const plugin = require('../../../../plugins/plugin-attendance/index.cjs')
const sessionOrg = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs')
const { resolveAttendanceFixedScheduleSelfRouteIdentity: resolveSelfIdentity } =
  require('../../../../plugins/plugin-attendance/lib/attendance-fixed-schedule-self-route-identity.cjs')
const { resolveAttendanceRecordReadIdentity } =
  require('../../../../plugins/plugin-attendance/lib/attendance-record-read-identity.cjs')

const SWITCH = 'ATTENDANCE_SESSION_ORG_ENFORCE_V1'
const OLD = '{"ok":false,"error":{"code":"FORBIDDEN","message":"Authenticated organization not found"}}'
const NEW = '{"ok":false,"error":{"code":"SESSION_ORG_REQUIRED","message":"An authenticated session organization is required"}}'
// The records, calendar and export reads word every refusal of theirs alike.
const OLD_RECORDS = '{"ok":false,"error":{"code":"FORBIDDEN","message":"Attendance access denied"}}'
const RECORD_READS = ['GET /api/attendance/records', 'GET /api/attendance/calendar', 'GET /api/attendance/export']
// These have no user check of their own: the permission wrapper, bypassed here, answers 401 before them.
const INTEGRATION_WRITES = ['POST /api/attendance/integrations', 'PUT /api/attendance/integrations/:id',
  'POST /api/attendance/integrations/:id/update', 'DELETE /api/attendance/integrations/:id']
const NO_USER = '{"ok":false,"error":{"code":"UNAUTHORIZED","message":"User ID not found"}}'
// On the shared resolver: its 404 for another organization has other words with the switch on.
const REQUEST_DETAIL = 'GET /api/attendance/requests/:id'
const ID = '11111111-1111-4111-8111-111111111111'
// The import upload routes write files.
const uploadDir = mkdtempSync(join(tmpdir(), 'attendance-session-org-missing-answer-'))
afterAll(() => rmSync(uploadDir, { recursive: true, force: true }))

type Handler = (req: unknown, res: unknown, next: () => void) => unknown
type Answer = { status: number; bytes: string }

async function activate(value: string) {
  vi.stubEnv(SWITCH, value)
  vi.stubEnv('RBAC_BYPASS', 'true')
  vi.stubEnv('ATTENDANCE_IMPORT_UPLOAD_DIR', uploadDir)
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network here') }))
  const sealed = sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE
  sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  const routes = new Map<string, Handler>()
  const refuse = async () => { throw new Error('no database here') }
  try {
    await plugin.activate({
      api: {
        database: { query: refuse, transaction: refuse },
        events: { emit() {} },
        http: { addRoute: (method: string, path: string, handler: Handler) => routes.set(method + ' ' + path, handler) },
      },
      services: {},
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    })
  } finally {
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = sealed
  }
  return routes
}

async function call(handler: Handler, input: Record<string, unknown>): Promise<Answer> {
  const answer: Answer = { status: 200, bytes: '' }
  const res = {
    headersSent: false,
    status(code: number) { answer.status = code; return this },
    json(body: unknown) { return this.send(JSON.stringify(body)) },
    send(bytes: string) { answer.bytes = String(bytes); this.headersSent = true; return this },
    setHeader() {}, set() { return this }, end() { return this }, once() { return this }, on() { return this },
  }
  try {
    await handler({
      params: { id: ID, groupId: ID, memberId: ID, userId: 'actor', key: 'k' },
      body: {}, query: {}, headers: {}, get: () => undefined, ip: '127.0.0.1', ...input,
    }, res, () => undefined)
  } catch (error) {
    // Some handlers let a database error out; the server answers it.
    return { status: 500, bytes: String(error) }
  }
  return answer
}

afterEach(async () => {
  await plugin.deactivate()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  queryMock.mockReset()
  transactionMock.mockReset()
})

const claimless = { user: { id: 'actor' } }
const bodies: Record<string, object> = {
  'POST /api/attendance/integrations': { name: 'n', type: 'dingtalk' },
  'PUT /api/attendance/integrations/:id': { name: 'n' },
  'POST /api/attendance/integrations/:id/update': { name: 'n' },
}

async function sweep(value: string, input: Record<string, unknown> & { body?: object }) {
  const answers: Record<string, Answer> = {}
  for (const [key, handler] of await activate(value)) {
    answers[key] = await call(handler, { ...input, body: { ...bodies[key], ...input.body } })
  }
  await plugin.deactivate()
  return answers
}
const answering = (answers: Record<string, Answer>, bytes: string) =>
  Object.keys(answers).filter(key => answers[key].status === 403 && answers[key].bytes === bytes)
async function olderRoutes() {
  const older = answering(await sweep('', claimless), OLD)
  expect(older.length).toBeGreaterThanOrEqual(100)
  return older
}

describe('plugin routes, every registration driven', () => {
  it('a session without an organization: the old answer with the switch off, the new one with it on', async () => {
    const off = await sweep('', claimless)
    const older = answering(off, OLD)
    // One route per place that refuses: the group routes, the fixed-schedule routes, the member's own
    // fixed-schedule read, the import routes, and the integration routes that call the org helper directly.
    expect(older).toEqual(expect.arrayContaining([
      'GET /api/attendance/shifts',
      'GET /api/attendance/groups/:groupId/fixed-schedule/effectiveness',
      'GET /api/attendance/groups/:groupId/fixed-schedule/effectiveness/me',
      'GET /api/attendance/import/batches',
      'POST /api/attendance/integrations',
    ]))
    expect(older.length).toBeGreaterThanOrEqual(100)
    expect(answering(off, NEW)).toEqual([])
    expect(answering(off, OLD_RECORDS).sort()).toEqual([...RECORD_READS].sort())
    older.push(...RECORD_READS)

    const on = await sweep('true', claimless)
    expect(Object.fromEntries(older.map(key => [key, on[key]])))
      .toEqual(Object.fromEntries(older.map(key => [key, { status: 403, bytes: NEW }])))
    expect([...answering(on, OLD), ...answering(on, OLD_RECORDS)]).toEqual([])
  }, 60_000)

  it.each([
    ['x-org-id', { headers: { 'x-org-id': 'org-a' } }],
    ['query orgId', { query: { orgId: 'org-a' } }],
    ['body orgId', { body: { orgId: 'org-a' } }],
  ])('naming an organization by %s does not stand in for the missing one, in both positions', async (_name, selector) => {
    const older = await olderRoutes()
    for (const [value, bytes, recordBytes] of [['', OLD, OLD_RECORDS], ['true', NEW, NEW]]) {
      const answers = await sweep(value, { ...claimless, ...selector })
      expect(Object.fromEntries([...older, ...RECORD_READS].map(key => [key, answers[key]]))).toEqual(Object.fromEntries([
        ...older.map(key => [key, { status: 403, bytes }]),
        ...RECORD_READS.map(key => [key, { status: 403, bytes: recordBytes }]),
      ]))
    }
  }, 60_000)

  it("only the exact literal 'true' changes the answer", async () => {
    const older = await olderRoutes()
    expect(answering(await sweep('TRUE', claimless), OLD)).toEqual(older)
  }, 60_000)

  it('no user is 401 before, another organization is refused after, in both positions; a session with an organization is served alike', async () => {
    const older = await olderRoutes()
    expect(older).toContain(REQUEST_DETAIL)
    const session = { user: { id: 'actor' }, authenticatedTenantId: 'org-a' }
    for (const [name, input, expected] of [
      ['no user', { user: undefined, headers: { 'x-user-id': 'actor' } }, (a: Answer) => a.status === 401 && a.bytes === NO_USER],
      ['another organization', { ...session, headers: { 'x-org-id': 'org-b' } }, (a: Answer) => a.status === 404 || a.status === 403],
      ['own organization', session, (a: Answer) => a.bytes !== OLD && a.bytes !== NEW],
    ] as const) {
      const off = await sweep('', input)
      const on = await sweep('true', input)
      for (const key of older) {
        if (name === 'no user' && INTEGRATION_WRITES.includes(key)) {
          expect([off[key].bytes, on[key].bytes], name + ' ' + key).toEqual([OLD, NEW])
          continue
        }
        if (name === 'another organization' && key === REQUEST_DETAIL) {
          expect([off[key], on[key]]).toEqual(['Group not found', 'Organization not found'].map(message => (
            { status: 404, bytes: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message } }) })))
          continue
        }
        expect(on[key], name + ' ' + key).toEqual(off[key])
        expect(expected(on[key]), name + ' ' + key + ' ' + JSON.stringify(on[key])).toBe(true)
      }
      for (const key of RECORD_READS) {
        expect(on[key], name + ' ' + key).toEqual(off[key])
        expect(on[key].bytes, name + ' ' + key).not.toBe(NEW)
      }
    }
  }, 120_000)

  it('an organization read from user.orgId or user.workspaceId is not a missing one, in both positions', async () => {
    const older = (await olderRoutes()).filter(key => key !== REQUEST_DETAIL)
    for (const user of [{ id: 'actor', orgId: 'org-a' }, { id: 'actor', workspaceId: 'org-a' }]) {
      const off = await sweep('', { user })
      const on = await sweep('true', { user })
      for (const key of older) {
        expect(on[key], key).toEqual(off[key])
        expect([OLD, NEW], key).not.toContain(on[key].bytes)
      }
    }
  }, 120_000)

  it.each([['', 'true', OLD, OLD_RECORDS], ['true', '', NEW, NEW]])(
    'activated with switch %j, a later %j in the environment does not change the answer',
    async (activated, later, bytes, recordBytes) => {
      const routes = await activate(activated)
      vi.stubEnv(SWITCH, later)
      for (const key of [
        'GET /api/attendance/shifts',
        'GET /api/attendance/groups/:groupId/fixed-schedule/effectiveness',
        'GET /api/attendance/groups/:groupId/fixed-schedule/effectiveness/me',
        'GET /api/attendance/import/batches',
        'GET /api/attendance/integrations',
      ]) expect(await call(routes.get(key)!, claimless), key).toEqual({ status: 403, bytes })
      for (const key of RECORD_READS) {
        expect(await call(routes.get(key)!, claimless), key).toEqual({ status: 403, bytes: recordBytes })
      }
    })
})

describe('the identity of the member fixed-schedule read', () => {
  const input = { authenticatedUserId: 'actor', authenticatedOrgId: null, body: {}, query: {}, headers: {} }
  it('takes the switch as a value and keeps the 401 first', () => {
    expect(resolveSelfIdentity({ ...input, sessionOrgEnforced: true })).toEqual({
      ok: false, status: 403, code: 'SESSION_ORG_REQUIRED', message: 'An authenticated session organization is required',
    })
    for (const sessionOrgEnforced of [undefined, false, 'true']) {
      expect(resolveSelfIdentity({ ...input, sessionOrgEnforced })).toEqual({
        ok: false, status: 403, code: 'FORBIDDEN', message: 'Authenticated organization not found',
      })
    }
    expect(resolveSelfIdentity({ ...input, authenticatedUserId: null, sessionOrgEnforced: true })).toMatchObject({ status: 401 })
    expect(resolveSelfIdentity({ ...input, authenticatedOrgId: 'org-a', sessionOrgEnforced: true }))
      .toEqual({ ok: true, userId: 'actor', orgId: 'org-a' })
  })
})

it('the identity of the record reads takes only the boolean true as enforcement', () => {
  const refusal = (enforced: unknown) => {
    const answer = { status: 0, bytes: '' }
    const res = {
      status(code: number) { answer.status = code; return this },
      json(body: unknown) { answer.bytes = JSON.stringify(body) },
    }
    expect(resolveAttendanceRecordReadIdentity({ ...claimless, headers: {} }, res, enforced)).toBeNull()
    return answer
  }
  expect(refusal(true)).toEqual({ status: 403, bytes: NEW })
  for (const enforced of [undefined, false, 'true', 1]) {
    expect(refusal(enforced)).toEqual({ status: 403, bytes: OLD_RECORDS })
  }
})

describe('GET /api/attendance/groups/:groupId/effective-policy (served by the core)', () => {
  const pinned = usePinnedServer()
  async function read(user: Record<string, unknown> | undefined, headers: Record<string, string> = {}) {
    const app = express()
    app.use((req, _res, next) => { Object.assign(req, { user }); next() })
    app.use(attendanceAdminRouter())
    pinned.setApp(app)
    const res = await request(pinned.url()).get(`/api/attendance/groups/${ID}/effective-policy`).set(headers)
    return { status: res.status, bytes: res.text }
  }

  it.each([['', OLD], ['TRUE', OLD], ['true', NEW]])('switch %j: a session without an organization', async (value, bytes) => {
    vi.stubEnv(SWITCH, value)
    expect(await read({ id: 'actor' })).toEqual({ status: 403, bytes })
    expect(await read({ id: 'actor' }, { 'x-org-id': 'org-a' })).toEqual({ status: 403, bytes })
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it.each(['', 'true'])('switch %j: 401 without a user, 403 for another organization, served with an organization', async value => {
    vi.stubEnv(SWITCH, value)
    transactionMock.mockRejectedValue(new Error('reached the aggregate'))
    expect((await read(undefined)).status).toBe(401)
    expect(await read({ id: ' ' })).toEqual({
      status: 401, bytes: '{"ok":false,"error":{"code":"UNAUTHENTICATED","message":"Authentication required"}}',
    })
    expect(await read({ id: 'actor', orgId: 'org-a' }, { 'x-org-id': 'org-b' })).toEqual({
      status: 403, bytes: '{"ok":false,"error":{"code":"FORBIDDEN","message":"Insufficient permissions"}}',
    })
    expect(transactionMock).not.toHaveBeenCalled()
    await read({ id: 'actor', orgId: 'org-a' })
    expect(transactionMock).toHaveBeenCalledTimes(1)
  })
})

it('the old message is written in one helper; every other place is listed with its reason', () => {
  const EXPECTED: Record<string, string> = {
    'plugins/plugin-attendance/lib/attendance-session-org.cjs':
      'the helper: attendanceSessionOrgMissingRefusalV1 picks the old or the new answer by the switch',
    'packages/core-backend/src/routes/approvals.ts':
      'GET /api/approvals, not an attendance route: it always sends the code SESSION_ORG_REQUIRED and has no switch',
  }
  const files = execFileSync('git', ['ls-files', '-z', '--', 'plugins/plugin-attendance', 'packages/core-backend/src'], {
    cwd: repoRoot, maxBuffer: 16 * 1024 * 1024,
  }).toString('utf8').split('\0').filter(file => /\.(?:[cm]?[jt]s|json|inc)$/.test(file) && !/\.(?:test|spec)\./.test(file))
  expect(files).toContain('plugins/plugin-attendance/index.cjs')
  const hits = files.flatMap(file =>
    [...readFileSync(resolve(repoRoot, file), 'utf8').matchAll(/Authenticated organization not found/gi)].map(() => file))
  expect(hits.sort()).toEqual(Object.keys(EXPECTED).sort())
})
