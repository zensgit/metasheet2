/**
 * What a platform administrator does to the account of a named person, on real tables and in strict mode: switching it off
 * and on, a new password, reading and ending its sessions, its name and phone, the recycle bin to the end, and what the
 * person may do: roles, namespaces and single codes, one by one and in a batch. It is done for the people the acting
 * organization looks after only. Somebody of another organization is answered like somebody who does not exist, word for
 * word, and leaves the same trace: no row of theirs changes, and the audit says what it says about an id nobody has.
 *
 * The same rights given and taken by an authorization operation: org-grant-writers.db.test.ts.
 *
 * Every case goes through the administration routes. The last block asks in compatibility mode.
 */
import { isDeepStrictEqual } from 'node:util'
import request, { type Test } from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createDirectoryPeople, DIRECTORY_ADMIN, statementsOf, uid, type DirectoryPeople, type Person } from '../helpers/directory-people-fixture'
import type { SeededDirectorySource } from '../helpers/directory-source-fixtures'
import { usePinnedServer } from '../utils/pinned-server'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...(await original<typeof import('../../src/org/multi-org-mode')>()),
  isMultiOrgStrict: () => mode.strict,
  isRequestStrict: () => mode.strict,
}))
vi.mock('../../src/middleware/auth', async (original) => ({
  ...(await original<typeof import('../../src/middleware/auth')>()),
  // The administrator of the fixture, unless a case asks as somebody else.
  authenticate: (req: { get(name: string): string | undefined; user?: unknown }, _res: unknown, next: () => void) => {
    const actor = req.get('x-actor')
    if (actor) req.user = { id: actor, role: 'user', roles: [] }
    next()
  },
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('admin-account-own-org.db.test.ts requires DATABASE_URL')
const suite = baseUrl ? describe : describe.skip

const PASSWORD = 'Chosen-by-the-test-1'
const ROLE = 'stock-prep_puller'
const CODE = 'approvals:read'
const TEMPLATE = 'attendance-employee'
const PHONE = (): string => `137${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`

suite('the account of a person is administered from their own organization (real tables, strict mode)', () => {
  const server = usePinnedServer()
  let people: DirectoryPeople
  let org: string
  let other: string
  let source: SeededDirectorySource
  let setHomeOrg: typeof import('../../src/org/home-org').setHomeOrg

  const call = (method: 'get' | 'post' | 'patch', path: string, body?: object): Test =>
    request(server.url())[method](path).set('x-org', org).send(body)
  const send = (method: 'get' | 'post' | 'patch', path: string, body?: object): Test => call(method, `/api/admin/users${path}`, body)
  const sessionOf = (userId: string): string => `session-${userId}`
  const update = (item: object, extra: object = {}): Test => send('post', '/batch/update', { items: [item], ...extra })

  /** Every way to do one of these things to the person with this id. */
  const ASKS: Record<string, (id: string) => Test> = {
    'switched off': (id) => send('patch', `/${id}/status`, { isActive: false }),
    'switched on': (id) => send('patch', `/${id}/status`, { isActive: true }),
    'given a password': (id) => send('post', `/${id}/reset-password`, { password: PASSWORD }),
    'given a password that is too short': (id) => send('post', `/${id}/reset-password`, { password: 'short' }),
    'sessions read': (id) => send('get', `/${id}/sessions`),
    'sessions ended': (id) => send('post', `/${id}/revoke-sessions`, {}),
    'one session ended': (id) => send('post', `/${id}/sessions/${sessionOf(id)}/revoke`, {}),
    'switched off in a batch': (id) => send('post', '/batch/disable', { userIds: [id], isActive: false }),
    'switched on in a batch': (id) => send('post', '/batch/disable', { userIds: [id], isActive: true }),
    'switched off by an update': (id) => update({ userId: id, isActive: false, name: 'Renamed' }),
    'switched on by an update': (id) => update({ userId: id, isActive: true, name: 'Renamed' }),
    'switched off by an update that only looks': (id) => update({ userId: id, isActive: false, name: 'Renamed' }, { dryRun: true }),
    'deleted, which switches off': (id) => send('post', '/batch/delete', { userIds: [id], mode: 'disable', confirmText: '停用' }),
    'moved to the recycle bin': (id) => send('post', '/batch/delete', { userIds: [id], mode: 'hard', confirmText: '移入回收站' }),
    'restored from the recycle bin': (id) => send('post', '/recycle/restore', { userIds: [id] }),
    'purged from the recycle bin': (id) => send('post', '/recycle/purge', { userIds: [id], confirmText: '立即清除' }),
    'cleaned again after the recycle bin': (id) => send('post', '/recycle/rescrub', { userIds: [id], confirmText: '重新清理' }),
    'renamed': (id) => send('patch', `/${id}/profile`, { name: 'Renamed', department: 'Moved' }),
    'given a phone': (id) => send('patch', `/${id}/profile`, { mobile: PHONE() }),
    'given a name that is too short': (id) => send('patch', `/${id}/profile`, { name: 'x' }),
    'renamed by an update': (id) => update({ userId: id, name: 'Renamed', department: 'Moved' }),
    'given a role by an update': (id) => update({ userId: id, roleId: ROLE }),
    'renamed by an update that only looks': (id) => update({ userId: id, name: 'Renamed' }, { dryRun: true }),
    'given a role': (id) => send('post', `/${id}/roles/assign`, { roleId: ROLE }),
    'a role taken': (id) => send('post', `/${id}/roles/unassign`, { roleId: ROLE }),
    'the last administrator deposed': (id) => send('post', `/${id}/roles/unassign`, { roleId: 'admin' }),
    'a namespace opened': (id) => send('patch', `/${id}/namespaces/stock-prep/admission`, { enabled: true }),
    'a namespace closed': (id) => send('patch', `/${id}/namespaces/stock-prep/admission`, { enabled: false }),
    'a namespace opened for several': (id) => send('post', '/namespaces/stock-prep/admission/bulk', { userIds: [id], enabled: true }),
    'given a code': (id) => call('post', '/api/permissions/grant', { userId: id, permission: CODE }),
    'given a code nobody knows': (id) => call('post', '/api/permissions/grant', { userId: id, permission: 'no:such' }),
    'a code taken': (id) => call('post', '/api/permissions/revoke', { userId: id, permission: CODE }),
    'an old code taken': (id) => call('post', '/api/permissions/legacy/revoke', { userId: id, permission: CODE }),
    'given the codes of a template': (id) => call('post', '/api/admin/permission-templates/apply', { userId: id, templateId: TEMPLATE }),
    'rights read': (id) => call('get', `/api/permissions/user/${id}`),
    'one right asked about': (id) => call('post', '/api/permissions/check', { userId: id, permission: CODE }),
  }
  const ONE_BY_ONE = Object.keys(ASKS).filter((how) => !/batch|update|deleted|bin|several|asked/.test(how))
  /** What is answered about an id nobody has. */
  const unknownTo = (how: string): [status: number, words: string] => {
    if (how === 'one right asked about') return [200, '"allowed":false']
    if (how === 'a namespace opened for several') return [404, '"code":"USERS_NOT_FOUND"']
    return ONE_BY_ONE.includes(how) ? [404, '"code":"NOT_FOUND"'] : [200, '"code":"USER_NOT_FOUND"']
  }

  /** An answer, or a trace, without the id that the request named. */
  const without = (id: string, text: string): string => text.split(id).join('<id>')
  const said = (answer: { status: number; text: string }, id: string) => ({ status: answer.status, text: without(id, answer.text) })

  async function signedIn(who: Person): Promise<Person> {
    await people.q(
      `INSERT INTO user_sessions (id, user_id, issued_at, expires_at, last_seen_at, ip_address, user_agent, created_at, updated_at)
       VALUES ($1, $2, now(), now() + interval '1 day', now(), '203.0.113.7', 'their browser', now(), now())`,
      [sessionOf(who.id), who.id],
    )
    return who
  }
  const person = async (orgs: readonly string[], extra: { pending?: boolean } = {}): Promise<Person> => signedIn(await people.person(orgs, extra))
  async function waitsIn(at: SeededDirectorySource): Promise<Person> {
    const who = await person([], { pending: true })
    await people.link((await people.account(at)).id, who.id)
    return who
  }
  /** Somebody who left: the membership is over, the account and its home organization are still here. */
  async function left(orgId: string): Promise<Person> {
    const who = await person([orgId])
    await people.q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [who.id])
    return who
  }
  const switchOff = (who: Person) => people.q('UPDATE users SET is_active = false WHERE id = $1', [who.id])
  const bin = (who: Person) => people.q(
    'UPDATE users SET active_before_delete = is_active, is_active = false, deleted_at = now(), deleted_by = $2 WHERE id = $1', [who.id, 'test'])
  /** Purged before the audit was cleaned: it still tells the address. */
  async function purged(who: Person): Promise<void> {
    await bin(who)
    await people.q('UPDATE users SET purged_at = now() WHERE id = $1', [who.id])
    await people.q(
      `INSERT INTO audit_logs (event_type, event_category, event_severity, resource_type, resource_id, action, action_details, user_email, org_attribution)
       VALUES ('UPDATE', 'USER', 'INFO', 'user', $1, 'before-the-test', jsonb_build_object('email', $2::text), $2, 'platform')`, [who.id, who.email])
  }
  const holdsRole = (who: Person) => people.q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [who.id, ROLE])
  const holdsCode = (who: Person) => people.q('INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2)', [who.id, CODE])
  const holdsOldCode = (who: Person) => people.q('UPDATE users SET permissions = jsonb_build_array($2::text) WHERE id = $1', [who.id, CODE])

  /** All that these requests may write about anybody, the order of authorization changes included. */
  async function written(): Promise<string> {
    const parts: unknown[] = []
    for (const sql of [
      'SELECT * FROM users ORDER BY id',
      'SELECT user_id, role_id FROM user_roles ORDER BY user_id, role_id',
      'SELECT user_id, permission_code FROM user_permissions ORDER BY user_id, permission_code',
      'SELECT * FROM user_namespace_admissions ORDER BY user_id, namespace',
      'SELECT * FROM user_login_aliases ORDER BY user_id, normalized_value',
      `SELECT id, user_email, action_details FROM audit_logs WHERE action = 'before-the-test' ORDER BY id`,
      'SELECT * FROM user_sessions ORDER BY id',
      'SELECT * FROM user_session_revocations ORDER BY user_id',
      'SELECT subject_id, version FROM subject_authorization_versions ORDER BY subject_id',
    ]) parts.push(await people.q(sql))
    return JSON.stringify(parts)
  }
  /** What became of one person, without the count of authorization changes: moving their home organization raises that too. */
  const fateOf = async (id: string) => (await people.q(
    `SELECT u.name, u.mobile, u.department, u.role, u.permissions, u.is_active, u.password_hash,
            u.deleted_at IS NOT NULL AS binned, u.purged_at IS NOT NULL AS purged,
            (SELECT jsonb_agg(h.role_id ORDER BY h.role_id) FROM user_roles h WHERE h.user_id = u.id) AS roles,
            (SELECT jsonb_agg(p.permission_code ORDER BY p.permission_code) FROM user_permissions p WHERE p.user_id = u.id) AS codes,
            (SELECT jsonb_agg(jsonb_build_array(n.namespace, n.enabled) ORDER BY n.namespace) FROM user_namespace_admissions n WHERE n.user_id = u.id) AS namespaces,
            (SELECT jsonb_agg(a.action_details) FROM audit_logs a WHERE a.resource_id = u.id AND a.action = 'before-the-test') AS told,
            (SELECT s.revoked_at IS NOT NULL FROM user_sessions s WHERE s.user_id = u.id) AS session_ended,
            EXISTS (SELECT 1 FROM user_session_revocations r WHERE r.user_id = u.id) AS sessions_ended
       FROM users u WHERE u.id = $1`, [id]))[0]
  const auditSince = async (ids: ReadonlySet<unknown>): Promise<Array<Record<string, unknown>>> =>
    (await people.q(`SELECT id::text AS id, event_type, event_category, event_severity, action, resource_type, resource_id, org_id,
        org_attribution, action_details FROM audit_logs ORDER BY created_at, id`)).filter((row) => !ids.has(row.id))
  /** Runs one request about `id`: the answer and the audit rows it left, neither with the id. */
  async function traced(ask: (id: string) => PromiseLike<{ status: number; text: string }>, id: string) {
    const before = new Set((await people.q('SELECT id::text AS id FROM audit_logs')).map((row) => row.id))
    const answer = said(await ask(id), id)
    const audit = (await auditSince(before)).map(({ id: _row, ...row }) => without(id, JSON.stringify(row)))
    return { answer, audit }
  }

  beforeAll(async () => {
    people = await createDirectoryPeople(baseUrl!, 'adminaccount')
    ;[org, other] = [await people.org(), await people.org()]
    source = await people.connection(org)
    ;({ setHomeOrg } = await import('../../src/org/home-org'))
    const { adminUsersRouter } = await import('../../src/routes/admin-users')
    const { adminHomeOrgRouter } = await import('../../src/routes/admin-home-org')
    const { permissionsRouter } = await import('../../src/routes/permissions')
    server.setApp(people.app((use) => {
      use('/', adminUsersRouter())
      use('/', permissionsRouter())
      use('/api/admin', adminHomeOrgRouter())
    }))
  }, 300_000)

  afterAll(async () => {
    await (await import('../../src/integration/db/connection-pool')).poolManager.close()
    await people?.close()
  }, 60_000)

  /** The ways that write, and the state of the person they start from. */
  const WRITES: Record<string, { ask: (id: string) => Test; from?: (who: Person) => Promise<unknown> }> = {
    ...Object.fromEntries([
      'switched off', 'given a password', 'sessions ended', 'one session ended', 'switched off in a batch',
      'switched off by an update', 'deleted, which switches off', 'moved to the recycle bin',
      'renamed', 'given a phone', 'renamed by an update', 'given a role by an update', 'given a role', 'a namespace opened',
      'a namespace opened for several', 'given a code', 'given the codes of a template',
    ].map((how) => [how, { ask: ASKS[how] }])),
    'switched on': { ask: ASKS['switched on'], from: switchOff },
    'sessions ended by an update of an account that is off': { ask: (id) => update({ userId: id, isActive: false }), from: switchOff },
    'restored from the recycle bin': { ask: ASKS['restored from the recycle bin'], from: bin },
    'purged from the recycle bin': { ask: ASKS['purged from the recycle bin'], from: bin },
    'cleaned again after the recycle bin': { ask: ASKS['cleaned again after the recycle bin'], from: purged },
    'a role taken': { ask: ASKS['a role taken'], from: holdsRole },
    'a code taken': { ask: ASKS['a code taken'], from: holdsCode },
    'an old code taken': { ask: ASKS['an old code taken'], from: holdsOldCode },
  }
  const WRITTEN = Object.keys(WRITES)

  describe('somebody of another organization is answered like somebody who does not exist', () => {
    const OTHERS: Record<string, () => Promise<Person>> = {
      'a member of another organization': () => person([other]),
      'one who is switched off there': async () => { const who = await person([other]); await switchOff(who); return who },
      'one in the recycle bin there': async () => { const who = await person([other]); await bin(who); return who },
      'an administrator of the platform at home there': async () => {
        const who = await person([other])
        await people.q(`UPDATE users SET role = 'admin' WHERE id = $1`, [who.id])
        return who
      },
      'a member here who is at home elsewhere': () => person([other, org]),
      'an account in use without an organization, linked here': async () => {
        const who = await person([])
        await people.link((await people.account(source)).id, who.id)
        return who
      },
      'somebody who waits in another organization': async () => waitsIn(await people.connection(other)),
      'one who was purged there': async () => { const who = await person([other]); await purged(who); return who },
      'one who holds rights there': async () => {
        const who = await person([other])
        await holdsRole(who)
        await holdsCode(who)
        await holdsOldCode(who)
        return who
      },
    }

    it.each(Object.keys(OTHERS))('%s', async (kind) => {
      const [who, nobody] = [await OTHERS[kind](), `nobody-${uid()}`]
      // Every way is asked before anything is said, so that a red run names all that tell the two apart.
      const told: Record<string, unknown> = {}
      const wrote: string[] = []
      const nobodyIs: Record<string, unknown> = {}
      for (const [how, ask] of Object.entries(ASKS)) {
        const before = await written()
        const theirs = await traced(ask, who.id)
        if (await written() !== before) wrote.push(how)
        const unknown = await traced(ask, nobody)
        if (!isDeepStrictEqual(theirs, unknown)) told[how] = theirs
        const [status, words] = unknownTo(how)
        if (unknown.answer.status !== status || !unknown.answer.text.includes(words)) nobodyIs[how] = unknown.answer
      }
      expect({ wrote, told: Object.keys(told), nobodyIs }, JSON.stringify(told).slice(0, 2000)).toEqual({ wrote: [], told: [], nobodyIs: {} })
    })

    it('an update finds nobody by their address either, alone or together with an id', async () => {
      const [who, own, unknown] = [await person([other]), await person([org]), `mail-${uid()}@people.test`]
      const before = await written()
      const items: Record<string, (email: string) => object> = {
        'the address alone': (email) => ({ email, isActive: false }),
        'the address and the id of one of ours': (email) => ({ email, userId: own.id, isActive: false }),
        'the address alone, for a name': (email) => ({ email, name: 'Renamed' }),
        'the address and the id of one of ours, for a role': (email) => ({ email, userId: own.id, roleId: ROLE }),
      }
      for (const [how, item] of Object.entries(items)) {
        const ask = (email: string) => update(item(email))
        expect(await traced(ask, who.email), how).toEqual(await traced(ask, unknown))
      }
      const both = await update({ userId: who.id, email: who.email, isActive: true })
      const neither = await update({ userId: 'nobody', email: unknown, isActive: true })
      expect(without(who.email, said(both, who.id).text)).toBe(without(unknown, said(neither, 'nobody').text))
      expect(await written()).toBe(before)
    })

    it('in a batch with others: ours are done, theirs fail like an id nobody has', async () => {
      const off = { is_active: false, sessions_ended: true }
      const BATCHES: Record<string, [ask: (ids: string[]) => Test, done: object]> = {
        disable: [(userIds) => send('post', '/batch/disable', { userIds, isActive: false }), off],
        update: [(ids) => send('post', '/batch/update', { items: ids.map((userId) => ({ userId, isActive: false })) }), off],
        'update of a name': [(ids) => send('post', '/batch/update', { items: ids.map((userId) => ({ userId, name: 'Renamed' })) }), { name: 'Renamed' }],
        'update of a role': [(ids) => send('post', '/batch/update', { items: ids.map((userId) => ({ userId, roleId: ROLE })) }), { roles: [ROLE] }],
        'delete, which switches off': [(userIds) => send('post', '/batch/delete', { userIds, mode: 'disable', confirmText: '停用' }), off],
        'move to the recycle bin': [(userIds) => send('post', '/batch/delete', { userIds, mode: 'hard', confirmText: '移入回收站' }), off],
      }
      for (const [how, [ask, done]] of Object.entries(BATCHES)) {
        const [own, foreign, nobody] = [await person([org]), await person([other]), `nobody-${uid()}`]
        const fate = await fateOf(foreign.id)
        const answer = await ask([foreign.id, own.id, nobody])
        expect([answer.status, answer.body.data?.successCount, answer.body.data?.failureCount], `${how}: ${answer.text}`).toEqual([200, 1, 2])
        const [theirs, ours, unknown] = answer.body.data.results as Array<Record<string, unknown>>
        expect(ours, how).toMatchObject({ index: 1, ok: true, userId: own.id })
        expect({ ...theirs, index: 0, userId: '' }, how).toEqual({ ...unknown, index: 0, userId: '' })
        expect(theirs, how).toMatchObject({ index: 0, ok: false, userId: foreign.id, email: null, code: 'USER_NOT_FOUND' })
        expect(await fateOf(own.id), how).toMatchObject(done)
        expect(await fateOf(foreign.id), how).toEqual(fate)
      }
    })

    it('a namespace is opened for all of the people named or for none, and the answer names those who are not known', async () => {
      const [own, foreign, nobody] = [await person([org]), await person([other]), `nobody-${uid()}`]
      const before = await written()
      const open = (userIds: string[]) => send('post', '/namespaces/stock-prep/admission/bulk', { userIds, enabled: true })
      const answer = await open([foreign.id, own.id, nobody])
      expect([answer.status, answer.body.error?.code, answer.body.error?.details]).toEqual([404, 'USERS_NOT_FOUND', { missingUserIds: [foreign.id, nobody] }])
      expect(await written()).toBe(before)
      expect((await open([own.id])).status).toBe(200)
      expect(await fateOf(own.id)).toMatchObject({ namespaces: [['stock-prep', true]] })
    })

    it('whoever is no platform administrator is refused first, whomever they name', async () => {
      const [member, own, foreign] = [await person([org]), await person([org]), await person([other])]
      const before = await written()
      for (const [how, ask] of Object.entries(ASKS)) {
        const answers: Array<ReturnType<typeof said>> = []
        for (const id of [own.id, foreign.id, `nobody-${uid()}`]) answers.push(said(await ask(id).set('x-actor', member.id), id))
        expect(answers.map(({ status }) => status), how).toEqual([403, 403, 403])
        expect(new Set(answers.map(({ text }) => text)).size, how).toBe(1)
      }
      expect(await written()).toBe(before)
      // Their own rights they read as before, and so does an administrator who is at home nowhere.
      for (const actor of [member.id, DIRECTORY_ADMIN]) {
        const theirs = await ASKS['rights read'](actor).set('x-actor', actor)
        expect([theirs.status, theirs.body.userId]).toEqual([200, actor])
        expect((await ASKS['one right asked about'](actor).set('x-actor', actor)).status).toBe(200)
      }
    })

    it('the recycle bin is emptied and cleaned again for the own people only, and by the sweep for everybody', async () => {
      const [own, foreign, nobody] = [await person([org]), await person([other]), `nobody-${uid()}`]
      for (const who of [own, foreign]) await bin(who)
      const empty = await send('post', '/recycle/purge', { userIds: [foreign.id, own.id, nobody], confirmText: '立即清除' })
      expect(empty.body.data.results.map((row: { ok: boolean; code: string | null }) => [row.ok, row.code]))
        .toEqual([[false, 'USER_NOT_FOUND'], [true, null], [false, 'USER_NOT_FOUND']])
      expect([(await fateOf(own.id)).purged, (await fateOf(foreign.id)).purged]).toEqual([true, false])

      await people.q(`UPDATE users SET purge_after = now() - interval '1 day' WHERE id = $1`, [foreign.id])
      const { purgeDueRecycleUsers } = await import('../../src/admin/user-recycle')
      expect(await purgeDueRecycleUsers()).toBe(1)
      expect((await fateOf(foreign.id)).purged).toBe(true)

      const [ours, theirs] = [await person([org]), await person([other])]
      for (const who of [ours, theirs]) await purged(who)
      const clean = await send('post', '/recycle/rescrub', { userIds: [theirs.id, ours.id, nobody], confirmText: '重新清理' })
      expect(clean.body.data.results.map((row: { ok: boolean }) => row.ok)).toEqual([false, true, false])
      expect([(await fateOf(ours.id)).told, (await fateOf(theirs.id)).told]).toEqual([[{ email: null }], [{ email: theirs.email }]])
      // A cleaning that is refused has its receipt as well, and the receipt does not name whom it was about.
      const receipts = (await traced(ASKS['cleaned again after the recycle bin'], theirs.id)).audit.filter((row) => row.includes('"action":"rescrub"'))
      expect(receipts).toEqual([expect.stringContaining('"outcome":"USER_NOT_FOUND"')])
      expect(receipts[0]).not.toContain('<id>')
    })

    it('ended sessions are listed of the own people, and by whom only when that is one of them', async () => {
      const tag = `listed-${uid()}`
      const [ours, colleague, gone, waiting] = [await person([org]), await person([org]), await left(org), await waitsIn(source)]
      const [foreign, stranger, homeless] = [await person([other]), await person([other]), await person([])]
      const ended: Array<[whose: Person, by: Person]> = [
        [ours, colleague], [gone, stranger], [waiting, colleague], [foreign, colleague], [homeless, colleague]]
      for (const [whose, by] of ended) {
        await people.q('INSERT INTO user_session_revocations (user_id, revoked_after, updated_at, updated_by, reason) VALUES ($1, now(), now(), $2, $3)',
          [whose.id, by.id, tag])
      }
      const list = (q: string, more = '') => call('get', `/api/admin/session-revocations?q=${encodeURIComponent(q)}${more}`)
      const answer = await list(tag)
      expect(answer.status, answer.text).toBe(200)
      const { items, total } = answer.body.data
      expect(total).toBe(3)
      expect(Object.fromEntries(items.map((row: Record<string, unknown>) => [row.user_id, [row.user_email, row.updated_by_email]]))).toEqual({
        [ours.id]: [ours.email, colleague.email], [gone.id]: [gone.email, null], [waiting.id]: [waiting.email, colleague.email],
      })
      const second = (await list(tag, '&page=2&pageSize=2')).body.data
      expect([second.items.length, second.total]).toEqual([1, 3])
      // Looking for them finds no more than looking for an address nobody has.
      for (const q of [foreign.email, foreign.id, stranger.email, homeless.email, `mail-${uid()}@people.test`]) {
        const found = (await list(q)).body.data
        expect([found.items, found.total], q).toEqual([[], 0])
      }
      expect((await list(ours.email)).body.data.total).toBe(1)
      const without = await list(tag).unset('x-org')
      expect([without.status, without.body.error?.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])

      mode.strict = false
      try {
        const all = (await list(tag).unset('x-org')).body.data
        expect([all.total, all.items.length]).toEqual([5, 5])
        expect(all.items.find((row: Record<string, unknown>) => row.user_id === gone.id).updated_by_email).toBe(stranger.email)
      } finally {
        mode.strict = true
      }
    })

    it('with one home for everybody in force, whoever still is a member elsewhere is not moved here to be acted on', async () => {
      const rule = (value: 'shadow' | 'enforcing') => people.q(`BEGIN; SET LOCAL session_replication_role = replica;
        UPDATE org_isolation_rules SET mode = '${value}' WHERE rule = 'single_home'; COMMIT`)
      const move = async (who: Person) => {
        const answer = await send('post', `/${who.id}/home-org`, { orgId: org })
        return [answer.status, answer.body.error?.code]
      }
      const [member, leftWithRights, gone] = [await person([other]), await left(other), await left(other)]
      await holdsRole(leftWithRights)
      await rule('enforcing')
      try {
        for (const [who, code] of [[member, 'HOME_ORG_ACTIVE_MEMBERSHIP'], [leftWithRights, 'HOME_ORG_GRANTS_REMAIN']] as const) {
          const before = await written()
          expect(await move(who)).toEqual([409, code])
          expect(await people.homeOf(who.id)).toBe(other)
          for (const how of ['switched off', 'given a password', 'given a role', 'given a code', 'renamed']) expect((await ASKS[how](who.id)).status, how).toBe(404)
          expect(await written()).toBe(before)
        }
        // Somebody who left and holds nothing any more is moved, and is one of the own people from then on.
        expect(await move(gone)).toEqual([200, undefined])
        expect((await ASKS['switched off'](gone.id)).status).toBe(200)
      } finally {
        await rule('shadow')
      }
      // While the rule only watches, the move goes through: isolation is not to be opened before the rule is in force.
      expect(await move(member)).toEqual([200, undefined])
      expect((await ASKS['switched off'](member.id)).status).toBe(200)
    })
  })

  describe('the people of the organization', () => {
    const OURS: Record<string, () => Promise<Person>> = {
      'somebody who works here': () => person([org]),
      'somebody who left and has no other': () => left(org),
    }
    it.each(Object.keys(OURS))('%s: every one of these is carried out', async (kind) => {
      const who = await OURS[kind]()
      const ask = async (how: string) => {
        const answer = await ASKS[how](who.id)
        expect(answer.status, `${how}: ${answer.text}`).toBe(200)
        if (!ONE_BY_ONE.includes(how)) expect(answer.body.data.successCount, `${how}: ${answer.text}`).toBe(1)
        return answer
      }
      expect((await ask('sessions read')).body.data.items).toMatchObject([{ id: sessionOf(who.id), userId: who.id, revokedAt: null }])
      await ask('one session ended')
      expect(await fateOf(who.id)).toMatchObject({ session_ended: true, sessions_ended: false })
      await ask('sessions ended')
      expect(await fateOf(who.id)).toMatchObject({ is_active: true, password_hash: 'x', sessions_ended: true })
      // Not vacuous above: a request that is carried out says in the audit whom it was about.
      const reset = await traced(ASKS['given a password'], who.id)
      expect([reset.answer.status, reset.audit.length, reset.audit[0]?.includes('"resource_id":"<id>"')]).toEqual([200, 1, true])
      expect((await fateOf(who.id)).password_hash).not.toBe('x')
      const short = await ASKS['given a password that is too short'](who.id)
      expect([short.status, short.body.error?.code]).toEqual([400, 'PASSWORD_TOO_SHORT'])
      for (const [off, on] of [
        ['switched off', 'switched on'], ['switched off in a batch', 'switched on in a batch'],
        ['switched off by an update', 'switched on by an update'], ['deleted, which switches off', 'switched on'],
        ['moved to the recycle bin', 'restored from the recycle bin'],
      ]) {
        await ask(off)
        expect(await fateOf(who.id), off).toMatchObject({ is_active: false, binned: off.includes('bin') })
        await ask(on)
        expect(await fateOf(who.id), on).toMatchObject({ is_active: true, binned: false })
      }
    })

    it('somebody who waits for activation here is known, and is not switched on past the activation', async () => {
      const who = await waitsIn(source)
      const on = await ASKS['switched on'](who.id)
      expect([on.status, on.body.error?.code], on.text).toEqual([400, 'PENDING_ACTIVATE_BYPASS_FORBIDDEN'])
      expect((await ASKS['sessions read'](who.id)).status).toBe(200)
      expect((await ASKS['switched off'](who.id)).status).toBe(200)
      // What somebody holds already stops the activation: the organization they wait in takes it away again.
      const activate = () => send('post', `/${who.id}/activate`, { mode: 'admin_no_password' })
      expect((await ASKS['given a role'](who.id)).status).toBe(200)
      expect((await activate()).body.error?.code).toBe('ACTIVATE_HOME_ORG_ELSEWHERE')
      expect((await ASKS['a role taken'](who.id)).status).toBe(200)
      const activated = await activate()
      expect(activated.status, activated.text).toBe(200)
      expect(await people.homeOf(who.id)).toBe(org)
    })

    it('their rights are read', async () => {
      const who = await person([org])
      await holdsCode(who)
      const [read, asked] = [await ASKS['rights read'](who.id), await ASKS['one right asked about'](who.id)]
      expect([read.status, read.body.direct, asked.status, asked.body.allowed]).toEqual([200, [CODE], 200, true])
    })

    it.each(WRITTEN)('%s: also of somebody who left', async (how) => {
      const { ask, from } = WRITES[how]
      for (const who of [await person([org]), await left(org)]) {
        await from?.(who)
        const fate = await fateOf(who.id)
        const answer = await ask(who.id)
        expect(answer.status, answer.text).toBe(200)
        if (answer.body.data?.results) expect(answer.body.data.failureCount, answer.text).toBe(0)
        expect(await fateOf(who.id)).not.toEqual(fate)
      }
    })
  })

  describe('two at once', () => {
    /** True once this many connections wait for a lock; false when the work is over without. */
    async function untilWaiting(count: number, still: Promise<unknown>): Promise<boolean> {
      let over = false
      const done = () => { over = true }
      void still.then(done, done)
      for (let i = 0; i < 400 && !over; i += 1) {
        const [{ n }] = await people.q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)
        if (Number(n) >= count) return true
        await new Promise((next) => setTimeout(next, 10))
      }
      return false
    }

    it.each(WRITTEN)('a home organization that moves while the request waits for the account refuses it (%s)', async (how) => {
      const { ask, from } = WRITES[how]
      const [who, nobody] = [await left(org), `nobody-${uid()}`]
      await from?.(who)
      const fate = await fateOf(who.id)
      // The move is the product's own: it holds the account, and is stopped at the row it is about to change.
      const { waited, ...answer } = await people.whileHeld('nobody', async (holder) => {
        await holder.query('SELECT 1 FROM user_home_org WHERE user_id = $1 FOR UPDATE', [who.id])
        const moved = setHomeOrg({ userId: who.id, orgId: other, actorId: DIRECTORY_ADMIN })
        expect(await untilWaiting(1, moved)).toBe(true)
        const asked = traced(ask, who.id)
        const waited = await untilWaiting(2, asked)
        await holder.query('COMMIT')
        expect(await moved).toMatchObject({ changed: true, home: { orgId: other } })
        return { waited, ...await asked }
      })
      expect(answer).toEqual(await traced(ask, nobody))
      expect(await fateOf(who.id)).toEqual(fate)
      expect(waited).toBe(true)
    })

    it.each(WRITTEN)('an account of another organization that is in use there is not waited for (%s)', async (how) => {
      const { ask, from } = WRITES[how]
      const [who, nobody] = [await person([other]), `nobody-${uid()}`]
      await from?.(who)
      const { deriveUserAccessLockKey, USER_ACCESS_LOCK_NAMESPACE } = await import('../../src/auth/user-access-lock')
      const before = await written()
      const answer = await people.whileHeld(who.id, async (holder) => {
        await holder.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, deriveUserAccessLockKey(who.id)])
        return traced(ask, who.id)
      })
      expect(answer).toEqual(await traced(ask, nobody))
      expect(await written()).toBe(before)
    })
  })

  it.each(Object.keys(ASKS))('a session without an organization gets nothing (%s)', async (how) => {
    const who = await person([org])
    const before = await written()
    const answer = await ASKS[how](who.id).unset('x-org')
    expect([answer.status, answer.body.error?.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
    expect(await written()).toBe(before)
  })

  describe('compatibility mode is as before', () => {
    beforeAll(() => { mode.strict = false })
    afterAll(() => { mode.strict = true })

    it.each(WRITTEN)('an administrator reaches anybody, and nobody is asked where they belong (%s)', async (how) => {
      const { ask, from } = WRITES[how]
      const who = await person([other])
      await from?.(who)
      const fate = await fateOf(who.id)
      const statements = await statementsOf(async () => {
        const answer = await ask(who.id).unset('x-org')
        expect(answer.status, answer.text).toBe(200)
        if (answer.body.data?.results) expect(answer.body.data.failureCount, answer.text).toBe(0)
      })
      expect(await fateOf(who.id)).not.toEqual(fate)
      expect(statements.filter((sql) => sql.includes('user_home_org'))).toEqual([])
      // One session is ended and a name changed by one statement, without the account being held.
      if (how === 'one session ended' || how === 'renamed') expect(statements.filter((sql) => /^BEGIN|pg_advisory_xact_lock/.test(sql))).toEqual([])
    })

    it('sessions and rights are read of anybody', async () => {
      const who = await person([other])
      await holdsCode(who)
      const answer = await ASKS['sessions read'](who.id).unset('x-org')
      expect([answer.status, answer.body.data?.items?.[0]?.id]).toEqual([200, sessionOf(who.id)])
      const [read, asked] = [await ASKS['rights read'](who.id).unset('x-org'), await ASKS['one right asked about'](who.id).unset('x-org')]
      expect([read.status, read.body.direct, asked.body.allowed]).toEqual([200, [CODE], true])
      // An id nobody has is no error there, as before.
      expect((await ASKS['rights read'](`nobody-${uid()}`).unset('x-org')).status).toBe(200)
    })
  })
})
