/**
 * Linking a directory account to a local account that exists, on real tables and in strict mode: the target is at home in
 * the connection's organization, the link gives them no new way to sign in, and nobody with administrative rights is
 * linked. Somebody of another organization is answered like somebody who does not exist, and a refusal writes nothing.
 *
 * Every case goes through the administration routes, as a platform administrator, one account at a time and in a batch.
 * DingTalk's client is replaced, so no request leaves the machine. The last block asks in compatibility mode.
 */
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { HighPrivilegeReason } from '../../src/auth/security-action-privilege'
import {
  CONNECTION_ORG_READ, createDirectoryPeople, member, statementsOf, uid, type DirectoryAccount, type DirectoryMember, type DirectoryPeople, type Person,
} from '../helpers/directory-people-fixture'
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
const directory = vi.hoisted(() => ({ people: [] as DirectoryMember[] }))
vi.mock('../../src/integrations/dingtalk/client', async (original) => ({
  ...(await original<typeof import('../../src/integrations/dingtalk/client')>()),
  fetchDingTalkAppAccessToken: async () => 'token',
  listDingTalkDepartments: async (_token: string, parent: string) =>
    parent === '1' ? [{ id: 'dept', parentId: '1', name: 'Department', order: 0, source: {} }] : [],
  getDingTalkDepartmentDetail: async () => ({ deptManagerUserIdList: [] }),
  listDingTalkDepartmentUsers: async (_token: string, id: string) => ({
    users: id === 'dept' ? directory.people.map((who) => ({ userId: who.ext, name: who.name, unionId: who.unionId, departmentIds: [id], source: {} })) : [],
    nextCursor: null, hasMore: false,
  }),
  getDingTalkUserDetail: async (_token: string, userId: string) => {
    const who = directory.people.find((candidate) => candidate.ext === userId)
    return { userId, name: who?.name ?? userId, unionId: who?.unionId, openId: who?.openId, email: who?.email, departmentIds: ['dept'], source: {} }
  },
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('identity-link-existing-org.db.test.ts requires DATABASE_URL')
const suite = baseUrl ? describe : describe.skip

const WAYS = ['single', 'batch'] as const
type Way = (typeof WAYS)[number]
const NO_GRANT = { enableDingTalkGrant: false }

suite('linking a directory account to an account that exists (real tables, strict mode)', () => {
  const server = usePinnedServer()
  let people: DirectoryPeople
  let org: string
  let other: string
  let source: SeededDirectorySource

  const send = (method: 'get' | 'post' | 'patch', path: string, body?: object) =>
    request(server.url())[method](`/api/admin${path}`).set('x-org', org).send(body)
  const bind = (way: Way, account: DirectoryAccount, localUserRef: string, extra: object = {}) => way === 'single'
    ? send('post', `/directory/accounts/${account.id}/bind`, { localUserRef, ...extra })
    : send('post', '/directory/accounts/batch-bind', { bindings: [{ accountId: account.id, localUserRef, ...extra }] })
  const setGrant = (userId: string, enabled: boolean) => send('patch', `/users/${userId}/dingtalk-grant`, { enabled })
  const setGrants = (userIds: string[], enabled: boolean) => send('post', '/users/dingtalk-grants/bulk', { userIds, enabled })
  const grantOf = async (userId: string): Promise<unknown> =>
    (await people.q(`SELECT enabled FROM user_external_auth_grants WHERE provider = 'dingtalk' AND local_user_id = $1`, [userId]))[0]?.enabled
  const identityOf = async (userId: string) =>
    (await people.q(`SELECT * FROM user_external_identities WHERE provider = 'dingtalk' AND local_user_id = $1`, [userId]))[0]

  /** A member of the organization who signs in with the DingTalk identity of `account`. */
  async function signsInAs(account: DirectoryAccount, granted: boolean | null = true): Promise<Person> {
    const who = await people.person([org])
    await people.identity(who.id, account)
    if (granted !== null) await people.grant(who.id, granted)
    return who
  }
  /** Somebody who waits for activation, with the identity of the account they are linked to. */
  async function waitsIn(at: SeededDirectorySource): Promise<Person> {
    const [who, account] = [await people.person([], { pending: true }), await people.account(at)]
    await people.identity(who.id, account)
    await people.link(account.id, who.id)
    return who
  }
  type Answer = { status: number; body: { error?: { code: string; message: string } } }
  /** The request is refused with this status and code, and nothing is written; the whole answer. */
  async function refused(run: () => PromiseLike<Answer>, status: number, code: string): Promise<Answer> {
    const before = await people.written()
    const answer = await run()
    expect([answer.status, answer.body.error?.code]).toEqual([status, code])
    expect(await people.written()).toBe(before)
    return { status: answer.status, body: answer.body }
  }
  async function linked(run: PromiseLike<{ status: number; body: unknown }>, account: DirectoryAccount, who: Person): Promise<void> {
    const answer = await run
    expect(answer.status, JSON.stringify(answer.body)).toBe(200)
    expect(await people.linkOf(account.id)).toMatchObject({ local_user_id: who.id, link_status: 'linked' })
  }

  beforeAll(async () => {
    people = await createDirectoryPeople(baseUrl!, 'linkexisting')
    ;[org, other] = [await people.org(), await people.org()]
    source = await people.connection(org)
    const [{ adminDirectoryRouter }, { adminUsersRouter }] = [await import('../../src/routes/admin-directory'), await import('../../src/routes/admin-users')]
    server.setApp(people.app((use) => {
      use('/api/admin/directory', adminDirectoryRouter())
      use('/', adminUsersRouter())
    }))
  }, 300_000)

  afterAll(async () => {
    await (await import('../../src/integration/db/connection-pool')).poolManager.close()
    await people?.close()
  }, 60_000)

  describe.each(WAYS)('the target, by %s', (way) => {
    it('a member who signs in with the same identity already is linked, and the identity stays as it is', async () => {
      const [account, silent] = [await people.account(source), await people.account(source)]
      const [who, off] = [await signsInAs(account), await signsInAs(silent, false)]
      const stored = [await identityOf(who.id), await identityOf(off.id)]
      await linked(bind(way, account, who.id), account, who)
      // The permission to sign in is off and nobody asks for it: that is not a reason to refuse the link.
      await linked(bind(way, silent, off.id, NO_GRANT), silent, off)
      expect([await identityOf(who.id), await identityOf(off.id)]).toEqual(stored)
      expect([await grantOf(who.id), await grantOf(off.id)]).toEqual([true, false])
      expect(await people.orgsOf(who.id)).toEqual([org])
    })

    const ELSEWHERE: Record<string, () => Promise<Person>> = {
      'a member of another organization': () => people.person([other]),
      'a member here who is at home elsewhere': () => people.person([other, org]),
      'a former member': async () => {
        const who = await people.person([org])
        await people.q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [who.id])
        return who
      },
      'an account without an organization': () => people.person([]),
      'an account that waits for activation': () => people.person([], { pending: true }),
    }
    it.each(Object.keys(ELSEWHERE))('%s is answered like somebody who does not exist', async (kind) => {
      const account = await people.account(source)
      const who = await ELSEWHERE[kind]()
      await people.identity(who.id, account)
      await people.grant(who.id, true)
      const ask = (ref: string) => refused(() => bind(way, account, ref), 422, 'PRINCIPAL_NOT_IN_ORG')
      const unknown = await ask(`nobody-${uid()}`)
      for (const ref of [who.id, who.email, who.username, who.mobile]) expect(await ask(ref)).toEqual(unknown)
    })

    it('somebody of another organization does not make a reference ambiguous', async () => {
      const account = await people.account(source)
      const who = await signsInAs(account)
      await people.person([other], { username: who.mobile })
      await linked(bind(way, account, who.mobile), account, who)
    })

    it('a first identity is not stored for an account that exists', async () => {
      const account = await people.account(source)
      const who = await people.person([org])
      for (const extra of [{}, NO_GRANT]) {
        const said = await refused(() => bind(way, account, who.id, extra), 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
        expect(JSON.stringify(said)).not.toContain(who.id)
      }
    })

    it.each([
      ['another enterprise', async () => people.account(await people.connection(await people.org()))],
      ['somebody else in the same enterprise', async () => ({ ...member('else'), corpId: source.tenantKey })],
    ])('a stored identity of %s is not replaced', async (_whose, theirs) => {
      const account = await people.account(source)
      const who = await people.person([org])
      await people.identity(who.id, await theirs())
      await people.grant(who.id, true)
      await refused(() => bind(way, account, who.id, NO_GRANT), 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
    })

    it.each([['switched off', false], ['never given', null]] as const)('a permission to sign in that was %s is not switched on', async (_was, granted) => {
      const account = await people.account(source)
      const who = await signsInAs(account, granted)
      await refused(() => bind(way, account, who.id), 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
      expect(await grantOf(who.id)).toBe(granted ?? undefined)
    })

    /** For each class of the classifier, what makes a person belong to it and to no other. */
    const PRIVILEGED: Record<HighPrivilegeReason, (id: string) => Promise<unknown>> = {
      platform_admin_flag: (id) => people.q('UPDATE users SET is_admin = true WHERE id = $1', [id]),
      platform_admin_role_column: (id) => people.q(`UPDATE users SET role = 'admin' WHERE id = $1`, [id]),
      // The role by its name alone: the seeded one brings permissions that are classes of their own.
      platform_admin_role: (id) => role(id, 'ADMIN'),
      delegated_admin_role: (id) => role(id, 'crm_admin'),
      delegated_admin_scope: async (id) => {
        const [department] = await people.q(
          `INSERT INTO directory_departments (integration_id, provider, external_department_id, name) VALUES ($1, 'dingtalk', $2, 'D') RETURNING id`,
          [source.integrationId, `dept-${uid()}`],
        )
        await people.q(`INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id) VALUES ($1, 'crm', $2)`, [id, department.id])
      },
      admin_level_code: (id) => permission(id, 'crm:*'),
      sensitive_authority_code: (id) => permission(id, 'users:write'),
    }
    async function role(id: string, roleId: string): Promise<void> {
      await people.q('INSERT INTO roles (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [roleId])
      await people.q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [id, roleId])
    }
    async function permission(id: string, code: string): Promise<void> {
      await people.q('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT (code) DO NOTHING', [code])
      await people.q('INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2)', [id, code])
    }
    it.each(Object.keys(PRIVILEGED) as HighPrivilegeReason[])('an administrator is not linked (%s)', async (reason) => {
      const { transaction } = await import('../../src/db/pg')
      const { assessSecurityActionPrivilege, HIGH_PRIVILEGE_REASONS } = await import('../../src/auth/security-action-privilege')
      expect(Object.keys(PRIVILEGED)).toEqual([...HIGH_PRIVILEGE_REASONS])
      const account = await people.account(source)
      const who = await signsInAs(account)
      await PRIVILEGED[reason](who.id)
      expect((await transaction((client) => assessSecurityActionPrivilege(client, who.id))).reasons).toEqual([reason])
      const said = await refused(() => bind(way, account, who.id), 409, 'LINK_TARGET_PRIVILEGED')
      expect(said).not.toContain(reason)
    })
  })

  it.each(WAYS)('nobody is linked while another organization holds the enterprise (%s)', async (way) => {
    const enterprise = `corp-${uid()}`
    await people.connection(other, {}, enterprise)
    const account = await people.account(await people.connection(org, {}, enterprise))
    const who = await signsInAs(account)
    await refused(() => bind(way, account, who.id), 409, way === 'single' ? 'DIRECTORY_BIND_FAILED' : 'DIRECTORY_BATCH_BIND_FAILED')
  })

  it('a batch links those it may and names the reason for each of the others', async () => {
    const accounts = [await people.account(source), await people.account(source), await people.account(source)]
    const [fine, first, foreigner] = [await signsInAs(accounts[0]), await people.person([org]), await people.person([other])]
    const answer = await send('post', '/directory/accounts/batch-bind', {
      bindings: [fine, first, foreigner].map((who, i) => ({ accountId: accounts[i].id, localUserRef: who.id })),
    })
    expect([answer.status, answer.body.data.updatedCount, answer.body.data.failedCount]).toEqual([200, 1, 2])
    expect(answer.body.data.failed).toEqual([
      { accountId: accounts[1].id, code: 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED', error: expect.any(String) },
      { accountId: accounts[2].id, code: 'PRINCIPAL_NOT_IN_ORG', error: expect.any(String) },
    ])
    expect(JSON.stringify(answer.body)).not.toContain(foreigner.id)
    expect(await people.linkOf(accounts[0].id)).toMatchObject({ local_user_id: fine.id, link_status: 'linked' })
  })

  it('a batch looks its people up once for the connection, whatever its size', async () => {
    const lookups = async (count: number) => {
      const accounts = await Promise.all(Array.from({ length: count }, () => people.account(source)))
      const who = await Promise.all(accounts.map((account) => signsInAs(account)))
      // One name of each kind, and one that nobody has: each finds its own person.
      const names = who.map((person, i) => [person.email.toUpperCase(), person.username, person.mobile, person.id][i % 4])
      const nobody = await people.account(source)
      const bindings = [...accounts.map((account, i) => ({ accountId: account.id, localUserRef: names[i] })), { accountId: nobody.id, localUserRef: `nobody-${uid()}` }]
      const statements = await statementsOf(async () => {
        const answer = await send('post', '/directory/accounts/batch-bind', { bindings })
        expect([answer.status, answer.body.data?.updatedCount, answer.body.data?.failed]).toEqual([
          200, count, [{ accountId: nobody.id, code: 'PRINCIPAL_NOT_IN_ORG', error: expect.any(String) }],
        ])
      })
      expect(await Promise.all(accounts.map(async (account) => (await people.linkOf(account.id))?.local_user_id))).toEqual(who.map(({ id }) => id))
      return [statements.filter((sql) => /FROM users .*regexp_replace\(mobile/.test(sql)).length, statements.filter((sql) => sql === CONNECTION_ORG_READ).length]
    }
    // Besides the look-up, every link reads the organization in its own transaction.
    expect([await lookups(1), await lookups(4)]).toEqual([[1, 2], [1, 5]])
  })

  it('an account made for the member is given its first identity, waits for activation, and has no permission to sign in until then', async () => {
    const account = await people.account(source)
    const answer = await send('post', `/directory/accounts/${account.id}/admit-user`, { name: account.name, email: account.email })
    expect(answer.status, JSON.stringify(answer.body)).toBe(200)
    expect(answer.body.data).toMatchObject({ activationStatus: 'pending_activation', enableDingTalkGrantApplied: false, onboarding: null })
    const userId = String((await people.linkOf(account.id))?.local_user_id)
    expect(await identityOf(userId)).toMatchObject({ corp_id: account.corpId, provider_open_id: account.openId, provider_union_id: account.unionId })
    expect(await grantOf(userId)).toBeUndefined()
    // From now on it is an account that exists: the switch of an administrator writes no permission for it.
    await refused(() => setGrant(userId, true), 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
  })

  describe('the permission to sign in with DingTalk, by itself', () => {
    it.each([['switched off', false], ['never given', null]] as const)('is not switched on for an account in use (%s)', async (_was, granted) => {
      const [who, on] = [await signsInAs(await people.account(source), granted), await signsInAs(await people.account(source))]
      await refused(() => setGrant(who.id, true), 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
      await refused(() => setGrants([on.id, who.id], true), 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
    })

    it('is not switched on for the members a comparison selects either', async () => {
      const account = await people.account(source)
      const who = await signsInAs(account, false)
      await people.link(account.id, who.id)
      directory.people = [account]
      // The comparison works on a connection whose enterprise somebody has confirmed.
      const names = { corpName: 'Enterprise', appName: 'Application' }
      await people.q('UPDATE directory_integrations SET config = config || $2::jsonb WHERE id = $1', [source.integrationId, JSON.stringify({
        ...names, rootDepartmentId: '1',
        identityVerification: {
          ...names, source: 'admin_console', corpId: source.tenantKey, appKey: `key-${source.tenantKey}`,
          appCorpId: source.tenantKey, appCorpName: 'Enterprise', checkedBy: 'test', checkedAt: new Date().toISOString(),
        },
      })])
      const compared = await send('get', `/directory/integrations/${source.integrationId}/member-comparison`)
      expect(compared.status, JSON.stringify(compared.body)).toBe(200)
      const row = (compared.body.data.members as Array<Record<string, unknown>>).find((entry) => entry.externalUserId === account.ext)
      expect(row).toMatchObject({ action: 'grant', selectionKey: expect.any(String) })
      const before = await people.written()
      const answer = await send('post', `/directory/integrations/${source.integrationId}/member-batch`, {
        action: 'grant', members: [{ externalUserId: account.ext, selectionKey: row!.selectionKey }],
      })
      expect(answer.body.data.items).toEqual([{ externalUserId: account.ext, status: 'skipped', message: expect.stringContaining('本人确认') }])
      expect(await people.written()).toBe(before)
    })

    it('stays on and can be switched off, and is not switched on for an account that waits for activation', async () => {
      const who = await signsInAs(await people.account(source))
      const waiting = await waitsIn(source)
      expect((await setGrant(who.id, true)).status).toBe(200)
      await refused(() => setGrant(waiting.id, true), 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
      await refused(() => setGrants([who.id, waiting.id], true), 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
      expect([await grantOf(who.id), await grantOf(waiting.id)]).toEqual([true, undefined])
      expect((await setGrant(who.id, false)).status).toBe(200)
      expect((await setGrants([who.id, waiting.id], false)).status).toBe(200)
      expect([await grantOf(who.id), await grantOf(waiting.id)]).toEqual([false, false])
    })
  })

  describe('the permission to sign in is read and switched for the people of the organization only', () => {
    const read = (userId: string) => send('get', `/users/${userId}/dingtalk-access`)
    const ASKS: Record<string, (userId: string) => ReturnType<typeof send>> = {
      'switched off': (id) => setGrant(id, false),
      'switched on': (id) => setGrant(id, true),
      'switched off in a batch': (id) => setGrants([id], false),
      'switched on in a batch': (id) => setGrants([id], true),
      read,
    }
    /** An answer without the id that the request named. */
    const said = (answer: { status: number; text: string }, id: string) => ({ status: answer.status, text: answer.text.split(id).join('<id>') })
    /** The permission of `who` is on, and their identity is that of an enterprise of another organization. */
    async function permitted(who: Person): Promise<Person> {
      await people.identity(who.id, { ...member('theirs'), corpId: `corp-${uid()}` })
      await people.grant(who.id, true)
      return who
    }

    const OTHERS: Record<string, () => Promise<Person>> = {
      'a member of another organization': async () => permitted(await people.person([other])),
      'a member here who is at home elsewhere': async () => permitted(await people.person([other, org])),
      'an account in use without an organization, linked here': async () => {
        const who = await permitted(await people.person([]))
        await people.link((await people.account(source)).id, who.id)
        return who
      },
      'somebody who waits in another organization': async () => {
        const who = await waitsIn(await people.connection(await people.org()))
        await people.grant(who.id, true)
        return who
      },
    }
    it.each(Object.keys(OTHERS))('%s is answered like somebody who does not exist', async (kind) => {
      const [who, unknown] = [await OTHERS[kind](), `nobody-${uid()}`]
      const before = [await people.written(), await people.versionOf(who.id)]
      for (const [how, ask] of Object.entries(ASKS)) {
        const answer = await ask(who.id)
        expect(answer.status, `${how}: ${answer.text}`).toBe(404)
        expect(said(answer, who.id), how).toEqual(said(await ask(unknown), unknown))
      }
      expect([await people.written(), await people.versionOf(who.id)]).toEqual(before)
    })

    it('a batch that names one of another organization is refused like one that names nobody, and changes no one', async () => {
      const [own, foreign, unknown] = [await signsInAs(await people.account(source)), await permitted(await people.person([other])), `nobody-${uid()}`]
      for (const enabled of [false, true]) {
        const ask = (id: string) => setGrants([own.id, id], enabled)
        const answer = await refused(() => ask(foreign.id), 404, 'USERS_NOT_FOUND')
        expect(answer.body.error).toMatchObject({ details: { missingUserIds: [foreign.id] } })
        expect(said(await ask(foreign.id), foreign.id)).toEqual(said(await ask(unknown), unknown))
      }
      expect((await setGrants([own.id], false)).status).toBe(200)
      expect([await grantOf(own.id), await grantOf(foreign.id)]).toEqual([false, true])
    })

    it('somebody of the organization is read and switched off: who works here, who waits here, and who left and has no other', async () => {
      const account = await people.account(source)
      const left = await signsInAs(await people.account(source))
      await people.q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [left.id])
      const waiting = await waitsIn(source)
      await people.grant(waiting.id, true)
      const works = await signsInAs(account)
      for (const who of [works, waiting, left]) {
        const before = await read(who.id)
        expect([before.status, before.body.data?.grant.enabled], before.text).toEqual([200, true])
        expect((await setGrant(who.id, true)).status).toBe(200)
        const off = await setGrant(who.id, false)
        expect([off.status, off.body.data?.grant.enabled, await grantOf(who.id)], off.text).toEqual([200, false, false])
      }
      expect((await read(works.id)).body.data.identity).toMatchObject({ corpId: account.corpId, unionId: account.unionId, openId: account.openId })
      // Off: only the person themselves opens it again.
      await refused(() => setGrant(works.id, true), 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
    })

    const ONE_AND_MANY = { one: ASKS['switched off'], many: ASKS['switched off in a batch'] }
    it.each(['one', 'many'] as const)('somebody whose home moves while the switch waits for the account keeps the permission (%s)', async (way) => {
      const [who, unknown] = [await signsInAs(await people.account(source)), `nobody-${uid()}`]
      const answer = await people.whileHeld(who.id, async (holder) => {
        await holder.query('SET LOCAL session_replication_role = replica')
        await holder.query('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [who.id, other])
        const waiting = ONE_AND_MANY[way](who.id).then((found) => found)
        await people.untilItWaits(waiting)
        await holder.query('COMMIT')
        return waiting
      })
      expect(said(answer, who.id)).toEqual(said(await ONE_AND_MANY[way](unknown), unknown))
      expect([answer.status, await grantOf(who.id)]).toEqual([404, true])
    })

    it.each(['one', 'many'] as const)('an account of another organization that is in use there is not waited for (%s)', async (way) => {
      const [who, unknown] = [await permitted(await people.person([other])), `nobody-${uid()}`]
      const answer = await people.whileHeld(who.id, async () => ONE_AND_MANY[way](who.id))
      expect(answer.status, answer.text).toBe(404)
      expect(said(answer, who.id)).toEqual(said(await ONE_AND_MANY[way](unknown), unknown))
    })

    it.each(Object.keys(ASKS))('a session without an organization gets nothing (%s)', async (how) => {
      const who = await signsInAs(await people.account(source))
      const answer = await ASKS[how](who.id).unset('x-org')
      expect([answer.status, answer.body.error?.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
      expect(await grantOf(who.id)).toBe(true)
    })
  })

  describe('compatibility mode is as before', () => {
    beforeAll(() => { mode.strict = false })
    afterAll(() => { mode.strict = true })

    it.each(WAYS)('every active account is a target, gets the identity and the permission (%s)', async (way) => {
      const targets: Record<string, () => Promise<Person>> = {
        'another organization': () => people.person([other]),
        'another identity': async () => signsInAs({ ...(await people.account(source)), corpId: `corp-${uid()}` }, false),
        'an administrator': async () => {
          const who = await people.person([org])
          await people.q('UPDATE users SET is_admin = true WHERE id = $1', [who.id])
          return who
        },
      }
      for (const [kind, make] of Object.entries(targets)) {
        const [account, who] = [await people.account(source), await make()]
        await linked(bind(way, account, who.email), account, who)
        expect(await identityOf(who.id), kind).toMatchObject({ corp_id: account.corpId, provider_open_id: account.openId })
        expect(await grantOf(who.id), kind).toBe(true)
        expect(await people.orgsOf(who.id), kind).toContain(org)
      }
      const nobody = await bind(way, await people.account(source), `nobody-${uid()}`)
      expect([nobody.status, nobody.body.error.code]).toEqual([404, way === 'single' ? 'DIRECTORY_BIND_FAILED' : 'DIRECTORY_BATCH_BIND_FAILED'])
    })

    it('an administrator reads and switches the permission of anybody, and nobody is asked where they belong', async () => {
      const account = await people.account(await people.connection(await people.org()))
      const who = await people.person([other])
      await people.identity(who.id, account)
      await people.grant(who.id, true)
      const statements = await statementsOf(async () => {
        const off = await setGrant(who.id, false).unset('x-org')
        expect([off.status, off.body.data?.grant.enabled, off.body.data?.identity.unionId], off.text).toEqual([200, false, account.unionId])
        expect((await setGrants([who.id], true).unset('x-org')).status).toBe(200)
        const read = await send('get', `/users/${who.id}/dingtalk-access`).unset('x-org')
        expect([read.status, read.body.data?.grant.enabled, read.body.data?.identity.openId], read.text).toEqual([200, true, account.openId])
      })
      expect(statements.filter((sql) => sql.includes('user_home_org'))).toEqual([])
      const unknown = await setGrants([who.id, 'nobody'], false)
      expect([unknown.status, unknown.body.error]).toEqual([404, {
        code: 'USERS_NOT_FOUND', message: 'One or more users were not found', details: { missingUserIds: ['nobody'] },
      }])
    })

    it('an administrator switches the permission on', async () => {
      const [off, never] = [await signsInAs(await people.account(source), false), await signsInAs(await people.account(source), null)]
      expect((await setGrant(off.id, true)).status).toBe(200)
      expect((await setGrants([off.id, never.id], true)).status).toBe(200)
      expect([await grantOf(off.id), await grantOf(never.id)]).toEqual([true, true])
    })
  })
})
