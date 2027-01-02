/**
 * What a platform administrator does to the account of a named person, on real tables and in strict mode: switching it off
 * and on, a new password, reading and ending its sessions, one by one and in a batch, and the recycle bin, which switches
 * off and on as well. It is done for the people the acting organization looks after only. Somebody of another organization
 * is answered like somebody who does not exist, word for word, and leaves the same trace: no row of theirs changes, and the
 * audit says what it says about an id nobody has.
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
  authenticate: (_req: unknown, _res: unknown, next: () => void) => next(),
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('admin-account-own-org.db.test.ts requires DATABASE_URL')
const suite = baseUrl ? describe : describe.skip

const PASSWORD = 'Chosen-by-the-test-1'

suite('the account of a person is administered from their own organization (real tables, strict mode)', () => {
  const server = usePinnedServer()
  let people: DirectoryPeople
  let org: string
  let other: string
  let source: SeededDirectorySource
  let setHomeOrg: typeof import('../../src/org/home-org').setHomeOrg

  const send = (method: 'get' | 'post' | 'patch', path: string, body?: object): Test =>
    request(server.url())[method](`/api/admin/users${path}`).set('x-org', org).send(body)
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
  }
  const ONE_BY_ONE = Object.keys(ASKS).filter((how) => !/batch|update|deleted|bin/.test(how))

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

  /** All that these requests may write about anybody, the order of authorization changes included. */
  async function written(): Promise<string> {
    const parts: unknown[] = []
    for (const sql of [
      `SELECT id, name, is_active, activation_status, password_hash, must_change_password, local_password_set, access_generation,
              deleted_at, deleted_by, purge_after, active_before_delete, updated_at FROM users ORDER BY id`,
      'SELECT * FROM user_sessions ORDER BY id',
      'SELECT * FROM user_session_revocations ORDER BY user_id',
      'SELECT subject_id, version FROM subject_authorization_versions ORDER BY subject_id',
    ]) parts.push(await people.q(sql))
    return JSON.stringify(parts)
  }
  /** What became of one person, without the count of authorization changes: moving their home organization raises that too. */
  const fateOf = async (id: string) => (await people.q(
    `SELECT u.name, u.is_active, u.password_hash, u.deleted_at IS NOT NULL AS binned,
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
    server.setApp(people.app((use) => use('/', adminUsersRouter())))
  }, 300_000)

  afterAll(async () => {
    await (await import('../../src/integration/db/connection-pool')).poolManager.close()
    await people?.close()
  }, 60_000)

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
    }

    it.each(Object.keys(OTHERS))('%s', async (kind) => {
      const [who, nobody] = [await OTHERS[kind](), `nobody-${uid()}`]
      // Every way is asked before anything is said, so that a red run names all that tell the two apart.
      const told: Record<string, unknown> = {}
      const wrote: string[] = []
      for (const [how, ask] of Object.entries(ASKS)) {
        const before = await written()
        const theirs = await traced(ask, who.id)
        if (await written() !== before) wrote.push(how)
        const unknown = await traced(ask, nobody)
        if (!isDeepStrictEqual(theirs, unknown)) told[how] = theirs
        const [status, code] = ONE_BY_ONE.includes(how) ? [404, '"code":"NOT_FOUND"'] : [200, '"code":"USER_NOT_FOUND"']
        expect([unknown.answer.status, unknown.answer.text.includes(code)], `${how}: ${unknown.answer.text}`).toEqual([status, true])
      }
      expect({ wrote, told }).toEqual({ wrote: [], told: {} })
    })

    it('an update finds nobody by their address either, alone or together with an id', async () => {
      const [who, own, unknown] = [await person([other]), await person([org]), `mail-${uid()}@people.test`]
      const before = await written()
      const items: Record<string, (email: string) => object> = {
        'the address alone': (email) => ({ email, isActive: false }),
        'the address and the id of one of ours': (email) => ({ email, userId: own.id, isActive: false }),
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
      const BATCHES: Record<string, (ids: string[]) => Test> = {
        disable: (userIds) => send('post', '/batch/disable', { userIds, isActive: false }),
        update: (ids) => send('post', '/batch/update', { items: ids.map((userId) => ({ userId, isActive: false })) }),
        'delete, which switches off': (userIds) => send('post', '/batch/delete', { userIds, mode: 'disable', confirmText: '停用' }),
        'move to the recycle bin': (userIds) => send('post', '/batch/delete', { userIds, mode: 'hard', confirmText: '移入回收站' }),
      }
      for (const [how, ask] of Object.entries(BATCHES)) {
        const [own, foreign, nobody] = [await person([org]), await person([other]), `nobody-${uid()}`]
        const fate = await fateOf(foreign.id)
        const answer = await ask([foreign.id, own.id, nobody])
        expect([answer.status, answer.body.data?.successCount, answer.body.data?.failureCount], `${how}: ${answer.text}`).toEqual([200, 1, 2])
        const [theirs, ours, unknown] = answer.body.data.results as Array<Record<string, unknown>>
        expect(ours, how).toMatchObject({ index: 1, ok: true, userId: own.id })
        expect({ ...theirs, index: 0, userId: '' }, how).toEqual({ ...unknown, index: 0, userId: '' })
        expect(theirs, how).toMatchObject({ index: 0, ok: false, userId: foreign.id, email: null, code: 'USER_NOT_FOUND' })
        expect(await fateOf(own.id), how).toMatchObject({ is_active: false, sessions_ended: true })
        expect(await fateOf(foreign.id), how).toEqual(fate)
      }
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
    })
  })

  /** The ways that write, and the state of the person they start from. */
  const WRITES: Record<string, { ask: (id: string) => Test; from?: (who: Person) => Promise<unknown> }> = {
    ...Object.fromEntries([
      'switched off', 'given a password', 'sessions ended', 'one session ended', 'switched off in a batch',
      'switched off by an update', 'deleted, which switches off', 'moved to the recycle bin',
    ].map((how) => [how, { ask: ASKS[how] }])),
    'switched on': { ask: ASKS['switched on'], from: switchOff },
    'sessions ended by an update of an account that is off': { ask: (id) => update({ userId: id, isActive: false }), from: switchOff },
    'restored from the recycle bin': { ask: ASKS['restored from the recycle bin'], from: bin },
  }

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

    it.each(Object.keys(WRITES))('a home organization that moves while the request waits for the account refuses it (%s)', async (how) => {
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

    it.each(Object.keys(WRITES))('an account of another organization that is in use there is not waited for (%s)', async (how) => {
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

    it.each(Object.keys(WRITES))('an administrator reaches anybody, and nobody is asked where they belong (%s)', async (how) => {
      const { ask, from } = WRITES[how]
      const who = await person([other])
      await from?.(who)
      const fate = await fateOf(who.id)
      const statements = await statementsOf(async () => {
        const answer = await ask(who.id).unset('x-org')
        expect(answer.status, answer.text).toBe(200)
        if (answer.body.data.results) expect(answer.body.data.failureCount, answer.text).toBe(0)
      })
      expect(await fateOf(who.id)).not.toEqual(fate)
      expect(statements.filter((sql) => sql.includes('user_home_org'))).toEqual([])
      // One session is ended by one statement, without the account being held.
      if (how === 'one session ended') expect(statements.filter((sql) => /^BEGIN|pg_advisory_xact_lock/.test(sql))).toEqual([])
    })

    it('sessions are read of anybody', async () => {
      const who = await person([other])
      const answer = await ASKS['sessions read'](who.id).unset('x-org')
      expect([answer.status, answer.body.data?.items?.[0]?.id]).toEqual([200, sessionOf(who.id)])
    })
  })
})
