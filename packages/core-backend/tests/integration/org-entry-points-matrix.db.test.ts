/**
 * MO-S2a entry matrix (ADR v5 C.1): the manifest's rows asked on a real database with two organizations, through a real
 * server in strict mode. One case per row, named by its case id.
 *
 * - Every session row: a session without an organization and a session of a suspended one are refused (⑧).
 * - Every platform row: a member who is not a platform administrator is refused.
 * - Data rows with objects: ① ② ③ another organization's member, ④ the same naming the object's organization, ⑤ ⑥ a
 *   platform administrator of another organization, ⑦ someone who moved away. A sealed row lets nobody through and tells
 *   nobody that the object is there: it answers as it does for an object nobody has. A gap row lets through, or tells,
 *   exactly who matrix-expectations.ts says, so the leak is seen and not assumed. ④ is asked of the reads and of the
 *   sealed writes; a write against a gap row already shows its crossing without it.
 *
 * A row entered with a token or a ticket is asked with a forged and with a genuine one (entry-points/credentials.ts).
 * A read is preceded by the same request from the object's owner: a probe that cannot see the object proves nothing and
 * reds. A write is judged by the database, not by its status: see entry-points/sealed-writes.ts for what a refusal and
 * its control have to show. That the manifest names every entry is tests/unit/org-entry-points-closed-world.guard.test.ts.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { STRICT_SESSION_ORG_EXEMPT_ENDPOINTS, STRICT_SESSION_ORG_EXEMPT_PREFIXES } from '../../src/routes/strict-session-org-middleware'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type ObjectSet, type OrgObjects, type Reply } from '../helpers/multi-org-fixture'
import { CONNECTION_READS, CONNECTION_WRITES, disconnectSources } from '../org-isolation/entry-points/connection-cases'
import { CREDENTIAL_CASES, EMBED_ENV } from '../org-isolation/entry-points/credentials'
import { concretePath } from '../org-isolation/entry-points/gate'
import { MULTITABLE_READS, learningDay, openMultitable, type Multitable, type MultitableRead } from '../org-isolation/entry-points/multitable-objects'
import { MULTITABLE_WRITES } from '../org-isolation/entry-points/multitable-writes'
import { namedInputError } from '../org-isolation/entry-points/named-inputs'
import {
  ACTOR_TARGET, CROSSINGS, NAMINGS, OPEN_WRITE_PROBES, OWNERS, aboutNobody, bodyAboutNobody, injectOrg, nameOrg, namedOnTheWire, probeUrl,
  saysWithoutIds, writeRequest, type Leak, type Naming,
} from '../org-isolation/entry-points/probes'
import { RECOVERY_READS, RECOVERY_WRITES } from '../org-isolation/entry-points/recovery-cases'
import { entryRows, httpRows, type EntryRow } from '../org-isolation/entry-points/rows'
import { SEALED_WRITES as FIRST_WRITES, type SealedWrite } from '../org-isolation/entry-points/sealed-writes'
import { gone, snapshot } from '../org-isolation/entry-points/state'
import { REFERENCE_READS, REFERENCE_WRITES } from '../org-isolation/entry-points/reference-cases'
import { TABLE_TOOL_WRITES } from '../org-isolation/entry-points/table-tool-writes'
import { OPEN_WRITE_CASES, READ_CASES, SEALED_WRITE_CASES } from '../org-isolation/manifests/matrix-expectations'

// The seal open, as MO-S3 will leave it. The server factory's override reaches the gate and the mode it records on each
// request, but not the directory administration routers: production mounts them with no options, and they ask the
// switch and the seal themselves. Without this they stay in compatibility mode here and their sealed rows prove nothing.
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

// The same model administrators exercise a route, its alias and each input form.
// Give each case its own window. The real limiter still counts the request and its controls together.
const assistantWindows = vi.hoisted(() => new Set<() => void>())
vi.mock('../../src/middleware/rate-limiter', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/middleware/rate-limiter')>()
  const create: typeof actual.createRateLimiter = options => {
    const middleware = actual.createRateLimiter(options)
    if (options.keyPrefix.startsWith('business-assistant-')) {
      assistantWindows.add(() => middleware._memoryStore._map.clear())
    }
    return middleware
  }
  return { ...actual, createRateLimiter: create }
})

// DingTalk itself, behind the fixture's directory connections and both DingTalk sign-ins: no network.
vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('s2a: not an issued code', null)) }
})

// The language model an organization chooses for itself. The deployment's own is a server of this process (openMultitable).
vi.mock('../../src/services/qian-endpoints', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/qian-endpoints')>(),
  qianFetch: (await import('../org-isolation/entry-points/fake-model')).fakeModelFetch,
}))

// The authorization-operation routes sit behind an input fence that opens only on a schema it was measured on, which
// the scratch database is not: left closed, the answer is 503 before anyone's authority is looked at.
vi.mock('../../src/admin/authorization-operation-fence', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/admin/authorization-operation-fence')>(),
  assertAuthorizationOperationReadReady: async () => true,
  acquireAuthorizationOperationFence: async () => undefined,
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-entry-points-matrix.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

const rows = httpRows()
const byKey = new Map(entryRows().map(row => [row.key, row]))
const rowOf = (key: string): EntryRow => {
  const row = byKey.get(key)
  if (!row) throw new Error(`no manifest row: ${key}`)
  return row
}
/** A second registration of the same method and path never answers. */
const reachable = (row: EntryRow): boolean => !/ #\d+$/.test(row.key)

/** E-learning is mounted above the global gate and refuses for itself: the gate drops a claim that no longer passes. */
const MOUNTED_ABOVE_THE_GATE = ['/api/elearning/', '/api/elearning-app/']

const gateExempt = (row: EntryRow): boolean => {
  const method = row.kind === 'override' ? 'DELETE' : row.method!
  return STRICT_SESSION_ORG_EXEMPT_PREFIXES.some(prefix => row.path === prefix || row.path!.startsWith(`${prefix}/`))
    || STRICT_SESSION_ORG_EXEMPT_ENDPOINTS.some(([m, p]) => m === method && p === row.path)
}
/** The gate's exceptions (MO-S1), row by row: a new one reds here. The first group concerns only the caller. */
const SESSION_ENDPOINTS = [
  'GET /api/auth/me', 'GET /api/auth/session-orgs', 'GET /api/auth/verify', 'POST /api/auth/logout',
  'POST /api/auth/password/change', 'POST /api/auth/session-org',
]
const PLATFORM_COMMANDS = [
  'GET /api/admin/orgs', 'POST /api/admin/orgs', 'POST /api/admin/orgs/registry/close', 'POST /api/admin/orgs/rules/single-home',
  'POST /api/admin/orgs/:orgId/suspend',
  'POST /api/admin/orgs/:orgId/resume', 'POST /api/admin/orgs/:orgId/close', 'GET /api/admin/directory/sources',
  'GET /api/admin/directory/sources/readiness', 'POST /api/admin/directory/sources/enforcement',
  'POST /api/admin/directory/sources/:sourceId/unbind', 'POST /api/admin/directory/sources/:sourceId/rebind',
  'DELETE /api/admin/directory/sources/:sourceId', 'OVERRIDE DELETE /api/admin/directory/sources/:sourceId',
]

const sessionRows = rows.filter(row => (row.kind === 'route' || row.kind === 'override') && row.auth === 'session' && reachable(row))
const gatedRows = sessionRows.filter(row => !gateExempt(row))
const platformRows = rows.filter(row => (row.kind === 'route' || row.kind === 'override') && row.status === 'platform' && reachable(row))

/** Platform rows with cases of their own below: each needs a request the route takes before it can refuse the caller. */
const PREVIEW = 'POST /api/admin/authorization-operations/preview'
const COMMIT = 'POST /api/admin/authorization-operations'
const RECEIPT = 'GET /api/admin/authorization-operations/:clientOperationId'
const AUTHORIZATION_OPERATIONS: readonly string[] = [PREVIEW, COMMIT, RECEIPT]

const SEALED_WRITES: Readonly<Record<string, SealedWrite>> = {
  ...FIRST_WRITES, ...MULTITABLE_WRITES, ...TABLE_TOOL_WRITES, ...RECOVERY_WRITES, ...CONNECTION_WRITES, ...REFERENCE_WRITES,
}
const WRITE_LEAKS = ['b', 'injected', 'admin', 'moved'] as const
const leaksOf = ({ leaks }: SealedWrite) => WRITE_LEAKS.filter(leak => !leaks || leaks.includes(leak === 'injected' ? 'b' : leak))
const READS: Readonly<Record<string, MultitableRead>> = { ...MULTITABLE_READS, ...RECOVERY_READS, ...CONNECTION_READS, ...REFERENCE_READS }
const readOf = (row: EntryRow): MultitableRead | undefined => READS[row.aliasOf ?? row.key]

const ok = (reply: Reply): boolean => reply.status >= 200 && reply.status < 300
const describeReply = (reply: Reply): string => `${reply.status} ${reply.code ?? ''} ${reply.text.slice(0, 200)}`

/**
 * A multitable object outside the organization does not exist: 404 with this code, never a 403 about rights nobody has
 * over something that is not there. The routes with a word of their own for it:
 */
type AbsentAnswer = readonly [status: number, code: string]
const ABSENT: AbsentAnswer = [404, 'NOT_FOUND']
const ABSENT_IN_OTHER_WORDS: ReadonlyArray<readonly [path: RegExp, answer: AbsentAnswer]> = [
  [/^\/api\/multitable\/sheets\/:sheetId\/records\/:recordId\/tasks$/, [404, 'RECORD_NOT_FOUND']],
  [/^\/api\/multitable\/sheets\/:sheetId\/records\/:recordId\/approvals$/, [404, 'RECORD_APPROVAL_RECORD_NOT_FOUND']],
  [/\/business-assistant\/model-center\/models\/:id$/, [404, 'MODEL_NOT_FOUND']],
  [/^\/api\/elearning\/admin\/analytics\/.*\/multitable$/, [404, 'not_found']],
]
/** What a row of these slices answers about an object of another organization; undefined for the rows of others. */
const ABSENT_IS_ABSENT: ReadonlySet<string> = new Set(['MO-H1', 'MO-H2', 'MO-H14', 'MO-H16'])
const absentAnswerOf = (row: EntryRow): AbsentAnswer | undefined =>
  ABSENT_IS_ABSENT.has(row.owner) ? ABSENT_IN_OTHER_WORDS.find(([path]) => path.test(row.path!))?.[1] ?? ABSENT : undefined
/** E-learning says `{ error: CODE }`. */
const answerOf = (reply: Reply): readonly [number, unknown] => [reply.status, reply.code ?? reply.data?.error]

suite('MO-S2a entry matrix: two organizations, strict mode', () => {
  let fx: MultiOrgFixture
  /** Read before the move: could the person to be moved see their own object through this row? */
  const moverSaw = new Map<string, boolean>()

  /** The set's objects, with those the row's case has of its own over them; made once. */
  const madeFor = new Map<string, Promise<OrgObjects>>()
  function objectsOf(row: EntryRow, set: ObjectSet): Promise<OrgObjects> {
    const make = async (): Promise<OrgObjects> => {
      const { marker, ids } = fx.objects[set]
      return { marker, ids: { ...ids, ...await (SEALED_WRITES[row.key] ?? readOf(row))?.objects?.(fx, set) } }
    }
    const key = `${row.key} ${set}`
    const found = madeFor.get(key) ?? make()
    madeFor.set(key, found)
    return found
  }

  /** The reply carries the object: a path that names it is answered at all, a list shows its marker. */
  function carries(row: EntryRow, reply: Reply, byId: boolean, objects: OrgObjects): boolean {
    const shows = readOf(row)?.shows
    if (shows) return ok(reply) && shows(reply, objects)
    return byId ? ok(reply) : reply.text.includes(objects.marker)
  }
  async function sees(actor: ActorKey, row: EntryRow, set: ObjectSet): Promise<boolean> {
    const objects = await objectsOf(row, set)
    const target = probeUrl(row.path!, objects)
    if (!target) return false
    const reply = await fx.call(actor, 'GET', target.url)
    return ok(reply) && carries(row, reply, target.byId, objects)
  }
  async function ownerSees(row: EntryRow, set: ObjectSet): Promise<boolean> {
    for (const owner of OWNERS[set]) if (await sees(owner, row, set)) return true
    return false
  }

  const envBefore: Record<string, string | undefined> = {}
  let multitable: Multitable | undefined

  beforeAll(async () => {
    const { env: switches, archive } = multitable = await openMultitable()
    // The embed routes read their key per request; the fixture leaves these alone.
    const env = { ...switches, ...EMBED_ENV, SECURITY_ACTION_PROOF_ENABLED: 'true' }
    for (const key of [...Object.keys(env), 'PLM_EMBED_DATA_SOURCE_ID']) envBefore[key] = process.env[key]
    Object.assign(process.env, env)
    delete process.env.PLM_EMBED_DATA_SOURCE_ID
    fx = await createMultiOrgFixture(baseUrl!, { createRecoveryArchiveComposition: () => archive })
    // The e-learning plugin projects waiting statistics into their tables once a minute, on its own. This suite compares
    // rows before and after a refused request, so that task does not run here; what it does has a case of its own below.
    const producer = createRequire(__filename)(path.resolve(__dirname, '../../../../plugins/plugin-elearning/lib/stats-daily-producer-runtime.cjs'))
    expect(producer.getStatsDailyProducerRuntimeState().running).toBe(true)
    producer.stopStatsDailyProducerRuntime()
    // While they still belong to `a`: what the person to be moved sees, and what they make for the writes.
    for (const key of Object.keys(READ_CASES)) moverSaw.set(key, await sees('moved', rowOf(key), 'mover'))
    for (const [key, probe] of Object.entries(SEALED_WRITES)) if (leaksOf(probe).includes('moved')) await objectsOf(rowOf(key), 'mover')
    await fx.moveMover()
  }, 600_000)

  afterAll(async () => {
    if (fx) await disconnectSources().finally(() => fx.close())
    await multitable?.close()
    for (const [key, value] of Object.entries(envBefore)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }, 120_000)

  describe('⑧ and no organization: every session row is refused at the gate', () => {
    it.each(gatedRows.map(row => [row.caseId, row] as const))('%s', async (_name, row) => {
      const { method, headers } = writeRequest(row.method === '_ALL' ? { kind: row.kind, method: 'GET' } : row)
      const aboveGate = MOUNTED_ABOVE_THE_GATE.some(prefix => row.path!.startsWith(prefix))
      const expected = aboveGate
        ? { noOrg: '403 ORG_CONTEXT_REQUIRED', suspended: '403 ORG_CONTEXT_REQUIRED' }
        : { noOrg: '403 SESSION_ORG_REQUIRED', suspended: '403 ORG_NOT_ACTIVE' }
      const answers: Record<string, string> = {}
      for (const actor of ['noOrg', 'suspended'] as const) {
        const reply = await fx.call(actor, method, concretePath(row.path!), { headers, body: method === 'GET' ? undefined : {} })
        // The e-learning refusal is `{ error: CODE }`.
        answers[actor] = `${reply.status} ${reply.code ?? reply.data?.error ?? ''}`
      }
      expect(answers).toEqual(expected)
    })

    it('session endpoints and platform commands are the only rows the gate lets pass', () => {
      expect(sessionRows.filter(gateExempt).map(row => row.key).sort()).toEqual([...SESSION_ENDPOINTS, ...PLATFORM_COMMANDS].sort())
    })

    it.each(PLATFORM_COMMANDS.map(key => [rowOf(key).caseId, key] as const))('%s refuses a member who is not a platform administrator', async (_name, key) => {
      const row = rowOf(key)
      const { method, headers } = writeRequest(row)
      const reply = await fx.call('bMember', method, concretePath(row.path!), { headers, body: method === 'GET' ? undefined : {} })
      expect([401, 403], describeReply(reply)).toContain(reply.status)
    })
  })

  describe('platform rows refuse a member who is not a platform administrator', () => {
    const plain = platformRows.filter(row => !AUTHORIZATION_OPERATIONS.includes(row.key))
    it.each(plain.map(row => [row.caseId, row] as const))('%s', async (_name, row) => {
      const { method, headers } = writeRequest(row)
      const body = method === 'GET' ? undefined : await platformBody(row.key)
      const reply = await fx.call('bMember', method, concretePath(row.path!), { headers, body })
      expect([401, 403], describeReply(reply)).toContain(reply.status)
    })

    // Preview, commit and receipt of one operation, in that order: each needs what the one before produced.
    describe('authorization operations', () => {
      const clientOperationId = randomUUID()
      const operation = (): Record<string, unknown> => ({
        targetUserId: fx.targets.users.localAccount, action: { kind: 'role.assign', roleId: 'user' }, admissionChanges: [], reason: 'mo-s2a',
      })
      let expectedVersion = ''
      const assigned = async (): Promise<number> => (await fx.db.query(
        `SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = 'user'`, [fx.targets.users.localAccount])).rowCount ?? 0
      const refused = (reply: Reply): void => expect([reply.status, reply.code], describeReply(reply)).toEqual([403, 'FORBIDDEN'])

      it(rowOf(PREVIEW).caseId, async () => {
        expect(rowOf(PREVIEW).status).toBe('platform')
        refused(await fx.call('bMember', 'POST', '/api/admin/authorization-operations/preview', { body: operation() }))
        const control = await fx.call('aAdmin', 'POST', '/api/admin/authorization-operations/preview', { body: operation() })
        expect(control.status, describeReply(control)).toBe(200)
        expectedVersion = control.data.expectedVersion
      })

      it(rowOf(COMMIT).caseId, async () => {
        const body = { ...operation(), clientOperationId, expectedVersion }
        const before = await assigned()
        refused(await fx.call('bMember', 'POST', '/api/admin/authorization-operations', { body }))
        expect(await assigned(), 'refused, yet the role was given').toBe(before)
        const control = await fx.call('aAdmin', 'POST', '/api/admin/authorization-operations', { body })
        expect(control.status, describeReply(control)).toBe(200)
        expect(await assigned()).toBe(1)
      })

      it(rowOf(RECEIPT).caseId, async () => {
        const route = `/api/admin/authorization-operations/${clientOperationId}`
        refused(await fx.call('bMember', 'GET', route))
        const control = await fx.call('aAdmin', 'GET', route)
        expect([control.status, control.data?.status], describeReply(control)).toEqual([200, 'committed'])
      })
    })
  })

  /** A body the permission writes accept, so the answer comes from authorization and not from validation. */
  async function platformBody(key: string): Promise<unknown> {
    if (/^POST \/api\/permissions\/(grant|revoke|legacy\/revoke)$/.test(key)) {
      return { userId: fx.users.aMember, permission: 'multitable:read' }
    }
    if (key === 'POST /api/admin/permission-templates/apply') {
      const listed = await fx.call('aAdmin', 'GET', '/api/admin/permission-templates')
      const templates = listed.data?.data?.items ?? listed.data?.items ?? listed.data?.data ?? []
      return { userId: fx.users.aMember, templateId: templates[0]?.id }
    }
    return {}
  }

  it('every other word for an absent object belongs to a row', () => {
    for (const [path] of ABSENT_IN_OTHER_WORDS) expect(rows.some(row => row.owner === 'MO-H1' && path.test(row.path!)), String(path)).toBe(true)
  })

  describe('reads', () => {
    it.each(Object.keys(READ_CASES).map(key => [rowOf(key).caseId, key] as const))('%s', async (_name, key) => {
      const row = rowOf(key)
      const asked: Leak[] = []
      const through: Leak[] = []
      const told: Leak[] = []
      const candidates: Leak[] = row.kind === 'token' ? ['token'] : ['b', 'injected', 'admin', 'moved']
      for (const leak of candidates) {
        const set: ObjectSet = leak === 'token' ? 'a' : ACTOR_TARGET[leak].set
        const control = leak === 'moved' ? moverSaw.get(key) === true : await ownerSees(row, set)
        if (!control) continue
        asked.push(leak)
        const objects = await objectsOf(row, set)
        const target = probeUrl(row.path!, objects)!
        const { url, headers } = leak === 'injected' ? injectOrg(target, fx.orgs.a)
          : { url: target.url, headers: leak === 'token' ? { authorization: `Bearer ${fx.objects.b.ids.apiTokenSecret}` } : {} }
        const ask = (one: string): Promise<Reply> => fx.call(leak === 'token' ? null : ACTOR_TARGET[leak].actor, 'GET', one, { headers })
        const reply = await ask(url)
        if (carries(row, reply, target.byId, objects)) {
          through.push(leak)
          continue
        }
        const unknown = aboutNobody(url)
        if (target.byId) expect(unknown, 'the path names nothing that could be unknown').not.toBe(url)
        const nobodys = await ask(unknown)
        if (row.status === 'sealed') {
          // Refused as the ADR asks, or a list that simply does not have it, or a route that rejects a named organization.
          const list = !target.byId || readOf(row)?.shows !== undefined
          const notAccepted = reply.code === 'ORG_ID_NOT_ACCEPTED'
          const absent = absentAnswerOf(row)
          if (absent && !notAccepted && !(list && ok(reply))) {
            expect(answerOf(reply), `${leak}: ${describeReply(reply)}`).toEqual(absent)
          } else {
            const refused = [403, 404].includes(reply.status) || (list && ok(reply)) || notAccepted
            expect(refused, `${leak}: ${describeReply(reply)}`).toBe(true)
          }
          expect(saysWithoutIds(reply), `${leak}: an object nobody has is answered otherwise`).toBe(saysWithoutIds(nobodys))
        } else if (saysWithoutIds(reply) !== saysWithoutIds(nobodys)) {
          told.push(leak)
        }
      }
      // Learning that the object is there counts where nobody gets the object itself.
      const leaks = through.length > 0 ? through : told
      expect([asked.join(' '), leaks.join(' ')], 'who was asked, who got through or was told').toEqual(READ_CASES[key])
      expect(row.status === 'sealed', 'a sealed row lets nobody through; a gap row does').toBe(leaks.length === 0)
    })
  })

  // Before the writes: the genuine requests work on `b`'s objects while they are all still there.
  describe('tokens and tickets: a forged one is refused for that reason, a genuine one is taken', () => {
    it('every row entered with a credential has its case', () => {
      const credential = rows.filter(row => ['api-token', 'public-form', 'signed-ticket'].includes(row.auth) && reachable(row))
      expect(Object.keys(CREDENTIAL_CASES).sort()).toEqual(credential.map(row => row.key).sort())
    })

    it.each(Object.entries(CREDENTIAL_CASES).map(([key, probe]) => [rowOf(key).caseId, probe, rowOf(key)] as const))('%s', async (_name, probe, row) => {
      const forged = await probe.forged(fx)
      if (row.target === 'close') {
        const { reply } = await probe.genuine(fx)
        for (const response of [forged, reply]) {
          expect([response.status, response.code]).toEqual([404, 'SURFACE_DISABLED_IN_MULTI_ORG'])
        }
        return
      }
      const [status, reason] = probe.refused
      expect([forged.status, forged.text.includes(reason)], `forged: ${describeReply(forged)}`).toEqual([status, true])
      const { reply, taken } = await probe.genuine(fx)
      expect(taken, `genuine: ${describeReply(reply)}`).toBe(true)
    })
  })

  /** A plain delete travels without a body, unless its case has one. */
  const bodyOf = (row: EntryRow, body: unknown): unknown => body ?? (row.method === 'DELETE' && row.kind !== 'override' ? undefined : {})

  /** `naming`, for ④: the request also gives A, the organization of the object, under that one name. */
  async function write(actor: ActorKey, row: EntryRow, url: string, body: unknown, naming?: Naming): Promise<Reply> {
    const { method, headers } = writeRequest(row)
    const plain = { url, headers, body }
    const sent = naming ? nameOrg(plain, fx.orgs.a, naming) : plain
    const call = (): Promise<Reply> => fx.call(actor, method, sent.url, { headers: sent.headers, body: sent.body })
    if (!naming) return call()
    // A request that lost the name on its way out is refused just the same, so what reached `fetch` is read too.
    const wire = vi.spyOn(globalThis, 'fetch')
    try {
      const pending = call()
      // `fx.call` hands its request to `fetch` before it first yields: the first call seen is this one.
      const sentCall = wire.mock.calls[0]
      // Judged only once the request is over: a failure here must not leave it running into the next case.
      const reply = await pending
      const [url, init] = sentCall as [string, RequestInit]
      expect(namedOnTheWire(url, init), `what was sent to ${url}`).toEqual([[naming.join(' '), fx.orgs.a]])
      return reply
    } finally {
      wire.mockRestore()
    }
  }

  describe('writes against gap rows: another organization really changes the object', () => {
    // In probes.ts order: what destroys comes last.
    const cases = OPEN_WRITE_PROBES.filter(probe => probe.row in OPEN_WRITE_CASES)

    it('every expected write has its probe', () => {
      expect(Object.keys(OPEN_WRITE_CASES).filter(key => !cases.some(probe => probe.row === key))).toEqual([])
    })

    it.each(cases.map(probe => [rowOf(probe.row).caseId, probe] as const))('%s', async (_name, probe) => {
      const row = rowOf(probe.row)
      const asked: Leak[] = []
      const through: Leak[] = []
      for (const leak of ['b', 'admin', 'moved'] as const) {
        const { actor, set } = ACTOR_TARGET[leak]
        const target = probeUrl(row.path!, fx.objects[set])
        if (!target) continue
        asked.push(leak)
        const before = await snapshot(fx, probe.state, fx.objects[set])
        const reply = await write(actor, row, target.url, bodyOf(row, probe.body?.(fx.objects[set])))
        const after = await snapshot(fx, probe.state, fx.objects[set])
        if (!ok(reply)) {
          expect(after, `${leak}: refused (${describeReply(reply)}), yet the rows moved`).toEqual(before)
          continue
        }
        through.push(leak)
        const says = (rows: readonly string[]): boolean => rows.some(found => found.includes(probe.shows!))
        const happened = probe.shows === null ? !gone(before) && gone(after) : says(after) && !says(before)
        expect(happened, `${leak}: answered ${reply.status}, but the object does not show the write`).toBe(true)
      }
      expect([asked.join(' '), through.join(' ')]).toEqual(OPEN_WRITE_CASES[probe.row])
      expect(row.status).toBe('gap')
    })
  })

  describe('crossings by a person, a role or a permission answer', () => {
    it.each(CROSSINGS.map(crossing => [rowOf(crossing.row).caseId, crossing] as const))('%s', async (_name, crossing) => {
      const { status } = rowOf(crossing.row)
      const { reply, crossed } = await crossing.run(fx)
      if (status === 'sealed') expect(reply.status, describeReply(reply)).toBe(crossing.sealedStatus)
      expect(crossed, describeReply(reply)).toBe(status === 'gap')
    })
  })

  describe('the background projection of the e-learning statistics, run by itself', () => {
    it('writes the waiting statistics of each organization into a table of that organization, with no request', async () => {
      const sets = ['a', 'b'] as const
      const departments: string[] = []
      for (const set of sets) departments.push((await learningDay(fx, set)).department!)
      const written = () => Promise.all(departments.map(async department => (await fx.db.query(
        `SELECT base.org_id, record.modified_by FROM meta_records record
           JOIN meta_sheets sheet ON sheet.id = record.sheet_id JOIN meta_bases base ON base.id = sheet.base_id
          WHERE strpos(record.data::text, $1) > 0`, [department])).rows))
      expect(await written()).toEqual([[], []])
      const { reconcileElearningStatsMultitable } = await import('../../src/services/elearning-stats-multitable-projection')
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      expect((await reconcileElearningStatsMultitable(poolManager.get())).failed).toBe(0)
      expect(await written()).toEqual(sets.map(set => [{ org_id: fx.orgs[set], modified_by: 'system:elearning-projection' }]))
      // Once written, a row is left alone.
      expect(await reconcileElearningStatsMultitable(poolManager.get())).toEqual({ scanned: 0, projected: 0, failed: 0 })
    })
  })

  describe('writes against sealed rows: the organization refuses them, and the owner gets the same request done', () => {
    // Lowest rank first (a preview before anything is taken in, a delete and a disconnect last); otherwise listed order.
    const rankOf = (row: EntryRow): number => SEALED_WRITES[row.key]?.rank ?? 0
    const cases = Object.keys(SEALED_WRITE_CASES).map(rowOf).sort((x, y) => rankOf(x) - rankOf(y))

    it('every expected refusal has its probe, and every probe is expected', () => {
      expect(Object.keys(SEALED_WRITES).sort()).toEqual(Object.keys(SEALED_WRITE_CASES).sort())
    })

    it.each(cases.map(row => [row.caseId, row] as const))('%s', async (_name, row) => {
      const probe = SEALED_WRITES[row.key]!
      const resetWindow = () => {
        if (row.path?.includes('/business-assistant')) for (const reset of assistantWindows) reset()
      }
      const invalid: Array<{ naming: Naming; answer: string }> = []
      const targets: Array<{ leak: (typeof WRITE_LEAKS)[number]; set: ObjectSet; objects: OrgObjects; url: string }> = []
      for (const leak of leaksOf(probe)) {
        const { set } = ACTOR_TARGET[leak]
        const objects = await objectsOf(row, set)
        const target = probeUrl(row.path!, objects)
        if (target) targets.push({ leak, set, objects, url: target.url })
      }
      onTestFinished(() => probe.restore?.(fx))
      for (const set of new Set<ObjectSet>(['a', ...targets.map(target => target.set)])) await probe.prepare?.(fx, set)

      for (const { leak, set, objects, url } of targets) {
        // `injected` is `b` again (and whoever stands in for `b` here), this time naming A.
        const actor = probe.actors?.[leak === 'injected' ? 'b' : leak] ?? ACTOR_TARGET[leak].actor
        const body = bodyOf(row, await probe.body?.(fx, set, objects, actor))
        const unseat = await probe.seat?.(fx, actor, set, body, objects)
        try {
          for (const naming of leak === 'injected' ? NAMINGS : [undefined]) {
            resetWindow()
            const asked = naming ? `${leak} by ${naming.join(' ')}` : leak
            const before = await snapshot(fx, probe.state, objects)
            const reply = await write(actor, row, url, body, naming)
            // Only a route listed as taking no such name may answer for the name instead of for the organization.
            const inputError = probe.rejectsNamedOrgId && naming?.[1] === 'orgId'
              ? 'ORG_ID_NOT_ACCEPTED'
              : naming && namedInputError(row.key, naming)
            if (naming && inputError) {
              expect([reply.status, reply.code ?? reply.data?.error], `${asked}: ${describeReply(reply)}`).toEqual([400, inputError])
              invalid.push({ naming, answer: saysWithoutIds(reply) })
            } else if (probe.refusal) expect([reply.status, reply.code], `${asked}: ${describeReply(reply)}`).toEqual([404, probe.refusal])
            else if (!probe.refusedAs && absentAnswerOf(row)) expect(answerOf(reply), `${asked}: ${describeReply(reply)}`).toEqual(absentAnswerOf(row))
            else expect(probe.refusedAs?.(reply) ?? [403, 404].includes(reply.status), `${asked}: ${describeReply(reply)}`).toBe(true)
            const unknown = { url: aboutNobody(url), body: bodyAboutNobody(body, probe.keeps) }
            expect(unknown, 'the request names nothing that could be unknown').not.toEqual({ url, body })
            expect(saysWithoutIds(reply), `${asked}: an object nobody has is answered otherwise`)
              .toBe(saysWithoutIds(await write(actor, row, unknown.url, unknown.body, naming)))
            expect(await snapshot(fx, probe.state, objects), `${asked}: refused, yet the rows moved`).toEqual(before)
          }
        } finally {
          await unseat?.()
        }
      }
      expect([targets.map(target => target.leak).join(' '), '']).toEqual(SEALED_WRITE_CASES[row.key])
      expect(row.status).toBe('sealed')

      // The control: the same request from the object's own organization does what it says.
      const objects = await objectsOf(row, 'a')
      const body = bodyOf(row, await probe.body?.(fx, 'a', objects, probe.owner))
      const before = await snapshot(fx, probe.state, objects)
      const ownerUrl = probeUrl(row.path!, objects)!.url
      for (const { naming, answer } of invalid) {
        resetWindow()
        const denied = await write(probe.owner, row, ownerUrl, body, naming)
        expect(saysWithoutIds(denied), `owner: ${naming.join(' ')}`).toBe(answer)
        expect(await snapshot(fx, probe.state, objects), 'invalid named input changed an owner row').toEqual(before)
      }
      resetWindow()
      const owner = await write(probe.owner, row, ownerUrl, body)
      expect(ok(owner), `owner: ${describeReply(owner)}`).toBe(true)
      if (probe.answers) {
        expect(owner.text).toContain(probe.answers(objects.marker, objects))
      } else {
        expect(probe.shows, 'a control has to say what its request changes').toBeDefined()
        const shown = (found: string[]): boolean => probe.shows!(found.map(one => JSON.parse(one)), body, fx, objects)
        expect([shown(before), shown(await snapshot(fx, probe.state, objects))],
          `owner: answered ${owner.status}; whether the rows carry what was asked, before and after`).toEqual([false, true])
      }
      if (probe.accepted) expect(probe.accepted(owner), `owner: ${describeReply(owner)}`).toBe(true)
    })
  })
})
