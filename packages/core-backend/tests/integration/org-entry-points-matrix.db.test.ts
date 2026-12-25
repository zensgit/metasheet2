/**
 * MO-S2a entry matrix (ADR v5 C.1): the manifest's rows asked on a real database with two organizations, through a real
 * server in strict mode. One case per row, named by its case id.
 *
 * - Every session row: a session without an organization and a session of a suspended one are refused (⑧).
 * - Every platform row: a member who is not a platform administrator is refused.
 * - Data rows with objects: ① ② ③ another organization's member, ④ the same naming the object's organization, ⑤ ⑥ a
 *   platform administrator of another organization, ⑦ someone who moved away. A sealed row lets nobody through; a gap
 *   row lets through exactly who matrix-expectations.ts says, so the leak is seen and not assumed.
 *
 * Every probe is preceded by the same request from the object's owner: a probe that cannot see the object proves
 * nothing and reds. That the manifest names every entry is tests/unit/org-entry-points-closed-world.guard.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { STRICT_SESSION_ORG_EXEMPT_ENDPOINTS, STRICT_SESSION_ORG_EXEMPT_PREFIXES } from '../../src/routes/strict-session-org-middleware'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type ObjectSet, type Reply } from '../helpers/multi-org-fixture'
import { concretePath } from '../org-isolation/entry-points/gate'
import {
  ACTOR_TARGET, CROSSINGS, OPEN_WRITE_PROBES, OWNERS, SEALED_WRITE_BODIES, injectOrg, probeUrl, writeRequest, type Leak,
} from '../org-isolation/entry-points/probes'
import { httpRows, type EntryRow } from '../org-isolation/entry-points/rows'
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

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-entry-points-matrix.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

const rows = httpRows()
const byKey = new Map(rows.map(row => [row.key, row]))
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
  'GET /api/admin/orgs', 'POST /api/admin/orgs', 'POST /api/admin/orgs/registry/close', 'POST /api/admin/orgs/:orgId/suspend',
  'POST /api/admin/orgs/:orgId/resume', 'POST /api/admin/orgs/:orgId/close', 'GET /api/admin/directory/sources',
  'GET /api/admin/directory/sources/readiness', 'POST /api/admin/directory/sources/enforcement',
  'POST /api/admin/directory/sources/:sourceId/unbind', 'POST /api/admin/directory/sources/:sourceId/rebind',
  'DELETE /api/admin/directory/sources/:sourceId', 'OVERRIDE DELETE /api/admin/directory/sources/:sourceId',
]

const sessionRows = rows.filter(row => (row.kind === 'route' || row.kind === 'override') && row.auth === 'session' && reachable(row))
const gatedRows = sessionRows.filter(row => !gateExempt(row))
const platformRows = rows.filter(row => (row.kind === 'route' || row.kind === 'override') && row.status === 'platform' && reachable(row))

/**
 * Platform rows that answer something else first: their refusal of a non-platform caller is not shown here. They are
 * still asked, and must not succeed.
 */
const PLATFORM_UNPROVEN: Readonly<Record<string, string>> = {
  'POST /api/admin/authorization-operations': 'validates the operation envelope before it authorizes',
  'POST /api/admin/authorization-operations/preview': 'validates the operation envelope before it authorizes',
  'GET /api/admin/authorization-operations/:clientOperationId': 'answers 503 while the input fence is not installed',
}

const ok = (reply: Reply): boolean => reply.status >= 200 && reply.status < 300
const describeReply = (reply: Reply): string => `${reply.status} ${reply.code ?? ''} ${reply.text.slice(0, 200)}`

suite('MO-S2a entry matrix: two organizations, strict mode', () => {
  let fx: MultiOrgFixture
  /** Read before the move: could the person to be moved see their own object through this row? */
  const moverSaw = new Map<string, boolean>()

  async function sees(actor: ActorKey, row: EntryRow, set: ObjectSet): Promise<boolean> {
    const target = probeUrl(row.path!, fx.objects[set])
    if (!target) return false
    const reply = await fx.call(actor, 'GET', target.url)
    return ok(reply) && (target.byId || reply.text.includes(fx.objects[set].marker))
  }
  async function ownerSees(row: EntryRow, set: ObjectSet): Promise<boolean> {
    for (const owner of OWNERS[set]) if (await sees(owner, row, set)) return true
    return false
  }

  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
    for (const key of Object.keys(READ_CASES)) moverSaw.set(key, await sees('moved', rowOf(key), 'mover'))
    await fx.moveMover()
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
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
    it.each(platformRows.map(row => [row.caseId, row] as const))('%s', async (_name, row) => {
      const { method, headers } = writeRequest(row)
      const body = method === 'GET' ? undefined : await platformBody(row.key)
      const reply = await fx.call('bMember', method, concretePath(row.path!), { headers, body })
      if (row.key in PLATFORM_UNPROVEN) expect(ok(reply), describeReply(reply)).toBe(false)
      else expect([401, 403], describeReply(reply)).toContain(reply.status)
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

  describe('reads', () => {
    it.each(Object.keys(READ_CASES).map(key => [rowOf(key).caseId, key] as const))('%s', async (_name, key) => {
      const row = rowOf(key)
      const asked: Leak[] = []
      const through: Leak[] = []
      const candidates: Leak[] = row.kind === 'token' ? ['token'] : ['b', 'injected', 'admin', 'moved']
      for (const leak of candidates) {
        const set: ObjectSet = leak === 'token' ? 'a' : ACTOR_TARGET[leak].set
        const control = leak === 'moved' ? moverSaw.get(key) === true : await ownerSees(row, set)
        if (!control) continue
        asked.push(leak)
        const target = probeUrl(row.path!, fx.objects[set])!
        const request = leak === 'injected' ? injectOrg(target.url, fx.orgs.a)
          : { url: target.url, headers: leak === 'token' ? { authorization: `Bearer ${fx.objects.b.ids.apiTokenSecret}` } : {} }
        const reply = await fx.call(leak === 'token' ? null : ACTOR_TARGET[leak].actor, 'GET', request.url, { headers: request.headers })
        const shown = reply.text.includes(fx.objects[set].marker)
        if (target.byId ? ok(reply) : shown) through.push(leak)
        else if (row.status === 'sealed') {
          // Refused as the ADR asks, or a list that simply does not have it, or a route that rejects a named organization.
          const refused = [403, 404].includes(reply.status) || (!target.byId && ok(reply)) || reply.code === 'ORG_ID_NOT_ACCEPTED'
          expect(refused, `${leak}: ${describeReply(reply)}`).toBe(true)
        }
      }
      expect([asked.join(' '), through.join(' ')], 'who was asked, who got through').toEqual(READ_CASES[key])
      expect(row.status === 'sealed', 'a sealed row lets nobody through; a gap row does').toBe(through.length === 0)
    })
  })

  async function write(actor: ActorKey, row: EntryRow, set: ObjectSet, body: unknown): Promise<Reply> {
    const target = probeUrl(row.path!, fx.objects[set])!
    const { method, headers } = writeRequest(row)
    return fx.call(actor, method, target.url, { headers, body: row.method === 'DELETE' && row.kind !== 'override' ? undefined : body })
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
        if (!probeUrl(row.path!, fx.objects[set])) continue
        asked.push(leak)
        const reply = await write(actor, row, set, probe.body?.(fx.objects[set]) ?? {})
        if (ok(reply)) through.push(leak)
      }
      expect([asked.join(' '), through.join(' ')]).toEqual(OPEN_WRITE_CASES[probe.row])
      expect(row.status).toBe('gap')
    })
  })

  describe('gap rows that cross by a person, a role or a permission answer: the effect is there', () => {
    it.each(CROSSINGS.map(crossing => [rowOf(crossing.row).caseId, crossing] as const))('%s', async (_name, crossing) => {
      expect(rowOf(crossing.row).status).toBe('gap')
      const { reply, crossed } = await crossing.run(fx)
      expect(crossed, describeReply(reply)).toBe(true)
    })
  })

  describe('writes against sealed rows: refused, while the owner is not', () => {
    // Twins are asked while the object exists; the route they stand for then deletes it as its own control.
    const rank = (row: EntryRow): number => (row.kind === 'override' ? 1 : row.method === 'DELETE' ? 2 : 0)
    const cases = Object.keys(SEALED_WRITE_CASES).map(rowOf).sort((x, y) => rank(x) - rank(y))

    it.each(cases.map(row => [row.caseId, row] as const))('%s', async (_name, row) => {
      const body = (set: ObjectSet): unknown => SEALED_WRITE_BODIES[row.key]?.(fx.objects[set]) ?? {}
      const asked: Leak[] = []
      for (const leak of ['b', 'admin', 'moved'] as const) {
        const { actor, set } = ACTOR_TARGET[leak]
        if (!probeUrl(row.path!, fx.objects[set])) continue
        asked.push(leak)
        const reply = await write(actor, row, set, body(set))
        expect([403, 404], `${leak}: ${describeReply(reply)}`).toContain(reply.status)
      }
      expect([asked.join(' '), '']).toEqual(SEALED_WRITE_CASES[row.key])
      expect(row.status).toBe('sealed')
      if (row.kind === 'override') return
      // The control: the same request from the owner gets past ownership, so the refusals above were about the caller.
      let owner = await write(OWNERS.a[0]!, row, 'a', body('a'))
      if ([403, 404].includes(owner.status)) owner = await write(OWNERS.a[1]!, row, 'a', body('a'))
      expect([403, 404], `owner: ${describeReply(owner)}`).not.toContain(owner.status)
    })
  })
})
