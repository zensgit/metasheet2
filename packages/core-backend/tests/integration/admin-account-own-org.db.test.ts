/**
 * What a platform administrator does to the account of a named person, on real tables and in strict mode: switching it off
 * and on, a new password, reading and ending its sessions, its name and phone, the recycle bin to the end, and what the
 * person may do: roles, namespaces and single codes, one by one and in a batch. It is done for the people the acting
 * organization looks after only. Somebody of another organization is answered like somebody who does not exist, word for
 * word, and leaves the same trace: no row of theirs changes, and the audit says what it says about an id nobody has.
 *
 * A new account is at home from the start: in the organization named, or else in the one of the session, never nowhere.
 * Another organization than that of the session is named for its first administrator only: once it has an administrator in
 * use it is as unknown as one nobody has. The readiness report counts those who hold a right and are at home nowhere.
 *
 * The same rights given and taken by an authorization operation: org-grant-writers.db.test.ts.
 *
 * Every case goes through the administration routes. The last block asks in compatibility mode.
 */
import { randomUUID } from 'node:crypto'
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
  const oneHome = (value: 'shadow' | 'enforcing') => people.q(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE org_isolation_rules SET mode = '${value}' WHERE rule = 'single_home'; COMMIT`)
  const holdsRole = (who: Person) => people.q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [who.id, ROLE])
  const holdsCode = (who: Person) => people.q('INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2)', [who.id, CODE])
  const holdsOldCode = (who: Person) => people.q('UPDATE users SET permissions = jsonb_build_array($2::text) WHERE id = $1', [who.id, CODE])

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
      expect(Object.fromEntries(items.map((row: Record<string, unknown>) => [row.user_id, [row.user_email, row.updated_by, row.updated_by_email]]))).toEqual({
        [ours.id]: [ours.email, colleague.id, colleague.email], [gone.id]: [gone.email, null, null], [waiting.id]: [waiting.email, colleague.id, colleague.email],
      })
      expect(answer.text).not.toContain(stranger.id)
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
        expect(all.items.find((row: Record<string, unknown>) => row.user_id === gone.id)).toMatchObject({ updated_by: stranger.id, updated_by_email: stranger.email })
      } finally {
        mode.strict = true
      }
    })

    it('with one home for everybody in force, whoever still is a member elsewhere is not moved here to be acted on', async () => {
      const move = async (who: Person) => {
        const answer = await send('post', `/${who.id}/home-org`, { orgId: org })
        return [answer.status, answer.body.error?.code]
      }
      const [member, leftWithRights, gone] = [await person([other]), await left(other), await left(other)]
      await holdsRole(leftWithRights)
      await oneHome('enforcing')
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
        await oneHome('shadow')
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

  describe('a new account', () => {
    const made = () => `stock-prep_c_${uid()}`
    /** Roles that the stock preparation of an organization made; nobody made the last one. */
    const role = { ours: made(), theirs: made(), unknown: made() }
    type Way = 'alone' | 'in a batch'
    const WAYS: readonly Way[] = ['alone', 'in a batch']
    const ask = (way: Way, item: object, query = ''): Test => way === 'alone'
      ? send('post', query, { name: 'Born', password: PASSWORD, ...item })
      : send('post', `/batch/create${query}`, { items: [{ name: 'Born', ...item }] })

    /** Everything about an account that was asked for, and the answer without its address. */
    async function bornOf(email: string) {
      const found = await people.q(`SELECT u.id, (SELECT h.org_id FROM user_home_org h WHERE h.user_id = u.id) AS home,
          (SELECT jsonb_agg(o.org_id) FROM user_orgs o WHERE o.user_id = u.id AND o.is_active) AS orgs,
          (SELECT jsonb_agg(r.role_id) FROM user_roles r WHERE r.user_id = u.id) AS roles
        FROM users u WHERE u.email = $1`, [email])
      return found[0] as { id: string; home: string | null; orgs: string[] | null; roles: string[] | null } | undefined
    }
    async function born(way: Way, item: object, change: (test: Test) => Test = (test) => test, query = '') {
      const email = `born-${uid()}@people.test`
      const answer = await change(ask(way, { email, ...item }, query))
      return { status: answer.status, text: without(email, answer.text), code: answer.body.error?.code, account: await bornOf(email) }
    }

    /** What an account may start with. */
    const STARTS: Record<string, { item: object; alone?: true }> = {
      'nothing': { item: {} },
      'a role': { item: { roleId: ROLE } },
      'a role of the organization': { item: { roleId: role.ours } },
      'the role of an administrator': { item: { roleId: 'admin' } },
      'being an administrator by the account row': { item: { role: 'admin' }, alone: true },
      'the role, codes and namespace of a preset': { item: { presetId: TEMPLATE, admissionNamespaces: ['attendance'] }, alone: true },
      'a role, and no organization said as null': { item: { roleId: ROLE, attendanceOrgId: null } },
      'a role, and no organization said as blanks': { item: { roleId: ROLE, attendanceOrgId: '  ' } },
    }
    const EVERY = Object.entries(STARTS).flatMap(([start, { item, alone }]) =>
      WAYS.filter((way) => !alone || way === 'alone').map((way) => [way, start, item] as const))

    beforeAll(async () => {
      for (const [id, orgId] of [[role.ours, org], [role.theirs, other]]) {
        await people.q('INSERT INTO roles (id, name) VALUES ($1, $1)', [id])
        await people.q('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [id, orgId])
      }
    })

    it.each(EVERY)('%s, with %s: is at home in the organization of the session, which looks after it', async (way, _start, item) => {
      const { status, text, account } = await born(way, item)
      expect({ status, home: account?.home, orgs: account?.orgs }, text).toEqual({ status: 200, home: org, orgs: [org] })
      const { roleId } = item as { roleId?: string }
      if (roleId) expect(account!.roles).toEqual([roleId])
      expect((await send('post', `/${account!.id}/roles/assign`, { roleId: ROLE })).status).toBe(200)
      expect((await send('post', `/${account!.id}/roles/unassign`, { roleId: ROLE })).status).toBe(200)
      expect((await ASKS['switched off'](account!.id)).status).toBe(200)
      expect((await ASKS['rights read'](account!.id).set('x-org', other)).status).toBe(404)
    })

    it.each(EVERY)('%s, with %s: is not made for a session without an organization', async (way, _start, item) => {
      const before = await written()
      const { status, code, account } = await born(way, item, (test) => test.unset('x-org'))
      expect({ status, code, account }).toEqual({ status: 403, code: 'SESSION_ORG_REQUIRED', account: undefined })
      expect(await written()).toBe(before)
    })

    it.each(WAYS)('with a role of another organization nobody is made, in the words for a role nobody has (%s)', async (way) => {
      const before = await written()
      const [theirs, unknown] = [await born(way, { roleId: role.theirs }), await born(way, { roleId: role.unknown })]
      expect(theirs).toEqual(unknown)
      expect(theirs).toMatchObject(way === 'alone' ? { status: 422, code: 'PRINCIPAL_NOT_IN_ORG', account: undefined } : { status: 200, account: undefined })
      if (way === 'in a batch') expect(theirs.text).toContain('"code":"ROLE_NOT_FOUND","message":"角色不存在"')
      expect(await written()).toBe(before)
    })

    it('in one batch: those with our role or none are made here, those with a role of others are not', async () => {
      const emails = [0, 1, 2, 3].map(() => `born-${uid()}@people.test`)
      const roles = [role.theirs, role.ours, role.unknown, undefined]
      const answer = await send('post', '/batch/create', { items: emails.map((email, i) => ({ email, name: 'Born', roleId: roles[i] })) })
      expect(answer.body.data.results.map((row: { ok: boolean; code: string | null }) => [row.ok, row.code]), answer.text)
        .toEqual([[false, 'ROLE_NOT_FOUND'], [true, null], [false, 'ROLE_NOT_FOUND'], [true, null]])
      const accounts = await Promise.all(emails.map(bornOf))
      expect(accounts.map((account) => account && [account.home, account.roles])).toEqual([undefined, [org, [role.ours]], undefined, [org, null]])
    })

    it('an address that is taken is said to be in the recycle bin of the own people only', async () => {
      const binned = async (who: Person) => { await bin(who); return who }
      const taken: Record<string, [who: Person, code: string]> = {
        'ours, in use': [await person([org]), 'EMAIL_ALREADY_EXISTS'],
        'ours, in the bin': [await binned(await person([org])), 'USER_IN_RECYCLE_BIN'],
        'one who waits here, in the bin': [await binned(await waitsIn(source)), 'USER_IN_RECYCLE_BIN'],
        'theirs, in use': [await person([other]), 'EMAIL_ALREADY_EXISTS'],
        'theirs, in the bin': [await binned(await person([other])), 'EMAIL_ALREADY_EXISTS'],
        'theirs and a member here, in the bin': [await binned(await person([other, org])), 'EMAIL_ALREADY_EXISTS'],
        'of nobody, in the bin': [await binned(await person([])), 'EMAIL_ALREADY_EXISTS'],
      }
      const asked = Object.entries(taken)
      /** What is said of each, without the address and the place in the batch. */
      const create = async (change: (test: Test) => Test = (test) => test) => {
        const answer = await change(send('post', '/batch/create', { items: asked.map(([, [who]]) => ({ email: who.email.toUpperCase(), name: 'Born' })) }))
        const results = answer.body.data.results as Array<Record<string, unknown>>
        return Object.fromEntries(asked.map(([which], i) => [which, { ...results[i], email: undefined, index: undefined }]))
      }
      const before = await written()
      const told = await create()
      expect(Object.fromEntries(Object.entries(told).map(([which, row]) => [which, (row as { code?: unknown }).code])))
        .toEqual(Object.fromEntries(asked.map(([which, [, code]]) => [which, code])))
      expect(told['theirs, in the bin']).toEqual(told['theirs, in use'])
      expect(await written()).toBe(before)

      mode.strict = false
      try {
        const all = await create((test) => test.unset('x-org'))
        expect(Object.entries(all).filter(([, row]) => (row as { code?: unknown }).code === 'USER_IN_RECYCLE_BIN').map(([which]) => which))
          .toEqual(asked.map(([which]) => which).filter((which) => which.endsWith('in the bin')))
      } finally {
        mode.strict = true
      }
    })

    it('a header, a query or a field of another name that says another organization moves nobody there', async () => {
      const groups = { ours: randomUUID(), theirs: randomUUID() }
      for (const [id, orgId] of [[groups.ours, org], [groups.theirs, other]]) {
        await people.q('INSERT INTO attendance_groups (id, org_id, name) VALUES ($1, $2, $3)', [id, orgId, `Group ${id}`])
      }
      const steered = (way: Way, item: object) => born(way, { ...item, orgId: other, tenantId: other },
        (test) => test.set('x-org-id', other).set('x-tenant-id', other), `?orgId=${other}&tenantId=${other}`)
      for (const way of WAYS) expect((await steered(way, { roleId: ROLE })).account, way).toMatchObject({ home: org, orgs: [org] })
      // A batch has no field for an organization at all.
      expect((await steered('in a batch', { roleId: ROLE, attendanceOrgId: other })).account).toMatchObject({ home: org, orgs: [org] })
      const ours = await steered('alone', { roleId: ROLE, attendanceGroupId: groups.ours })
      expect(ours.account, ours.text).toMatchObject({ home: org, orgs: [org] })
      expect(await people.q('SELECT org_id, group_id FROM attendance_group_members WHERE user_id = $1', [ours.account!.id]))
        .toEqual([{ org_id: org, group_id: groups.ours }])
      const theirs = await steered('alone', { roleId: ROLE, attendanceGroupId: groups.theirs })
      expect([theirs.status, theirs.code, theirs.account]).toEqual([404, 'ATTENDANCE_GROUP_NOT_FOUND', undefined])
      // Even an organization that may be named, because nobody administers it, does not bring its groups.
      const [{ at }, group] = [await unadministered(), randomUUID()]
      await people.q('INSERT INTO attendance_groups (id, org_id, name) VALUES ($1, $2, $3)', [group, at, `Group ${group}`])
      const both = await born('alone', { roleId: ROLE, attendanceOrgId: at, attendanceGroupId: group })
      expect([both.status, both.code, both.account]).toEqual([400, 'ATTENDANCE_ORG_CONFLICT', undefined])
    })

    /** An organization nobody administers yet, with a role its stock preparation made. */
    async function unadministered(): Promise<{ at: string; its: string }> {
      const [at, its] = [await people.org(), made()]
      await people.q('INSERT INTO roles (id, name) VALUES ($1, $1)', [its])
      await people.q('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [its, at])
      return { at, its }
    }
    /** What the audit says about the making of an account, that of the platform first. */
    const auditOf = (id: string) => people.q(
      `SELECT org_id, org_attribution, action_details FROM audit_logs WHERE resource_type = 'user' AND resource_id = $1 AND action = 'create'
        ORDER BY org_id NULLS FIRST`, [id])

    it('another organization named: made and at home there, with a role of theirs only, and in the audit of the platform and in theirs', async () => {
      const { at, its } = await unadministered()
      const first = await born('alone', { attendanceOrgId: at, roleId: its })
      expect(first.account, first.text).toMatchObject({ home: at, orgs: [at], roles: [its] })
      const id = first.account!.id
      const details = expect.objectContaining({ orgId: at, actingOrgId: org, adminUserId: DIRECTORY_ADMIN, roleId: its })
      expect(await auditOf(id)).toEqual([
        { org_id: null, org_attribution: 'platform', action_details: details }, { org_id: at, org_attribution: 'org', action_details: details },
      ])
      // From then on it is theirs, like every other account there.
      for (const how of ['given a role', 'switched off', 'rights read']) expect((await ASKS[how](id)).status, how).toBe(404)
      expect((await ASKS['given a role'](id).set('x-org', at)).status).toBe(200)

      const withOurs = await born('alone', { attendanceOrgId: at, roleId: role.ours })
      expect([withOurs.status, withOurs.code, withOurs.account]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG', undefined])
      const nowhere = await born('alone', { attendanceOrgId: at, roleId: its }, (test) => test.unset('x-org'))
      expect([nowhere.status, nowhere.code, nowhere.account]).toEqual([403, 'SESSION_ORG_REQUIRED', undefined])
      const own = await born('alone', { attendanceOrgId: org, roleId: role.ours })
      expect(own.account, own.text).toMatchObject({ home: org, orgs: [org] })
      const [audited, ...more] = await auditOf(own.account!.id)
      expect(audited.org_attribution).not.toBe('platform')
      expect(audited.action_details).not.toHaveProperty('actingOrgId')
      expect(more).toEqual([])
    })

    describe('another organization is named for its first administrator only', () => {
      const LOCK = 'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired'
      const QUESTION = /^SELECT 1 FROM user_orgs uo .*'admin:all'/
      const UNKNOWN = 'people-nobody'
      const named = (attendanceOrgId: string, item: object = {}) => born('alone', { attendanceOrgId, ...item })
      const gives = (who: Person, roleId: string) => people.q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [who.id, roleId])
      async function administrator(orgs: readonly string[], extra: { pending?: boolean } = {}): Promise<Person> {
        const who = await person(orgs, extra)
        await gives(who, 'admin')
        return who
      }
      /** A role of the organization that gives this code. */
      async function roleWith(at: string, code: string): Promise<string> {
        const id = made()
        await people.q('INSERT INTO roles (id, name) VALUES ($1, $1)', [id])
        await people.q('INSERT INTO role_home_org (role_id, org_id) VALUES ($1, $2)', [id, at])
        await people.q('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT (code) DO NOTHING', [code])
        await people.q('INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, $2)', [id, code])
        return id
      }
      const holds = async (who: Person, code: string) => {
        await people.q('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT (code) DO NOTHING', [code])
        await people.q('INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2)', [who.id, code])
      }
      const rowSays = (who: Person, set: string) => people.q(`UPDATE users SET ${set} WHERE id = $1`, [who.id])
      const accountsOf = async (at: string): Promise<number> =>
        Number((await people.q('SELECT count(*)::int AS n FROM user_home_org WHERE org_id = $1', [at]))[0].n)
      const audits = async (): Promise<number> => Number((await people.q('SELECT count(*)::int AS n FROM audit_logs'))[0].n)

      /** Refused like an organization nobody has, whatever else is asked for, and without a trace. */
      async function refused(at: string, items: readonly object[] = [{}, { roleId: 'admin' }]): Promise<void> {
        const before = [await written(), await accountsOf(at), await audits()]
        for (const item of items) {
          const [there, nowhere] = [await named(at, item), await named(UNKNOWN, item)]
          expect(there, JSON.stringify(item)).toEqual(nowhere)
          expect([there.status, there.code, there.account]).toEqual([404, 'ATTENDANCE_ORG_NOT_FOUND', undefined])
        }
        expect([await written(), await accountsOf(at), await audits()]).toEqual(before)
      }

      it.each([
        ['the role of an administrator', { roleId: 'admin' }],
        ['being an administrator by the account row', { role: 'admin' }],
      ])('made once, with %s; from then on the organization makes its own accounts', async (_how, item) => {
        const fresh = await people.org()
        // Whoever is no administrator does not open or close it.
        expect((await named(fresh, { roleId: ROLE })).account).toMatchObject({ home: fresh, orgs: [fresh] })
        const first = await named(fresh, item)
        expect(first.account, first.text).toMatchObject({ home: fresh, orgs: [fresh] })
        const group = randomUUID()
        await people.q('INSERT INTO attendance_groups (id, org_id, name) VALUES ($1, $2, $3)', [group, fresh, `Group ${group}`])
        await refused(fresh, [{}, { roleId: ROLE }, item, { role: 'admin', isActive: false }, { attendanceGroupId: group }])
        const own = await born('alone', { roleId: 'admin' }, (test) => test.set('x-org', fresh))
        expect(own.account, own.text).toMatchObject({ home: fresh, orgs: [fresh], roles: ['admin'] })
        const ownNamed = await born('alone', { attendanceOrgId: fresh }, (test) => test.set('x-org', fresh))
        expect(ownNamed.account, ownNamed.text).toMatchObject({ home: fresh, orgs: [fresh] })
      })

      const IN_USE: Record<string, (at: string) => Promise<unknown>> = {
        'the role assigned': (at) => administrator([at]),
        'the account row': async (at) => rowSays(await person([at]), `role = 'admin'`),
        'the role assigned, over an account row that says disabled': async (at) => rowSays(await administrator([at]), `role = 'disabled'`),
        'every code, in the account row': async (at) => rowSays(await person([at]), `permissions = '["*:*"]'::jsonb`),
        'the code of an administrator': async (at) => holds(await person([at]), 'admin:all'),
        'every code, by a role': async (at) => gives(await person([at]), await roleWith(at, '*:*')),
        'the role assigned, at home elsewhere while one home is only watched': async (at) => administrator([await people.org(), at]),
      }
      it.each(Object.keys(IN_USE))('an administrator in use closes it: %s', async (how) => {
        const at = await people.org()
        await IN_USE[how](at)
        await refused(at)
      })

      const NOT_IN_USE: Record<string, (at: string) => Promise<unknown>> = {
        'nobody at all': async () => undefined,
        'people without the rights of an administrator': async (at) => {
          await gives(await person([at]), await roleWith(at, 'attendance:admin'))
          await rowSays(await person([at]), 'is_admin = true')
        },
        'an administrator who is switched off': async (at) => switchOff(await administrator([at])),
        'an administrator in the recycle bin': async (at) => bin(await administrator([at])),
        'an administrator who was deleted while in use': async (at) => rowSays(await administrator([at]), 'deleted_at = now()'),
        'an administrator who was purged': async (at) => purged(await administrator([at])),
        'an administrator who waits for activation': async (at) => rowSays(await administrator([at], { pending: true }), 'is_active = true'),
        'an administrator who left': async (at) => people.q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [(await administrator([at])).id]),
        'an administrator of another organization': async () => administrator([await people.org()]),
      }
      it.each(Object.keys(NOT_IN_USE))('without an administrator in use it is open: %s', async (how) => {
        const at = await people.org()
        await NOT_IN_USE[how](at)
        const first = await named(at, { roleId: 'admin' })
        expect(first.account, first.text).toMatchObject({ home: at, orgs: [at], roles: ['admin'] })
        await refused(at)
      })

      it('with one home for everybody in force the same, and a membership outside the home gives no administrator', async () => {
        const at = await people.org()
        await oneHome('enforcing')
        try {
          const stray = await administrator([await people.org()])
          await people.q(`BEGIN; SET LOCAL session_replication_role = replica;
            INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('${stray.id}', '${at}', true); COMMIT`)
          const first = await named(at, { roleId: 'admin' })
          expect(first.account, first.text).toMatchObject({ home: at, orgs: [at], roles: ['admin'] })
          await refused(at)
        } finally {
          await oneHome('shadow')
        }
      })

      it('moving the home of an administrator away does not open their organization while one home is only watched', async () => {
        const at = await people.org()
        const who = await administrator([at])
        expect(await setHomeOrg({ userId: who.id, orgId: org, actorId: DIRECTORY_ADMIN })).toMatchObject({ changed: true })
        await refused(at)
      })

      it('of two at once one is made; the other one is told to ask again, and is refused then', async () => {
        const [at, item] = [await people.org(), { roleId: 'admin' }]
        // Two administrators: the requests of one and the same wait for each other anyway.
        const colleague = await administrator([org])
        const { one, two, answered } = await people.whileHeld('nobody', async (holder) => {
          // The first one has asked its question and stops at the row of the organization, which its membership refers to.
          await holder.query('SELECT 1 FROM orgs WHERE org_id = $1 FOR UPDATE', [at])
          const first = named(at, item)
          expect(await untilWaiting(1, first)).toBe(true)
          const second = born('alone', { attendanceOrgId: at, ...item }, (test) => test.set('x-actor', colleague.id))
          const answered = !await untilWaiting(2, second)
          await holder.query('COMMIT')
          return { one: await first, two: await second, answered }
        })
        expect(one.account, one.text).toMatchObject({ home: at, orgs: [at], roles: ['admin'] })
        expect([two.status, two.code, two.account], two.text).toEqual([409, 'AUTHORIZATION_INPUT_BUSY', undefined])
        expect([answered, await accountsOf(at)]).toEqual([true, 1])
        await refused(at, [item])
      })

      it.each(['from elsewhere', 'by the organization itself'])('one that is made %s is not overtaken by the other kind, and what the organization makes itself goes on side by side', async (firstOne) => {
        const at = await people.org()
        const colleague = await administrator([org])
        const elsewhere = () => named(at, { roleId: 'admin' })
        const itself = (item: object = { roleId: 'admin' }, actor = colleague.id) => born('alone', item, (test) => test.set('x-org', at).set('x-actor', actor))
        const [ask, askBeside] = firstOne === 'from elsewhere' ? [elsewhere, itself] : [itself, elsewhere]
        const { one, two } = await people.whileHeld('nobody', async (holder) => {
          await holder.query('SELECT 1 FROM orgs WHERE org_id = $1 FOR UPDATE', [at])
          const first = ask()
          expect(await untilWaiting(1, first)).toBe(true)
          const second = await askBeside()
          await holder.query('COMMIT')
          return { one: await first, two: second }
        })
        expect(one.account, one.text).toMatchObject({ home: at, orgs: [at], roles: ['admin'] })
        expect([two.status, two.code, two.account], two.text).toEqual([409, 'AUTHORIZATION_INPUT_BUSY', undefined])
        await refused(at, [{ roleId: 'admin' }])
        expect(await accountsOf(at)).toBe(1)

        const another = await administrator([org])
        const both = await people.whileHeld('nobody', async (holder) => {
          await holder.query('SELECT 1 FROM orgs WHERE org_id = $1 FOR UPDATE', [at])
          const first = itself({})
          expect(await untilWaiting(1, first)).toBe(true)
          const second = itself({}, another.id)
          expect(await untilWaiting(2, second)).toBe(true)
          await holder.query('COMMIT')
          return [await first, await second]
        })
        expect(both.map(({ status }) => status)).toEqual([200, 200])
      })

      it('an administrator who comes while the request waits closes it', async () => {
        const [at, item] = [await people.org(), { roleId: 'admin' }]
        const asked = await people.whileHeld(DIRECTORY_ADMIN, async (holder) => {
          const one = named(at, item)
          expect(await untilWaiting(1, one)).toBe(true)
          await administrator([at])
          await holder.query('COMMIT')
          return one
        })
        expect(asked).toEqual(await named(UNKNOWN, item))
        expect(await accountsOf(at)).toBe(1)
      })

      it('the question is asked behind the lock, in the transaction that makes the account', async () => {
        const at = await people.org()
        const sent = await statementsOf(async () => { expect((await named(at)).account).toMatchObject({ home: at }) })
        const [begin, lock, insert] = [/^BEGIN/, LOCK, /^INSERT INTO users /].map((what) =>
          sent.findIndex((sql) => (typeof what === 'string' ? sql === what : what.test(sql))))
        const questions = sent.flatMap((sql, i) => (QUESTION.test(sql) ? [i] : []))
        expect([begin < lock, lock < questions[1], questions[1] < insert, questions.length], sent.join('\n')).toEqual([true, true, true, 2])
        expect(questions[0]).toBeLessThan(begin)
        // The organization that acts is asked nothing, and is not closed by its own administrator.
        await administrator([org])
        const own = await statementsOf(async () => { expect((await named(org)).account).toMatchObject({ home: org }) })
        expect(own.filter((sql) => sql === LOCK || QUESTION.test(sql))).toEqual([])
      })

      it('the command refuses by itself, whoever calls it', async () => {
        const { createAdminUserBirthCommand } = await import('../../src/admin/admin-user-birth-command')
        const at = await people.org()
        await administrator([at])
        const before = [await written(), await accountsOf(at)]
        const birth = (actingOrgId: string | null) => createAdminUserBirthCommand({
          actorId: DIRECTORY_ADMIN, userId: randomUUID(), email: `born-${uid()}@people.test`, username: null, name: 'Born', mobile: null,
          employeeNo: null, department: null, position: null, hireDate: null, passwordHash: 'x', mustChangePassword: true, role: 'user',
          directPermissions: [], isActive: true, roleId: '', admissionNamespaces: [], attendanceOrgId: at, actingOrgId, attendanceGroupId: null,
          attendanceGroupName: null, defaultShiftId: null, defaultShiftName: null, defaultShiftStartDate: null,
        })
        await expect(birth(org)).rejects.toMatchObject({ name: 'OrgAdministersItselfError' })
        for (const nowhere of [null, '']) await expect(birth(nowhere)).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID' })
        expect([await written(), await accountsOf(at)]).toEqual(before)
      })

      it('compatibility mode is as before: made there whoever administers it, without a question, and one line in the audit', async () => {
        const at = await people.org()
        await administrator([at])
        mode.strict = false
        try {
          for (const change of [(test: Test) => test, (test: Test) => test.unset('x-org')]) {
            const answers: Array<Awaited<ReturnType<typeof born>>> = []
            const sent = await statementsOf(async () => { answers.push(await born('alone', { attendanceOrgId: at, roleId: role.theirs }, change)) })
            const [{ text, account }] = answers
            expect(account, text).toMatchObject({ home: at, orgs: [at], roles: [role.theirs] })
            expect(sent.filter((sql) => sql === LOCK || QUESTION.test(sql))).toEqual([])
            const audited = await auditOf(account!.id)
            expect(audited).toHaveLength(1)
            expect(audited[0].action_details).not.toHaveProperty('actingOrgId')
          }
        } finally {
          mode.strict = true
        }
      })
    })

    it('with one home for everybody in force the same', async () => {
      await oneHome('enforcing')
      try {
        for (const way of WAYS) {
          const { text, account } = await born(way, { roleId: role.ours })
          expect(account, text).toMatchObject({ home: org, orgs: [org], roles: [role.ours] })
        }
        const { at, its } = await unadministered()
        expect((await born('alone', { attendanceOrgId: at, roleId: its })).account).toMatchObject({ home: at, orgs: [at], roles: [its] })
      } finally {
        await oneHome('shadow')
      }
    })

    it('is made by neither command without an organization, whoever calls it', async () => {
      const { createAdminBatchUserCommand } = await import('../../src/admin/admin-user-batch-birth-command')
      const { createAdminUserBirthCommand } = await import('../../src/admin/admin-user-birth-command')
      const before = await written()
      const input = () => ({ actorId: DIRECTORY_ADMIN, userId: randomUUID(), email: `born-${uid()}@people.test`, name: 'Born', department: null, passwordHash: 'x', roleId: ROLE })
      const alone = (attendanceOrgId: string | null) => createAdminUserBirthCommand({
        ...input(), username: null, mobile: null, employeeNo: null, position: null, hireDate: null, mustChangePassword: true, role: 'user',
        directPermissions: [], isActive: true, admissionNamespaces: [], attendanceOrgId, actingOrgId: org, attendanceGroupId: null, attendanceGroupName: null,
        defaultShiftId: null, defaultShiftName: null, defaultShiftStartDate: null,
      })
      for (const refused of [alone(null), alone(''), createAdminBatchUserCommand(input()), createAdminBatchUserCommand({ ...input(), orgId: '' })]) {
        await expect(refused).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID' })
      }
      expect(await written()).toBe(before)
    })

    it.each(WAYS)('compatibility mode is as before: made without an organization, and with any role (%s)', async (way) => {
      mode.strict = false
      try {
        for (const roleId of [ROLE, role.theirs]) {
          const answers: Array<Awaited<ReturnType<typeof born>>> = []
          const statements = await statementsOf(async () => { answers.push(await born(way, { roleId }, (test) => test.unset('x-org'))) })
          const [{ status, text, account }] = answers
          expect({ status, home: account?.home, orgs: account?.orgs, roles: account?.roles }, text).toEqual({ status: 200, home: null, orgs: null, roles: [roleId] })
          // The one statement about a home is the one of this test.
          expect(statements.filter((sql) => /user_home_org|INSERT INTO user_orgs|role_home_org/.test(sql))).toHaveLength(1)
          const [audited] = await people.q(`SELECT org_attribution, action_details FROM audit_logs WHERE resource_id = $1 AND action = 'create'`, [account!.id])
          expect(audited.org_attribution).toBe('legacy')
          expect(audited.action_details).not.toHaveProperty('actingOrgId')
          await people.q('DELETE FROM user_roles WHERE user_id = $1', [account!.id])
        }
        if (way === 'in a batch') return
        // The group of attendance still is looked for where the request says.
        const group = randomUUID()
        await people.q('INSERT INTO attendance_groups (id, org_id, name) VALUES ($1, $2, $3)', [group, other, `Group ${group}`])
        const grouped = await born(way, { attendanceGroupId: group }, (test) => test.set('x-org-id', other))
        expect(grouped.account, grouped.text).toMatchObject({ home: other, orgs: [other] })
      } finally {
        mode.strict = true
      }
    })
  })

  describe('the readiness report counts who holds a right and is at home nowhere', () => {
    let readHomeOrganizationReadiness: typeof import('../../src/org/readiness').readHomeOrganizationReadiness
    let department: string
    let group: string
    type Run = (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>
    const count = async (run: Run = people.q): Promise<number> =>
      (await readHomeOrganizationReadiness(async (sql, params) => ({ rows: await run(sql, params) })))!.usersWithRightsWithoutHome
    const give = (sql: string, ...more: unknown[]) => (who: Person) => people.q(sql, [who.id, ...more])

    beforeAll(async () => {
      ({ readHomeOrganizationReadiness } = await import('../../src/org/readiness'))
      ;[department, group] = [randomUUID(), randomUUID()]
      await people.q(`INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name) VALUES ($1, $2, 'dingtalk', $3, 'Delegated')`,
        [department, source.integrationId, `dept-${uid()}`])
      await people.q('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [group, `group-${uid()}`, org])
    })

    const RIGHTS: Record<string, (who: Person) => Promise<unknown>> = {
      'a role': (who) => holdsRole(who),
      'the role of an administrator': give(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`),
      'the role of a first sign-in': give(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'attendance_employee')`),
      'being an administrator by the account row': give(`UPDATE users SET role = 'admin' WHERE id = $1`),
      'a code': (who) => holdsCode(who),
      'an old code': (who) => holdsOldCode(who),
      'an open namespace': give(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled) VALUES ($1, 'stock-prep', true)`),
      'a delegated department': (who) => people.q(
        `INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id) VALUES ($1, 'stock-prep', $2)`, [who.id, department]),
      'a delegated member group': (who) => people.q(
        `INSERT INTO delegated_role_admin_member_groups (admin_user_id, namespace, group_id) VALUES ($1, 'stock-prep', $2)`, [who.id, group]),
    }

    it.each(Object.keys(RIGHTS))('%s: counted until they have a home', async (kind) => {
      const [before, who] = [await count(), await person([])]
      expect(await count(), 'nothing held yet').toBe(before)
      await RIGHTS[kind](who)
      expect(await count()).toBe(before + 1)
      await switchOff(who)
      expect(await count(), 'switched off').toBe(before + 1)
      await bin(who)
      expect(await count(), 'in the recycle bin').toBe(before + 1)
      const moved = await send('post', `/${who.id}/home-org`, { orgId: org })
      expect(moved.status, moved.text).toBe(200)
      expect(await count()).toBe(before)
    })

    it('not somebody who has a home, holds nothing that counts, or was purged', async () => {
      const before = await count()
      const [member, leaver, closed, gone] = [await person([org]), await left(org), await person([]), await person([])]
      for (const who of [member, leaver]) await holdsRole(who)
      await people.q(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled) VALUES ($1, 'stock-prep', false)`, [closed.id])
      await purged(gone)
      await holdsRole(gone)
      expect(await count()).toBe(before)
    })

    it('comes from one to zero, and a new account leaves it there', async () => {
      await people.whileHeld('nobody', async (holder) => {
        const run: Run = async (sql, params) => (await holder.query(sql, params)).rows
        const homeForAll = () => run(`INSERT INTO user_home_org (user_id, org_id, set_by) SELECT u.id, $1, 'test' FROM users u
          WHERE NOT EXISTS (SELECT 1 FROM user_home_org h WHERE h.user_id = u.id)`, [org])
        await homeForAll()
        expect(await count(run)).toBe(0)
        const id = `user-${uid()}`
        await run(`INSERT INTO users (id, email, name, password_hash, is_active, activation_status) VALUES ($1, $2, $1, 'x', true, 'activated')`, [id, `${id}@people.test`])
        await run('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [id, ROLE])
        expect(await count(run)).toBe(1)
        await homeForAll()
        expect(await count(run)).toBe(0)
      })
      const before = await count()
      for (const path of ['', '/batch/create']) {
        const item = { name: 'Born', email: `born-${uid()}@people.test`, roleId: ROLE }
        const answer = await send('post', path, path ? { items: [item] } : { ...item, password: PASSWORD })
        expect(answer.status, answer.text).toBe(200)
      }
      expect(await count()).toBe(before)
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
