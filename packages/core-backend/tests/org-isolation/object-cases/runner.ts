/**
 * MO-S3 preparation: object cases for rows that were sealed before any slice owed them one. The assertions are those of
 * org-entry-points-matrix.db.test.ts (ADR v5 C.1 MO-S2a); the probes are the matrix's own shapes (`SealedWrite`,
 * `MultitableRead`) so that a row can later move to the matrix, or be registered in FOCUSED_CASES, as it stands.
 *
 * Nothing here is registered in a shared manifest yet: the rows stay listed in pending-object-cases.ts until the change
 * that registers these files.
 *
 * The test file that uses this has to open the seal itself (vi.mock of src/org/multi-org-mode), as the matrix does.
 */
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type ObjectSet, type OrgObjects, type Reply } from '../../helpers/multi-org-fixture'
import type { MultitableRead } from '../entry-points/multitable-objects'
import { namedInputError } from '../entry-points/named-inputs'
import {
  ACTOR_TARGET, NAMINGS, OWNERS, aboutNobody, bodyAboutNobody, callWithOrg, injectOrg, probeUrl, saysWithoutIds,
  writeRequest, type Leak, type Naming, type ProbeUrl,
} from '../entry-points/probes'
import { entryRows, type EntryRow } from '../entry-points/rows'
import type { SealedWrite } from '../entry-points/sealed-writes'
import { snapshot } from '../entry-points/state'
import { ONE_HOME, oneHomeMode, settleHomes } from './home-rule'
import { changed, orgOfSet, sideRows } from './side-tables'
import { byView } from './views'

type SessionLeak = Exclude<Leak, 'token'>
const LEAKS: readonly SessionLeak[] = ['b', 'injected', 'admin', 'moved']

/** For a path the matrix's tables do not fill (a second id, a name of its own). `byId`: the path names an object. */
export type UrlOf = (fx: MultiOrgFixture, set: ObjectSet, objects: OrgObjects) => { url: string; byId: boolean; closedQuery?: boolean }

export interface ObjectRead extends MultitableRead {
  url?: UrlOf
  /** Who is asked, where not all four can be. Say why next to it. */
  leaks?: readonly SessionLeak[]
  actors?: Partial<Record<SessionLeak, ActorKey>>
  /** Who performs the control for sets `a` and `b`, where the ordinary owners are refused for another reason. */
  owners?: Partial<Record<ObjectSet, readonly ActorKey[]>>
  /** Run once per set (before the move for `mover`): what the read needs in order to have something to show. */
  prepare?: (fx: MultiOrgFixture, set: ObjectSet) => Promise<void>
  /**
   * A read by id whose route answers an id nobody has with an empty list: a 2xx without the object is then a refusal.
   * Every read by id says `shows`, what only the answer that carries the object has.
   */
  answersEmpty?: boolean
}

export interface ObjectWrite extends SealedWrite {
  url?: UrlOf
  /**
   * The request names nothing of anybody's (the caller's own settings, a create with no parent). The other organization
   * is then only ever named beside it: what has to hold is that the set's rows do not move, whatever the answer.
   */
  names?: 'nothing'
  /** The route's own schema refuses a key it does not know in this place, before it looks at any object. */
  strictInput?: { query?: string; body?: string }
  /** How the refused request is turned into one about nobody, where its ids are not uuids or long digits. */
  nobody?: (request: { url: string; body: unknown }) => { url: string; body: unknown }
  /** What leaves the process so far (provider calls): a refused request adds nothing to it. */
  calls?: () => number
  /**
   * Constraints of the database that would also stop this request if the application's organization check were gone.
   * Such a row is no proof of that check by its rows standing still; only the answer tells the two apart.
   */
  backstop?: readonly string[]
}

export interface ObjectCases {
  reads?: Readonly<Record<string, ObjectRead>>
  writes?: Readonly<Record<string, ObjectWrite>>
}

export interface ObjectCaseOptions {
  /** Switches the routes need; returns the variables to set and what to undo afterwards. */
  open?: () => Promise<{ env?: Record<string, string>; fixture?: Parameters<typeof createMultiOrgFixture>[1]; close?: () => Promise<void> }>
  /** Before each request of a rate-limited surface. */
  resetWindow?: () => void
}

const ok = (reply: Reply): boolean => reply.status >= 200 && reply.status < 300
const describeReply = (reply: Reply): string => `${reply.status} ${reply.code ?? ''} ${reply.text.slice(0, 300)}`

const byKey = new Map(entryRows().map(row => [row.key, row]))
export function rowOf(key: string): EntryRow {
  const row = byKey.get(key)
  if (!row) throw new Error(`no manifest row: ${key}`)
  return row
}

export function describeObjectCases(title: string, cases: ObjectCases, options: ObjectCaseOptions = {}): void {
  const reads = cases.reads ?? {}
  const writes = cases.writes ?? {}
  const baseUrl = process.env.DATABASE_URL
  if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error(`${title}: DATABASE_URL is required when EXPECT_DB=1`)
  const suite = baseUrl ? describe : describe.skip

  const leaksOfWrite = ({ leaks }: ObjectWrite): readonly SessionLeak[] =>
    LEAKS.filter(leak => !leaks || leaks.includes(leak === 'injected' ? 'b' : leak))
  const readLeaks = (probe: ObjectRead): readonly SessionLeak[] => probe.leaks ?? LEAKS

  suite(title, () => {
    let fx: MultiOrgFixture
    let opened: Awaited<ReturnType<NonNullable<ObjectCaseOptions['open']>>> = {}
    const envBefore: Record<string, string | undefined> = {}
    const moverSaw = new Map<string, boolean>()
    const madeFor = new Map<string, Promise<OrgObjects>>()
    const prepared = new Map<string, Promise<void>>()

    function objectsOf(key: string, set: ObjectSet): Promise<OrgObjects> {
      const make = async (): Promise<OrgObjects> => {
        const { marker, ids } = fx.objects[set]
        const own = await (writes[key] ?? reads[key])?.objects?.(fx, set)
        return { marker, ids: { ...ids, ...own } }
      }
      const name = `${key} ${set}`
      const found = madeFor.get(name) ?? make()
      madeFor.set(name, found)
      return found
    }
    function prepare(key: string, set: ObjectSet): Promise<void> {
      const name = `${key} ${set}`
      const found = prepared.get(name) ?? (async () => { await (writes[key] ?? reads[key])?.prepare?.(fx, set) })()
      prepared.set(name, found)
      return found
    }

    function urlOf(key: string, set: ObjectSet, objects: OrgObjects): ProbeUrl {
      const probe = writes[key] ?? reads[key]!
      const row = rowOf(key)
      if (probe.url) return { closedQuery: false, ...probe.url(fx, set, objects) }
      const target = probeUrl(row.path!, objects)
      if (!target) throw new Error(`${key}: the path names something set ${set} does not have; give the case a url`)
      return target
    }

    function carries(key: string, reply: Reply, byId: boolean, objects: OrgObjects): boolean {
      const shows = reads[key]?.shows
      // Any 2xx would do for an owner otherwise, whether or not the route read the object at all.
      if (byId && !shows) throw new Error(`${key}: a read by id has to say \`shows\``)
      if (shows) return ok(reply) && shows(reply, objects)
      return ok(reply) && reply.text.includes(objects.marker)
    }
    async function sees(actor: ActorKey, key: string, set: ObjectSet): Promise<{ seen: boolean; reply: Reply }> {
      const objects = await objectsOf(key, set)
      const target = urlOf(key, set, objects)
      const reply = await fx.call(actor, 'GET', target.url)
      return { seen: carries(key, reply, target.byId, objects), reply }
    }
    async function ownerSees(key: string, set: ObjectSet): Promise<{ seen: boolean; said: string }> {
      const said: string[] = []
      for (const owner of reads[key]!.owners?.[set] ?? OWNERS[set]) {
        const { seen, reply } = await sees(owner, key, set)
        if (seen) return { seen, said: '' }
        said.push(`${owner}: ${describeReply(reply)}`)
      }
      return { seen: false, said: said.join(' | ') }
    }

    beforeAll(async () => {
      opened = await options.open?.() ?? {}
      for (const [key, value] of Object.entries(opened.env ?? {})) {
        envBefore[key] = process.env[key]
        process.env[key] = value
      }
      fx = await createMultiOrgFixture(baseUrl!, opened.fixture)
      // While they still belong to `a`: what the person to be moved sees, and what they make for the writes.
      for (const [key, probe] of Object.entries(reads)) {
        if (!readLeaks(probe).includes('moved')) continue
        await prepare(key, 'mover')
        moverSaw.set(key, (await sees('moved', key, 'mover')).seen)
      }
      for (const [key, probe] of Object.entries(writes)) {
        if (!leaksOfWrite(probe).includes('moved')) continue
        await objectsOf(key, 'mover')
        await prepare(key, 'mover')
      }
      await fx.moveMover()
      await settleHomes(fx)
    }, 600_000)

    afterAll(async () => {
      await fx?.close()
      await opened.close?.()
      for (const [key, value] of Object.entries(envBefore)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }, 120_000)

    it('every case names a sealed data row, once', () => {
      const keys = [...Object.keys(reads), ...Object.keys(writes)]
      expect(keys).toEqual([...new Set(keys)])
      expect(keys.filter(key => byKey.get(key)?.status !== 'sealed')).toEqual([])
      expect(Object.keys(reads).filter(key => rowOf(key).method !== 'GET')).toEqual([])
    })

    it('the one-home rule stands as this run says, and every named backstop exists', async () => {
      expect(await oneHomeMode(fx)).toBe(ONE_HOME)
      const named = [...new Set(Object.values(writes).flatMap(write => write.backstop ?? []))].sort()
      if (!named.length) return
      const { rows } = await fx.db.query('SELECT DISTINCT conname FROM pg_constraint WHERE conname = ANY($1::text[])', [named])
      expect((rows as Array<{ conname: string }>).map(row => row.conname).sort()).toEqual(named)
    })

    if (Object.keys(reads).length) describe('reads', () => {
      it.each(Object.keys(reads).map(key => [rowOf(key).caseId, key] as const))('%s', async (_name, key) => {
        const probe = reads[key]!
        const asked = readLeaks(probe)
        expect(asked.length).toBeGreaterThan(0)
        const views = byView()
        for (const leak of asked) {
          await views.check(leak, async () => {
            const { set } = ACTOR_TARGET[leak]
            const actor = probe.actors?.[leak] ?? ACTOR_TARGET[leak].actor
            await prepare(key, set)
            options.resetWindow?.()
            const control = leak === 'moved' ? { seen: moverSaw.get(key) === true, said: 'asked before the move' } : await ownerSees(key, set)
            expect(control.seen, `the owner does not see the object, so a refusal proves nothing. ${control.said}`).toBe(true)
            const objects = await objectsOf(key, set)
            const target = urlOf(key, set, objects)
            const { url, headers } = leak === 'injected' ? injectOrg(target, fx.orgs.a) : { url: target.url, headers: {} }
            const ask = (one: string): Promise<Reply> => fx.call(actor, 'GET', one, { headers })
            options.resetWindow?.()
            const reply = await ask(url)
            expect(carries(key, reply, target.byId, objects), `got the object. ${describeReply(reply)}`).toBe(false)
            expect(reply.text.includes(objects.marker), `the answer carries the marker. ${describeReply(reply)}`).toBe(false)
            const unknown = aboutNobody(url)
            if (target.byId) expect(unknown, 'the path names nothing that could be unknown').not.toBe(url)
            const nobodys = await ask(unknown)
            const list = !target.byId || probe.answersEmpty === true
            const refused = [403, 404].includes(reply.status) || (list && ok(reply)) || reply.code === 'ORG_ID_NOT_ACCEPTED'
            expect(refused, describeReply(reply)).toBe(true)
            expect(saysWithoutIds(reply), 'an object nobody has is answered otherwise').toBe(saysWithoutIds(nobodys))
          })
        }
        views.assert()
      }, 180_000)
    })

    const bodyOf = (row: EntryRow, body: unknown): unknown => body ?? (row.method === 'DELETE' && row.kind !== 'override' ? undefined : {})
    async function write(actor: ActorKey, row: EntryRow, url: string, body: unknown, naming?: Naming): Promise<Reply> {
      options.resetWindow?.()
      const { method, headers } = writeRequest(row)
      return callWithOrg(fx, actor, method, { url, headers, body }, naming)
    }

    if (Object.keys(writes).length) describe('writes', () => {
      // Lowest rank first (a preview before anything is taken in, a delete last); otherwise listed order.
      const ordered = Object.keys(writes).sort((x, y) => (writes[x]!.rank ?? 0) - (writes[y]!.rank ?? 0))

      it.each(ordered.map(key => [rowOf(key).caseId, key] as const))('%s', async (_name, key) => {
        const probe = writes[key]!
        const row = rowOf(key)
        const invalid: Array<{ naming: Naming; answer: string }> = []
        const targets: Array<{ leak: SessionLeak; set: ObjectSet; objects: OrgObjects; url: string }> = []
        for (const leak of leaksOfWrite(probe)) {
          const { set } = ACTOR_TARGET[leak]
          const objects = await objectsOf(key, set)
          targets.push({ leak, set, objects, url: urlOf(key, set, objects).url })
        }
        expect(targets.length).toBeGreaterThan(0)
        onTestFinished(() => probe.restore?.(fx))
        for (const set of new Set<ObjectSet>(['a', ...targets.map(target => target.set)])) await prepare(key, set)
        const views = byView()

        for (const { leak, set, objects, url } of targets) {
          const actor = probe.actors?.[leak === 'injected' ? 'b' : leak] ?? ACTOR_TARGET[leak].actor
          await views.check(`${leak} setup`, async () => {
            const body = bodyOf(row, await probe.body?.(fx, set, objects, actor))

            /** One request that has to be refused: its answer, the case's rows, the side tables and what left the process. */
            const refusedRequest = async (asked: string, naming?: Naming): Promise<void> => {
              const calls = probe.calls?.()
              const before = await snapshot(fx, probe.state, objects)
              const side = await sideRows(fx, orgOfSet(fx, set))
              let reply!: Reply
              const answered = await views.check(`${asked} answer`, async () => {
                reply = await write(actor, row, url, body, naming)
                const inputError = probe.rejectsNamedOrgId && naming?.[1] === 'orgId'
                  ? 'ORG_ID_NOT_ACCEPTED'
                  : naming && ((naming[0] !== 'headers' && probe.strictInput?.[naming[0]]) || namedInputError(row.key, naming))
                if (probe.names === 'nothing') {
                  // Nothing of theirs is named, so the answer is free; the rows are not.
                } else if (naming && inputError) {
                  expect([reply.status, reply.code ?? reply.data?.error], describeReply(reply)).toEqual([400, inputError])
                  invalid.push({ naming, answer: saysWithoutIds(reply) })
                } else {
                  if (probe.refusal) expect([reply.status, reply.code], describeReply(reply)).toEqual([404, probe.refusal])
                  else expect(probe.refusedAs?.(reply) ?? [403, 404].includes(reply.status), describeReply(reply)).toBe(true)
                  const unknown = probe.nobody?.({ url, body }) ?? { url: aboutNobody(url), body: bodyAboutNobody(body, probe.keeps) }
                  expect(unknown, 'the request names nothing that could be unknown').not.toEqual({ url, body })
                  expect(saysWithoutIds(reply), 'an object nobody has is answered otherwise')
                    .toBe(saysWithoutIds(await write(actor, row, unknown.url, unknown.body, naming)))
                }
              })
              const said = answered || !reply ? '' : describeReply(reply)
              await views.check(`${asked} rows`, async () =>
                expect(await snapshot(fx, probe.state, objects), `yet the rows moved ${said}`).toEqual(before))
              await views.check(`${asked} side`, async () =>
                expect(changed(side, await sideRows(fx, orgOfSet(fx, set))), `audit or event rows moved ${said}`).toEqual([]))
              if (probe.calls) await views.check(`${asked} outbound`, () => expect(probe.calls!(), 'reached the provider').toBe(calls))
            }

            // First as the caller really is: nothing of the object's rewritten in their favour.
            if (probe.seat) await refusedRequest(`${leak} as they are`)
            // Then with everything but the organization.
            const unseat = await probe.seat?.(fx, actor, set, body, objects)
            try {
              for (const naming of leak === 'injected' ? NAMINGS : [undefined]) {
                await refusedRequest(naming ? `${leak} by ${naming.join(' ')}` : leak, naming)
              }
            } finally {
              await unseat?.()
            }
          })
        }

        // The control: the same request from the object's own organization does what it says.
        await views.check('control', async () => {
          const objects = await objectsOf(key, 'a')
          const body = bodyOf(row, await probe.body?.(fx, 'a', objects, probe.owner))
          const before = await snapshot(fx, probe.state, objects)
          const ownerUrl = urlOf(key, 'a', objects).url
          for (const { naming, answer } of invalid) {
            const denied = await write(probe.owner, row, ownerUrl, body, naming)
            expect(saysWithoutIds(denied), `owner: ${naming.join(' ')}`).toBe(answer)
            expect(await snapshot(fx, probe.state, objects), 'invalid named input changed an owner row').toEqual(before)
          }
          const owner = await write(probe.owner, row, ownerUrl, body)
          expect(ok(owner), `owner: ${describeReply(owner)}`).toBe(true)
          if (probe.answers) {
            expect(owner.text).toContain(probe.answers(objects.marker, objects))
          } else {
            expect(probe.shows, 'a control has to say what its request changes').toBeDefined()
            const shown = (found: string[]): boolean => probe.shows!(found.map(one => JSON.parse(one)), body, fx, objects)
            expect([shown(before), shown(await snapshot(fx, probe.state, objects))],
              `owner: answered ${owner.status} ${owner.text.slice(0, 200)}; whether the rows carry what was asked, before and after`)
              .toEqual([false, true])
          }
          if (probe.accepted) expect(probe.accepted(owner), `owner: ${describeReply(owner)}`).toBe(true)
        })
        views.assert()
      }, 240_000)
    })
  })
}
