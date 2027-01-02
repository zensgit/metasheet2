/**
 * MO-S3 preparation, MX-28: what the shared runner cannot send. Two writes that refuse any body at all, the workbook
 * upload (bytes, not JSON), the person who moved naming the organization they left on the rows that only their own maker
 * may read, and second halves of two rows that name two things. The assertions are the runner's.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as XLSX from 'xlsx'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type ObjectSet, type Reply } from '../helpers/multi-org-fixture'
import { ACTOR_TARGET, aboutNobody, injectOrg, saysWithoutIds } from '../org-isolation/entry-points/probes'
import { snapshot, type StateQuery } from '../org-isolation/entry-points/state'
import {
  analyticsExport, department, exam, gradeTable, media, questionBank, resultSheet, sat, setUp,
} from '../org-isolation/object-cases/elearning-admin-objects'
import { ONE_HOME, oneHomeMode, settleHomes } from '../org-isolation/object-cases/home-rule'
import { rowOf } from '../org-isolation/object-cases/runner'
import { changed, orgOfSet, sideRows } from '../org-isolation/object-cases/side-tables'
import { byView } from '../org-isolation/object-cases/views'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

const E = '/api/elearning'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip
const describeReply = (reply: Reply): string => `${reply.status} ${reply.code ?? ''} ${reply.text.slice(0, 300)}`
const ok = (reply: Reply): boolean => reply.status >= 200 && reply.status < 300

const SETS = ['a', 'b', 'mover'] as const
type Made = Readonly<Record<ObjectSet, Readonly<Record<string, string>>>>

interface Bare {
  url: (id: string) => string
  /** The name of the object among what `make` returns. */
  id: string
  make: (fx: MultiOrgFixture, set: ObjectSet) => Promise<Record<string, string>>
  table: string
  column: string
  /** A workbook instead of no body. */
  workbook?: boolean
  /** The route refuses any query at all, before it looks at the object. */
  closedQuery?: boolean
}

const sitting = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> =>
  ({ courseVersionId: (await sat(fx, set)).courseVersionId })

const BARE: Readonly<Record<string, Bare>> = {
  [`POST ${E}/admin/gradebook/:courseVersionId/export`]: {
    url: id => `${E}/admin/gradebook/${id}/export`, id: 'courseVersionId', make: sitting,
    table: 'audit_logs', column: 'resource_id', closedQuery: true,
  },
  [`POST ${E}/admin/gradebook/:courseVersionId/private-table`]: {
    url: id => `${E}/admin/gradebook/${id}/private-table`, id: 'courseVersionId', make: sitting,
    table: 'elearning_private_grade_tables', column: 'course_version_id', closedQuery: true,
  },
  [`POST ${E}/assessment/question-banks/:bankId/import`]: {
    url: id => `${E}/assessment/question-banks/${id}/import`, id: 'bankId',
    make: async (fx, set) => ({ bankId: await questionBank(fx, set) }),
    table: 'elearning_questions', column: 'question_bank_id', workbook: true,
  },
}

function workbook(): Buffer {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['question_type', 'prompt', 'option_a', 'option_b', 'correct_options', 'points'],
    ['single_choice', 'Imported', 'A', 'B', 'A', 2],
  ]), 'questions')
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

suite('MO-S3 object cases: learning center, administrator rows the runner cannot send', () => {
  let fx: MultiOrgFixture
  let base = ''
  const made = new Map<string, Made>()
  const tables: Partial<Record<'table' | 'export' | 'sheet', string>> = {}
  const movedSaw = new Map<string, boolean>()
  /** What only the answer that carries the object has. */
  const carries = (_key: string, reply: Reply): boolean =>
    ok(reply) && [tables.table, tables.export, tables.sheet].some(id => id !== undefined && reply.text.includes(id))

  /** Rows only their maker may read: the person who moved made these while they were in `a`. */
  const OWN: ReadonlyArray<readonly [key: string, url: () => string]> = [
    [`GET ${E}/admin/gradebook/private-tables/:tableId`, () => `${E}/admin/gradebook/private-tables/${tables.table}`],
    [`GET ${E}/admin/gradebook/private-tables/:tableId/members`, () => `${E}/admin/gradebook/private-tables/${tables.table}/members`],
    [`GET ${E}/admin/analytics/exports/:exportId`, () => `${E}/admin/analytics/exports/${tables.export}`],
    [`GET ${E}/admin/analytics/exports/:exportId/download`, () => `${E}/admin/analytics/exports/${tables.export}/download`],
    [`GET ${E}/assignment-results/exports/:sheetId`, () => `${E}/assignment-results/exports/${tables.sheet}`],
  ]

  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
    await setUp(fx)
    // The server's address, as `fetch` is given it: the workbook is sent past `fx.call`, which only sends JSON.
    const wire = vi.spyOn(globalThis, 'fetch')
    await fx.call('aAdmin', 'GET', `${E}/admin/credit-titles`)
    base = new URL(wire.mock.calls[0]![0] as string).origin
    wire.mockRestore()
    for (const [key, probe] of Object.entries(BARE)) {
      const each: Record<string, Record<string, string>> = {}
      for (const set of SETS) each[set] = await probe.make(fx, set)
      made.set(key, each as unknown as Made)
    }
    tables.table = (await gradeTable(fx, 'mover')).tableId
    tables.export = await analyticsExport(fx, 'mover', true)
    tables.sheet = (await resultSheet(fx, 'mover')).sheetId
    for (const [key, url] of OWN) movedSaw.set(key, carries(key, await fx.call('moved', 'GET', url())))
    await fx.moveMover()
    await settleHomes(fx)
  }, 600_000)

  it('the one-home rule stands as this run says', async () => {
    expect(await oneHomeMode(fx)).toBe(ONE_HOME)
  })

  afterAll(async () => {
    await fx?.close()
  }, 120_000)

  async function send(
    probe: Bare, actor: ActorKey, url: string, headers: Record<string, string> = {},
  ): Promise<Reply> {
    if (!probe.workbook) return fx.call(actor, 'POST', url, { headers })
    const response = await fetch(`${base}${url}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await fx.freshSession(actor)}`, 'content-type': XLSX_MIME, ...headers },
      body: new Uint8Array(workbook()),
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    let data: any
    try { data = JSON.parse(text) } catch { data = undefined }
    return { status: response.status, code: data?.error?.code ?? data?.code, text, data }
  }

  const NAMED = [
    ['headers', 'x-tenant-id'], ['headers', 'x-org-id'], ['query', 'tenantId'], ['query', 'orgId'],
  ] as const

  it.each(Object.keys(BARE).map(key => [rowOf(key).caseId, key] as const))('%s', async (_name, key) => {
    expect(rowOf(key).status).toBe('sealed')
    const probe = BARE[key]!
    const state: StateQuery = objects => [[`SELECT to_jsonb(t) AS row FROM ${probe.table} t WHERE t.${probe.column}::text = $1`,
      objects.ids[probe.id]]]
    const objectsOf = (set: ObjectSet) => ({ marker: fx.objects[set].marker, ids: made.get(key)![set] })
    const invalid: string[] = []
    const views = byView()

    for (const leak of ['b', 'injected', 'admin', 'moved'] as const) {
      const { actor, set } = ACTOR_TARGET[leak]
      const objects = objectsOf(set)
      const url = probe.url(objects.ids[probe.id]!)
      for (const naming of leak === 'injected' ? NAMED : [undefined]) {
        const asked = naming ? `${leak} by ${naming.join(' ')}` : leak
        const target = naming?.[0] === 'query' ? `${url}?${naming[1]}=${fx.orgs.a}` : url
        const headers: Record<string, string> = naming?.[0] === 'headers' ? { [naming[1]]: fx.orgs.a } : {}
        const before = await snapshot(fx, state, objects)
        const side = await sideRows(fx, orgOfSet(fx, set))
        await views.check(`${asked} answer`, async () => {
          const reply = await send(probe, actor, target, headers)
          if (naming?.[0] === 'query' && probe.closedQuery) {
            expect([reply.status, reply.data?.error], describeReply(reply)).toEqual([400, 'invalid_input'])
            invalid.push(`${target.slice(url.length)}`)
          } else {
            expect([403, 404].includes(reply.status), describeReply(reply)).toBe(true)
            expect(saysWithoutIds(reply), 'an object nobody has is answered otherwise')
              .toBe(saysWithoutIds(await send(probe, actor, aboutNobody(target), headers)))
          }
        })
        await views.check(`${asked} rows`, async () =>
          expect(await snapshot(fx, state, objects), 'yet the rows moved').toEqual(before))
        await views.check(`${asked} side`, async () =>
          expect(changed(side, await sideRows(fx, orgOfSet(fx, set))), 'audit or event rows moved').toEqual([]))
      }
    }
    views.assert()

    const objects = objectsOf('a')
    const url = probe.url(objects.ids[probe.id]!)
    const before = await snapshot(fx, state, objects)
    for (const query of invalid) {
      const denied = await send(probe, 'aAdmin', `${url}${query}`)
      expect([denied.status, denied.data?.error], `owner: ${query}`).toEqual([400, 'invalid_input'])
      expect(await snapshot(fx, state, objects), 'invalid named input changed an owner row').toEqual(before)
    }
    const owner = await send(probe, 'aAdmin', url)
    expect(ok(owner), `owner: ${describeReply(owner)}`).toBe(true)
    expect((await snapshot(fx, state, objects)).length, `owner: ${describeReply(owner)}: nothing was written`)
      .toBeGreaterThan(before.length)
  }, 120_000)

  it.each(OWN.map(([key]) => [rowOf(key).caseId, key] as const))('%s, the moved person naming the organization left', async (_name, key) => {
    const url = OWN.find(([found]) => found === key)![1]()
    expect(movedSaw.get(key), 'the maker did not see it before the move, so a refusal proves nothing').toBe(true)
    const named = injectOrg({ url, byId: true, closedQuery: false }, fx.orgs.a)
    // These routes refuse a query they do not know, or do not read it: both ways of naming are tried on their own.
    for (const [asked, target, headers] of [['headers', url, named.headers], ['query', named.url, {}]] as const) {
      const reply = await fx.call('moved', 'GET', target, { headers })
      expect(ok(reply), `${asked}: got the object. ${describeReply(reply)}`).toBe(false)
      expect([400, 403, 404].includes(reply.status), `${asked}: ${describeReply(reply)}`).toBe(true)
      expect(saysWithoutIds(reply), `${asked}: an object nobody has is answered otherwise`)
        .toBe(saysWithoutIds(await fx.call('moved', 'GET', aboutNobody(target), { headers })))
    }
  })

  it('MX-28 PUT admin-scopes: one of one\'s own people cannot be given another organization\'s department', async () => {
    const theirs = await department(fx, 'a')
    const state: StateQuery = objects => [[
      'SELECT to_jsonb(t) AS row FROM elearning_admin_scopes t WHERE t.directory_department_id::text = $1', objects.ids.department]]
    const objects = { marker: fx.objects.a.marker, ids: { department: theirs } }
    const ask = (id: string): Promise<Reply> => fx.call('bMember', 'PUT', `${E}/admin-scopes/${fx.users.bMember}`,
      { body: { reason: 's3', scopes: [{ departmentId: id, includeChildren: false }] } })
    const reply = await ask(theirs)
    expect([reply.status, reply.data?.error], describeReply(reply)).toEqual([404, 'not_found'])
    expect(saysWithoutIds(reply)).toBe(saysWithoutIds(await ask(randomUUID())))
    expect(await snapshot(fx, state, objects)).toEqual([])
    const owner = await fx.call('aAdmin', 'PUT', `${E}/admin-scopes/${fx.users.aMember}`,
      { body: { reason: 's3', scopes: [{ departmentId: theirs, includeChildren: false }] } })
    expect(ok(owner), describeReply(owner)).toBe(true)
    expect((await snapshot(fx, state, objects)).length).toBe(1)
  })

  it('MX-28 POST courses/publish: another organization\'s video cannot go into one\'s own course', async () => {
    const theirs = await media(fx, fx.orgs.a, fx.users.aMember)
    const { examId } = await exam(fx, 'b')
    const state: StateQuery = objects => [[
      'SELECT to_jsonb(t) AS row FROM elearning_course_version_items t WHERE t.media_id::text = $1', objects.ids.media]]
    const objects = { marker: fx.objects.a.marker, ids: { media: theirs } }
    const ask = (mediaId: string): Promise<Reply> => fx.call('bMember', 'POST', `${E}/courses/publish`,
      { body: { requestId: randomUUID(), title: 's3-their-video', mediaId, existingExamId: examId } })
    const reply = await ask(theirs)
    expect([reply.status, reply.data?.error], describeReply(reply)).toEqual([409, 'media_unavailable'])
    expect(saysWithoutIds(reply)).toBe(saysWithoutIds(await ask(randomUUID())))
    expect(await snapshot(fx, state, objects)).toEqual([])
    const own = await media(fx, fx.orgs.b, fx.users.bMember)
    const control = await ask(own)
    expect(ok(control), describeReply(control)).toBe(true)
  })
})
