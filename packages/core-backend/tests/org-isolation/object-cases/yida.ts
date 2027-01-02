/**
 * MX-26: how a row of the YiDa owner send stack is asked about another organization's objects.
 *
 * The deployment has ONE YiDa registration: an immutable anchor (owner, organization). Organization `a` holds it, so
 * "the other organization's objects" are always `a`'s, and everyone who reaches for them is in `b`. The owner role is
 * switched on (INTEGRATION_YIDA_OWNER_ROLE_ENABLED), so that operating is a matter of holding the operator role: `a`'s
 * administrator, `b`'s administrator, an ordinary operator of `b` and the moved person all hold it and all pass the
 * live authority check in their own organization. What is left to refuse the last three is the organization.
 *
 * The runner's shapes do not fit here (rows that name nothing, refusals per sub-runtime, a scope header answered 400),
 * so the assertions are written out, at the same strength: refused with the code the organization check answers, the
 * same answer as for ids nobody has, no row of any YiDa table or record moved, nothing sent to DingTalk, no id of
 * `a`'s in the answer; then the very same request from `a` does what it says.
 */
import { expect } from 'vitest'
import type { ActorKey, MultiOrgFixture, Reply } from '../../helpers/multi-org-fixture'
import { NAMINGS, aboutNobody, bodyAboutNobody, callWithOrg, saysWithoutIds } from '../entry-points/probes'
import { changed, sideRows } from './side-tables'

export const PREFIX = '/api/integration/yida-owner-send'
export const ROLE_HEADER = { 'x-metasheet-yida-owner-role-version': '1' }
export const SETUP_DRAFT_HEADER = { 'x-metasheet-yida-setup-draft-version': '2' }

export const APP_TYPE = 'APP_S3_YIDA_A'
export const FORM_A = 'FORM-S3-A'
export const FORM_B = 'FORM-S3-B'
export const PROJECT_NO = 'S3-A-PROJECT'

export const material = (n: number) => ({ appKey: `synthetic-app-key-${n}`, appSecret: `synthetic-app-secret-${n}`,
  systemToken: `synthetic-system-token-${n}`, userId: `synthetic-executor-${n}` })

const FIELDS_A = [
  ['projectNo', 'project', 'text', true], ['componentCode', 'part_code', 'text', true],
  ['componentName', 'part_name', 'text', true], ['specification', 'spec', 'text', true],
  ['material', 'material', 'text', true], ['version', 'revision', 'text', true],
  ['parentCode', 'parent', 'text', false], ['quantity', 'qty', 'number', true], ['priority', 'priority', 'text', false],
] as const
export const KEY_TARGETS = FIELDS_A.slice(0, 7).map(([, id]) => id)

export const CONFIG_A = {
  version: 2, kind: 'yida-form-protocol-static', intent: 'create', target: { appType: APP_TYPE, formUuid: FORM_A },
  businessKey: FIELDS_A.slice(0, 7).map(([source]) => source), emptyKeyFields: ['parentCode'],
  fieldCatalog: FIELDS_A.map(([, id, control, required]) => ({ id, control, required })),
  fieldMap: FIELDS_A.map(([source, target, control, required]) => ({
    source, target, type: control === 'number' ? 'number' : 'string', required })),
}
/** One row of its own business key: no draft here meets another's reservation. */
export const rowsText = (code: string): string => JSON.stringify([{ projectNo: PROJECT_NO, componentCode: code,
  componentName: 'synthetic part', specification: 'SPEC', material: 'MAT', version: 'V1', parentCode: null, quantity: 6 }])

/** The second form, fed by a managed sheet. */
export const SOURCES_B = ['projectNo', 'componentCode', 'componentName', 'specification', 'material'] as const
export const CONFIG_B = {
  version: 2, kind: 'yida-form-protocol-static', intent: 'create', target: { appType: APP_TYPE, formUuid: FORM_B },
  businessKey: ['idempotencyKey'], emptyKeyFields: [] as string[],
  fieldCatalog: SOURCES_B.map((_source, i) => ({ id: `col${i}`, control: 'text', required: true })),
  fieldMap: SOURCES_B.map((source, i) => ({ source, target: `col${i}`, type: 'string', required: true })),
}

export interface FakeDingTalk {
  /** Every request that would have left for DingTalk. */
  readonly calls: string[]
  lastTokenAt: number
  rejectTokens: boolean
  restore(): void
}

/**
 * DingTalk, in process. It replaces `globalThis.fetch` BEFORE the server is built, which is when the YiDa runtimes bind
 * theirs; requests to the server under test go through. Any other destination is refused: nothing leaves the process.
 */
export function installFakeDingTalk(): FakeDingTalk {
  const real = globalThis.fetch
  let instances = 0
  const fake: FakeDingTalk = { calls: [], lastTokenAt: 0, rejectTokens: false, restore: () => { globalThis.fetch = real } }
  const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status })
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return real(input, init)
    fake.calls.push(`${init?.method ?? 'GET'} ${url.origin}${url.pathname}`)
    if (url.origin !== 'https://api.dingtalk.com') throw new Error(`no external service in this test: ${url.origin}`)
    if (url.pathname === '/v1.0/oauth2/accessToken') {
      fake.lastTokenAt = Date.now()
      return fake.rejectTokens ? json({ code: 'synthetic-refusal' }, 401)
        : json({ accessToken: 'synthetic-access-token', expireIn: 7200 })
    }
    if (url.pathname === '/v1.0/yida/forms/formFields') {
      const fields = url.searchParams.get('formUuid') === FORM_B
        ? CONFIG_B.fieldCatalog.map(({ id }) => ({ id, control: 'text' }))
        : CONFIG_A.fieldCatalog
      return json({ success: true, result: fields.map(({ id, control }) => ({
        fieldId: id, label: id, componentName: control === 'number' ? 'NumberField' : 'TextField', behavior: 'NORMAL' })) })
    }
    if (url.pathname === '/v1.0/yida/forms/instances' && init?.method === 'POST') {
      return json({ result: `synthetic-instance-${++instances}` }, 201)
    }
    if (url.pathname === '/v1.0/yida/forms/instances/advances/query') {
      const { pageNumber, formUuid } = JSON.parse(String(init?.body)) as { pageNumber: number; formUuid: string }
      return json({ pageNumber, totalCount: 3, data: [{ formInstanceId: `legacy-instance-${pageNumber}`, formUuid,
        formData: { project: PROJECT_NO, part_code: `legacy-${pageNumber}`, part_name: 'n', spec: 's', material: 'm', revision: 'r' } }] })
    }
    throw new Error(`no such DingTalk endpoint in this test: ${url.pathname}`)
  }) as typeof fetch
  return fake
}

export interface World {
  fx: MultiOrgFixture
  fake: FakeDingTalk
  /** Ids and names of `a`'s YiDa objects: none may appear in an answer to anyone else. */
  secrets: Set<string>
}

export interface Ask {
  method: 'GET' | 'POST'
  path: string
  body?: unknown
  headers?: Record<string, string>
}
export type Refusal = readonly [status: number, code: string]

export const send = (world: World, actor: ActorKey, ask: Ask): Promise<Reply> =>
  world.fx.call(actor, ask.method, `${PREFIX}${ask.path}`, { body: ask.body, headers: ask.headers })

/** `a`'s administrator: an operator of the organization that holds the registration. */
export async function owner(world: World, ask: Ask, status = 200): Promise<any> {
  const reply = await send(world, 'aAdmin', ask)
  expect(reply.status, `aAdmin ${ask.method} ${ask.path}: ${reply.status} ${reply.text.slice(0, 400)}`).toBe(status)
  return reply.data.data
}

/** What is stored: every YiDa table and every record of a sheet. */
export async function snapshot(world: World): Promise<Record<string, string>> {
  const { rows } = await world.fx.db.query(`SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND (table_name LIKE 'integration\\_yida\\_%' OR table_name = 'meta_records') ORDER BY 1`)
  const sql = (rows as Array<{ name: string }>).map(({ name }) => `SELECT '${name}' AS name,
    count(*)::text || ':' || md5(coalesce(string_agg(md5(t::text), '' ORDER BY md5(t::text)), '')) AS state FROM public.${name} t`)
  const found = await world.fx.db.query(sql.join(' UNION ALL '))
  const own = Object.fromEntries((found.rows as Array<{ name: string; state: string }>).map(row => [row.name, row.state]))
  // Beside them, `a`'s rows in every audit, event and delivery table.
  const side = await sideRows(world.fx, world.fx.orgs.a)
  return { ...own, ...Object.fromEntries(Object.entries(side).map(([name, state]) => [`a's ${name}`, state])) }
}

const said = (reply: Reply): string => `${reply.status} ${reply.code ?? ''} ${reply.text.slice(0, 200)}`

/** Who of organization `b` asks: its administrator, an ordinary operator of it, and the person who left `a` for it. */
const OUTSIDERS = ['bAdmin', 'bMember', 'moved'] as const

/**
 * What an outsider sends when a request carries a receipt of the sender's own (a preview digest, a grant, a recent read
 * of the form): they first try for their own, as the owner would, and send what they end up with.
 */
export type Theirs = (actor: ActorKey) => Promise<Ask>

/** Every way the request is not refused to an outsider; empty when it is. */
export async function crossings(world: World, ask: Ask, refusal: Refusal, theirs?: Theirs): Promise<string[]> {
  const found: string[] = []
  for (const actor of OUTSIDERS) {
    const before = await snapshot(world)
    const sent = world.fake.calls.length
    // Their own attempts at a receipt are inside the same bracket: those must move nothing either.
    const own = theirs ? await theirs(actor) : ask
    const reply = await send(world, actor, own)
    if (reply.status !== refusal[0] || reply.code !== refusal[1]) found.push(`${actor}: ${said(reply)}`)
    for (const secret of world.secrets) if (reply.text.includes(secret)) found.push(`${actor}: the answer names ${secret}`)
    const tables = changed(before, await snapshot(world))
    if (tables.length) found.push(`${actor}: rows moved in ${tables.join(', ')}`)
    if (world.fake.calls.length !== sent) found.push(`${actor}: reached DingTalk ${world.fake.calls.slice(sent).join(', ')}`)
    const path = aboutNobody(own.path)
    const body = bodyAboutNobody(own.body)
    if (path !== own.path || JSON.stringify(body) !== JSON.stringify(own.body)) {
      const nobodys = await send(world, actor, { ...own, path, body })
      if (saysWithoutIds(reply) !== saysWithoutIds(nobodys)) {
        found.push(`${actor}: an object nobody has is answered otherwise: ${said(nobodys)}`)
      }
    }
  }
  // Organization `a` named beside the request, one name in one place at a time, by everybody who reaches across and by
  // `a`'s own administrator. The route takes it from nobody. Where a route asks whose the object is before it reads the
  // body (target settings), those of `b` are answered by that check instead.
  for (const naming of NAMINGS) {
    if (ask.method === 'GET' && naming[0] === 'body') continue
    for (const actor of [...OUTSIDERS, 'aAdmin'] as const) {
      const asked = `${actor} naming a by ${naming.join(' ')}`
      const before = await snapshot(world)
      const sent = world.fake.calls.length
      const reply = await callWithOrg(world.fx, actor, ask.method,
        { url: `${PREFIX}${ask.path}`, headers: { ...ask.headers }, body: ask.body }, naming)
      const unnamed = reply.status === 400 && reply.code === 'YIDA_OWNER_HTTP_INPUT'
      const outsidersOwn = actor !== 'aAdmin' && reply.status === refusal[0] && reply.code === refusal[1]
      if (!unnamed && !outsidersOwn) found.push(`${asked}: ${said(reply)}`)
      if (actor !== 'aAdmin') {
        for (const secret of world.secrets) if (reply.text.includes(secret)) found.push(`${asked}: the answer names ${secret}`)
      }
      const tables = changed(before, await snapshot(world))
      if (tables.length) found.push(`${asked}: rows moved in ${tables.join(', ')}`)
      if (world.fake.calls.length !== sent) found.push(`${asked}: reached DingTalk`)
    }
  }
  return found
}

/**
 * The row's case: the outsiders first, then the control, which is `a` sending the very same request. A refusal that
 * failed is reported before whatever it then did to the control.
 */
export async function onlyTheOwnersOrganization(
  world: World, ask: Ask, refusal: Refusal, control: () => Promise<void>, theirs?: Theirs,
): Promise<void> {
  const found = await crossings(world, ask, refusal, theirs)
  let failed: unknown
  try { await control() } catch (error) { failed = error }
  expect(found, `requests from outside the organization that were not refused as such:\n${found.join('\n')}\n`).toEqual([])
  if (failed) throw failed
}
