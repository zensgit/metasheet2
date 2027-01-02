/**
 * People a directory connection brings into their first organization, on real tables and in strict mode: the
 * organization is that of the connection, the enterprise has to be bound and in force there, a suggestion names members
 * of that organization only, and a run says which directory account it could not admit because an identity is in use.
 * Somebody who has an organization is not brought into a second one.
 *
 * Every case goes through the administration routes or the sync itself, as a platform administrator. DingTalk's client is
 * replaced, so no request leaves the machine. The last block asks the same questions in compatibility mode.
 */
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  CONNECTION_ORG_READ, createDirectoryPeople, DIRECTORY_ADMIN, member, statementsOf, uid,
  type DirectoryAccount, type DirectoryMember, type DirectoryPeople, type Person,
} from '../helpers/directory-people-fixture'
import { markSourceUnboundForTest, type SeededDirectorySource } from '../helpers/directory-source-fixtures'
import { usePinnedServer } from '../utils/pinned-server'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...(await original<typeof import('../../src/org/multi-org-mode')>()),
  isMultiOrgStrict: () => mode.strict,
  isRequestStrict: () => mode.strict,
}))
// The fixture's application names the administrator; the routes for accounts would read a token.
vi.mock('../../src/middleware/auth', async (original) => ({
  ...(await original<typeof import('../../src/middleware/auth')>()),
  authenticate: (_req: unknown, _res: unknown, next: () => void) => next(),
}))
const directory = vi.hoisted(() => ({ people: [] as DirectoryMember[] }))
vi.mock('../../src/integrations/dingtalk/client', () => ({
  fetchDingTalkAppAccessToken: async () => 'token',
  listDingTalkDepartments: async (_token: string, parent: string) =>
    parent === '1' ? [{ id: 'dept', parentId: '1', name: 'Department', order: 0, source: {} }] : [],
  getDingTalkDepartmentDetail: async () => ({ deptManagerUserIdList: [] }),
  listDingTalkDepartmentUsers: async (_token: string, id: string) => ({
    users: id === 'dept' ? directory.people.map((who) => ({ userId: who.ext, name: who.name, departmentIds: [id], source: {} })) : [],
    nextCursor: null, hasMore: false,
  }),
  getDingTalkUserDetail: async (_token: string, userId: string) => {
    const who = directory.people.find((candidate) => candidate.ext === userId)
    return {
      userId, name: who?.name ?? userId, unionId: who?.unionId, openId: who?.openId, email: who?.email, mobile: who?.mobile,
      departmentIds: ['dept'], source: {},
    }
  },
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('identity-first-admission-org.db.test.ts requires DATABASE_URL')
const suite = baseUrl ? describe : describe.skip

/** A connection whose runs create an account for everybody in its one department. */
const AUTOMATIC = { config: { appKey: 'key', appSecret: 'secret', admissionMode: 'auto_for_scoped_departments', admissionDepartmentIds: ['dept'] } }
type Way = 'single' | 'batch'
const REFUSED: Record<Way, string> = { single: 'DIRECTORY_ADMISSION_FAILED', batch: 'DIRECTORY_BATCH_ADMISSION_FAILED' }

suite('first admission of people from a directory (real tables, strict mode)', () => {
  const server = usePinnedServer()
  let people: DirectoryPeople
  let sync: typeof import('../../src/directory/directory-sync')
  let activation: typeof import('../../src/auth/user-activate')

  const get = (org: string, path: string) => request(server.url()).get(`/api/admin/directory${path}`).set('x-org', org)
  const post = (org: string, path: string, body: object) => request(server.url()).post(`/api/admin/directory${path}`).set('x-org', org).send(body)
  const admit = (way: Way, org: string, account: DirectoryAccount, enableDingTalkGrant = false) => way === 'single'
    ? post(org, `/accounts/${account.id}/admit-user`, { name: account.name, email: account.email, mobile: account.mobile, enableDingTalkGrant })
    : post(org, '/accounts/batch-admit-users', { accountIds: [account.id], enableDingTalkGrant })
  /** Through the routes for accounts, by the administrator of `org`. */
  const activations = (org: string, path: string, body: object) =>
    request(server.url()).post('/api/admin/users' + path).set('x-org', org).send(body)
  const activate = (userId: string) => activation.activatePendingUser({ userId, mode: 'admin_no_password', adminUserId: DIRECTORY_ADMIN })

  /** One run of the connection over exactly these people; its statistics. */
  async function pull(source: SeededDirectorySource, ...who: DirectoryMember[]): Promise<Record<string, unknown>> {
    directory.people = who
    const result = await sync.syncDirectoryIntegration(source.integrationId, DIRECTORY_ADMIN, 'manual')
    expect(result.run.status).toBe('completed')
    return result.run.stats as Record<string, unknown>
  }
  const accountIdOf = async (source: SeededDirectorySource, who: DirectoryMember): Promise<string> => String((await people.q(
    'SELECT id FROM directory_accounts WHERE integration_id = $1 AND external_user_id = $2', [source.integrationId, who.ext],
  ))[0].id)
  const linkTo = async (source: SeededDirectorySource, who: DirectoryMember) => people.linkOf(await accountIdOf(source, who))
  /** The account's entry in the review list, as the administration page reads it. */
  async function reviewItem(source: SeededDirectorySource, who: DirectoryMember) {
    const listed = await get(source.orgId, `/integrations/${source.integrationId}/review-items`)
    expect(listed.status).toBe(200)
    const single = await get(source.orgId, `/accounts/${await accountIdOf(source, who)}/review-item`)
    const item = (listed.body.data.items as Array<{ account: { externalUserId: string } }>).find((entry) => entry.account.externalUserId === who.ext)
    // The list and the page of one account say the same.
    if (item) expect(single.body.data.item).toEqual(item)
    return item as undefined | { reason: string; account: Record<string, unknown>; recommendations: Array<{ localUser: { id: string } }> }
  }
  const singleHome = (rule: 'shadow' | 'enforcing') =>
    people.q(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test' WHERE rule = 'single_home'`, [rule])

  beforeAll(async () => {
    people = await createDirectoryPeople(baseUrl!, 'firstadmission')
    sync = await import('../../src/directory/directory-sync')
    activation = await import('../../src/auth/user-activate')
    const { adminDirectoryRouter } = await import('../../src/routes/admin-directory')
    const { adminDirectoryLocalRouter } = await import('../../src/routes/admin-directory-local')
    const { adminUsersRouter } = await import('../../src/routes/admin-users')
    server.setApp(people.app((use) => {
      use('/api/admin/directory/local', adminDirectoryLocalRouter())
      use('/api/admin/directory', adminDirectoryRouter())
      use('/', adminUsersRouter())
    }))
  }, 300_000)

  afterAll(async () => {
    await (await import('../../src/integration/db/connection-pool')).poolManager.close()
    await people?.close()
  }, 60_000)

  describe('a newcomer waits for activation, and then belongs to the organization of the connection', () => {
    // The switch for accounts that wait is off here: strict mode does not depend on it.
    it.each(['sync', 'single', 'batch'] as const)('by %s', async (way) => {
      const org = await people.org()
      const source = await people.connection(org, AUTOMATIC)
      const who = member('newcomer')
      if (way === 'sync') expect(await pull(source, who)).toMatchObject({ autoAdmittedCount: 1, autoAdmissionFailedCount: 0 })
      else {
        const answer = await admit(way, org, await people.account(source, who), true)
        expect(answer.status, JSON.stringify(answer.body)).toBe(200)
      }
      const userId = String((await linkTo(source, who))?.local_user_id)
      expect(await people.q(
        `SELECT u.is_active, u.activation_status, u.local_password_set, i.provider_union_id,
                EXISTS (SELECT 1 FROM user_external_auth_grants g WHERE g.local_user_id = u.id) AS permitted,
                EXISTS (SELECT 1 FROM user_invites v WHERE v.user_id = u.id) AS invited
           FROM users u LEFT JOIN user_external_identities i ON i.local_user_id = u.id WHERE u.id = $1`, [userId],
      )).toEqual([{
        is_active: false, activation_status: 'pending_activation', local_password_set: false, provider_union_id: who.unionId,
        permitted: false, invited: false,
      }])
      expect([await people.homeOf(userId), await people.orgsOf(userId)]).toEqual([null, []])
      await activate(userId)
      expect([await people.homeOf(userId), await people.orgsOf(userId)]).toEqual([org, [org]])
    })

    /** Somebody admitted through the connection, who waits. */
    async function waiting(source: SeededDirectorySource): Promise<string> {
      const account = await people.account(source)
      expect((await admit('single', source.orgId, account, true)).status).toBe(200)
      return String((await people.linkOf(account.id))?.local_user_id)
    }
    const stateOf = async (userId: string) => (await people.q(
      `SELECT activation_status AS status, is_active AS active,
              EXISTS (SELECT 1 FROM user_external_auth_grants g WHERE g.local_user_id = u.id) AS permitted FROM users u WHERE id = $1`, [userId],
    ))[0]
    const WAITS = { status: 'pending_activation', active: false, permitted: false }
    const ACTIVATED = { status: 'activated', active: true, permitted: false }

    it.each(['temp_password', 'admin_no_password', 'sso'])('an administrator who activates them (%s) gives no permission to sign in: asked for, nothing is written', async (how) => {
      const source = await people.connection(await people.org())
      const userId = await waiting(source)
      const before = await people.written()
      const answer = await activations(source.orgId, `/${userId}/activate`, { mode: how, enableDingTalkGrant: true })
      expect([answer.status, answer.body.error?.code]).toEqual([409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED'])
      expect(await people.written()).toEqual(before)
      expect(await stateOf(userId)).toEqual(WAITS)
      expect((await activations(source.orgId, `/${userId}/activate`, { mode: how })).status).toBe(200)
      expect(await stateOf(userId)).toEqual(ACTIVATED)
    })

    it('in a batch of activations whoever the permission is asked for is refused and stays as they were, the others are activated', async () => {
      const source = await people.connection(await people.org())
      const [asked, plain] = [await waiting(source), await waiting(source)]
      const answer = await activations(source.orgId, '/activate/bulk', { items: [
        { userId: asked, mode: 'temp_password', enableDingTalkGrant: true }, { userId: plain, mode: 'temp_password' },
      ] })
      expect(answer.status).toBe(200)
      type Item = { userId: string; ok: boolean; error?: { status: number; code: string } }
      expect((answer.body.data.items as Item[]).map((item) => [item.userId, item.ok, item.error?.status, item.error?.code]))
        .toEqual([[asked, false, 409, 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED'], [plain, true, undefined, undefined]])
      expect([await stateOf(asked), await stateOf(plain)]).toEqual([WAITS, ACTIVATED])
    })

    it('a login name in use is refused at the admission, without saying whose it is', async () => {
      const [org, holder] = [await people.org(), await people.person([await people.org()])]
      const account = await people.account(await people.connection(org))
      await people.q(`INSERT INTO user_login_aliases (user_id, kind, normalized_value) VALUES ($1, 'email', $2)`, [holder.id, account.email])
      const before = await people.written()
      const answer = await admit('single', org, account)
      expect([answer.status, answer.body.error?.code]).toEqual([409, 'LOGIN_ALIAS_CONFLICT'])
      for (const secret of [holder.id, holder.username, holder.email]) expect(answer.text).not.toContain(secret)
      expect(await people.written()).toBe(before)
    })
  })

  /** Ways for an enterprise not to be in force: each gives a connection that looks usable by itself. */
  const NOT_IN_FORCE: Record<string, () => Promise<SeededDirectorySource>> = {
    'the enterprise is unbound': async () => {
      const source = await people.connection(await people.org(), AUTOMATIC)
      await markSourceUnboundForTest(async (sql, params) => ({ rows: await people.q(sql, params) }), source.sourceId)
      return source
    },
    'another organization holds the enterprise': async () => {
      const enterprise = `corp-${uid()}`
      expect((await people.connection(await people.org(), {}, enterprise)).claim).toBe(0)
      const source = await people.connection(await people.org(), AUTOMATIC, enterprise)
      expect(source.claim).not.toBe(0)
      return source
    },
    'the organization is suspended': async () => {
      const source = await people.connection(await people.org(), AUTOMATIC)
      await people.q(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [source.orgId])
      return source
    },
  }

  describe.each(Object.keys(NOT_IN_FORCE))('nobody is admitted while %s', (state) => {
    it.each(['single', 'batch'] as const)('by %s: refused, nothing written', async (way) => {
      const source = await NOT_IN_FORCE[state]()
      const account = await people.account(source)
      const before = await people.written()
      const answer = await admit(way, source.orgId, account)
      expect([answer.status, answer.body.error?.code]).toEqual([409, REFUSED[way]])
      expect(answer.body.error.message).not.toContain(source.orgId)
      expect(await people.written()).toBe(before)
    })

    it('by activation: refused, nothing written', async () => {
      const source = await NOT_IN_FORCE[state]()
      const waiting = await people.person([], { pending: true })
      await people.link((await people.account(source)).id, waiting.id)
      const before = await people.written()
      await expect(activate(waiting.id)).rejects.toMatchObject({ code: 'ACTIVATE_INTEGRATION_INACTIVE' })
      expect(await people.written()).toBe(before)
    })
  })

  // An unbound enterprise does not get as far as this: its connection is off, and the database starts no run for it.
  it.each(['another organization holds the enterprise', 'the organization is suspended'])('a run admits and links nobody while %s', async (state) => {
    const source = await NOT_IN_FORCE[state]()
    const [newcomer, known, former] = [member('newcomer'), member('known'), member('former')]
    const [colleague, left] = [await people.person([source.orgId]), await people.person([source.orgId])]
    await people.identity(colleague.id, { ...known, corpId: source.tenantKey })
    // A link of before stays, and does not bring its person back into the organization.
    await people.link((await people.account(source, former)).id, left.id)
    await people.q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [left.id])
    const before = await people.written({ links: false })
    expect(await pull(source, newcomer, known, former)).toMatchObject({ autoAdmittedCount: 0, autoAdmissionFailedCount: 1, linkedCount: 1 })
    expect(await people.written({ links: false })).toBe(before)
    for (const who of [newcomer, known]) {
      expect(await linkTo(source, who)).toMatchObject({ local_user_id: null, link_status: 'unmatched' })
    }
    expect(await linkTo(source, former)).toMatchObject({ local_user_id: left.id, link_status: 'linked' })
  })

  describe('a suggestion names members of the organization only', () => {
    it('in a run, its preview, and the review list', async () => {
      const [org, other] = [await people.org(), await people.org()]
      const source = await people.connection(org, { config: AUTOMATIC.config })
      const [colleague, foreigner] = [await people.person([org]), await people.person([other])]
      const known = member('known', { email: colleague.email })
      const byMail = member('mail', { email: foreigner.email })
      const byPhone = member('phone', { email: undefined, mobile: foreigner.mobile })
      directory.people = [known, byMail, byPhone]
      const preview = await post(org, `/integrations/${source.integrationId}/sync/preview`, {})
      expect(preview.status, JSON.stringify(preview.body)).toBe(200)
      // Two of the three have no suggestion in this organization, so a run would try to admit them.
      expect(preview.body.data.preview).toMatchObject({ autoAdmissionCandidateCount: 2 })
      await pull(source, known, byMail, byPhone)
      expect(await linkTo(source, known)).toMatchObject({ local_user_id: colleague.id, link_status: 'pending' })
      expect((await reviewItem(source, known))?.recommendations.map((entry) => entry.localUser.id)).toEqual([colleague.id])
      for (const who of [byMail, byPhone]) {
        expect(await linkTo(source, who)).toMatchObject({ local_user_id: null, link_status: 'unmatched' })
        expect((await reviewItem(source, who))?.recommendations).toEqual([])
      }
    })

    it('in the lists, also when an earlier run stored one', async () => {
      const [org, other] = [await people.org(), await people.org()]
      const source = await people.connection(org)
      const [colleague, foreigner] = [await people.person([org]), await people.person([other])]
      const [own, foreign, confirmed] = [await people.account(source), await people.account(source), await people.account(source)]
      await people.link(own.id, colleague.id, 'pending', 'email')
      await people.link(foreign.id, foreigner.id, 'pending', 'email')
      // Not a suggestion: the link of somebody who has left stays visible, so that it can be undone.
      const left = await people.person([org])
      await people.link(confirmed.id, left.id)
      await people.q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [left.id])
      const reads = [
        `/integrations/${source.integrationId}/accounts`, `/integrations/${source.integrationId}/review-items`,
        ...[own, foreign].flatMap((account) => [`/accounts/${account.id}`, `/accounts/${account.id}/review-item`]),
      ]
      let answers = ''
      for (const path of reads) {
        const answer = await get(org, path)
        expect(answer.status, path).toBe(200)
        answers += JSON.stringify(answer.body)
      }
      expect(answers).toContain(colleague.id)
      expect(answers).toContain(left.id)
      for (const secret of [foreigner.id, foreigner.email, foreigner.username]) expect(answers).not.toContain(secret)
      // The search of the account list does not find the account by the other person's address either.
      const search = async (term: string) => (await get(org, `/integrations/${source.integrationId}/accounts?q=${term}`)).body.data.total
      expect([await search(colleague.email), await search(foreigner.email)]).toEqual([1, 0])
    })

    it('in the check before a batch admission', async () => {
      const [org, other] = [await people.org(), await people.org()]
      const source = await people.connection(org)
      const [colleague, foreigner] = [await people.person([org]), await people.person([other])]
      const ask = async (email: string) => {
        const answer = await admit('batch', org, await people.account(source, member('mail', { email })))
        return [answer.status, answer.body.error?.message]
      }
      expect(await ask(colleague.email)).toEqual([409, expect.stringContaining('confirm the recommended binding')])
      // There is no recommendation to confirm: the answer is that of a single admission.
      expect(await ask(foreigner.email)).toEqual([409, 'User with this email already exists'])
    })
  })

  it('a batch admission looks for members with the same address or phone once for the connection', async () => {
    const org = await people.org()
    const source = await people.connection(org)
    const lookups = async (count: number) => {
      const [byMail, byPhone] = [await people.person([org]), await people.person([org])]
      const known = [
        await people.account(source, member('mail', { email: byMail.email.toUpperCase() })),
        await people.account(source, member('phone', { email: undefined, mobile: byPhone.mobile })),
      ]
      const fresh = await Promise.all(Array.from({ length: count }, () => people.account(source)))
      const statements = await statementsOf(async () => {
        const answer = await post(org, '/accounts/batch-admit-users', { accountIds: [...known, ...fresh].map(({ id }) => id) })
        expect([answer.status, answer.body.data?.items?.length, answer.body.data?.failed]).toEqual([
          200, count, known.map(({ id }) => ({ accountId: id, error: expect.stringContaining('confirm the recommended binding') })),
        ])
      })
      return [
        statements.filter((sql) => sql.includes('FROM users') && sql.includes('uo.org_id') && sql.includes('lower(email)')).length,
        statements.filter((sql) => sql === CONNECTION_ORG_READ).length,
      ]
    }
    // Besides the look-up, every admission reads the organization in its own transaction.
    expect([await lookups(1), await lookups(3)]).toEqual([[1, 2], [1, 4]])
  })

  describe('a run that meets an identity in use leaves a review item and goes on', () => {
    /** Somebody of another organization, and the directory member of `source` whose admission they stand in the way of. */
    const IN_USE: Record<string, (source: SeededDirectorySource, holder: Person) => Promise<[DirectoryMember, RegExp]>> = {
      'the DingTalk identity': async (source, holder) => {
        const who = member('held')
        await people.identity(holder.id, { ...who, corpId: source.tenantKey })
        return [who, /钉钉身份已被使用/]
      },
      'a DingTalk identity stored by its key only': async (source, holder) => {
        const who = member('keyed')
        await people.identity(holder.id, { ...who, corpId: source.tenantKey })
        await people.q('UPDATE user_external_identities SET provider_open_id = NULL, provider_union_id = NULL WHERE local_user_id = $1', [holder.id])
        return [who, /钉钉身份已被使用/]
      },
      'the same key without its enterprise': async (source, holder) => {
        const who = member('bare')
        await people.identity(holder.id, { ...who, corpId: source.tenantKey })
        await people.q('UPDATE user_external_identities SET provider_open_id = NULL, provider_union_id = NULL, corp_id = NULL WHERE local_user_id = $1', [holder.id])
        return [who, /钉钉身份已被使用/]
      },
      'the e-mail address': async (_source, holder) => [member('mail', { email: holder.email }), /邮箱、用户名或手机号已被使用/],
      'the e-mail address, claimed as a login name': async (_source, holder) => {
        const who = member('alias')
        await people.q(`INSERT INTO user_login_aliases (user_id, kind, normalized_value) VALUES ($1, 'email', $2)`, [holder.id, who.email])
        return [who, /邮箱、用户名或手机号已被使用/]
      },
    }

    it.each(Object.keys(IN_USE).flatMap((what) => (['shadow', 'enforcing'] as const).map((rule) => [what, rule] as const)))(
      '%s (single home: %s)', async (what, rule) => {
        const [org, other] = [await people.org(), await people.org()]
        const source = await people.connection(org, AUTOMATIC)
        const holder = await people.person([other])
        const [blocked, sentence] = await IN_USE[what](source, holder)
        const [before, after] = [member('before'), member('after')]
        await singleHome(rule)
        try {
          expect(await pull(source, before, blocked, after)).toMatchObject({ autoAdmittedCount: 2, linkedCount: 2, unmatchedCount: 1 })
        } finally {
          await singleHome('shadow')
        }
        expect([await people.homeOf(holder.id), await people.orgsOf(holder.id)]).toEqual([other, [other]])
        expect(await linkTo(source, blocked)).toMatchObject({ local_user_id: null, link_status: 'unmatched' })

        const item = await reviewItem(source, blocked)
        expect(item?.account).toMatchObject({ externalUserId: blocked.ext, name: blocked.name })
        expect(item?.reason).toMatch(sentence)
        for (const secret of [other, holder.id, holder.username]) expect(JSON.stringify(item)).not.toContain(secret)

        // Once nothing stands in the way, the next run admits the person and the item is gone.
        await people.q('DELETE FROM user_external_identities WHERE local_user_id = $1', [holder.id])
        await people.q('DELETE FROM user_login_aliases WHERE user_id = $1', [holder.id])
        await people.q(`UPDATE users SET email = 'moved-' || email WHERE id = $1`, [holder.id])
        expect(await pull(source, before, blocked, after)).toMatchObject({ autoAdmittedCount: 1, autoAdmissionFailedCount: 0 })
        expect(await reviewItem(source, blocked)).toBeUndefined()
        expect(await linkTo(source, blocked)).toMatchObject({ link_status: 'linked', review_note: null })
      })

    it('an item whose reason has passed says so no longer, and an administrator\'s unbinding is left alone', async () => {
      const [org, other] = [await people.org(), await people.org()]
      const source = await people.connection(org, AUTOMATIC)
      const holder = await people.person([other])
      const [who, unbound] = [member('held'), member('unbound')]
      await people.identity(holder.id, { ...who, corpId: source.tenantKey })
      const unboundId = (await people.account(source, unbound)).id
      await people.link(unboundId, (await people.person([org])).id)
      expect((await post(org, `/accounts/${unboundId}/unbind`, {})).status).toBe(200)
      const left = await people.linkOf(unboundId)
      await pull(source, who, unbound)
      expect((await reviewItem(source, who))?.reason).toMatch(/钉钉身份已被使用/)
      // The connection stops creating accounts: the member is simply not linked yet.
      await people.q('DELETE FROM user_external_identities WHERE local_user_id = $1', [holder.id])
      await people.q(`UPDATE directory_integrations SET config = config || '{"admissionMode": "manual_only"}' WHERE id = $1`, [source.integrationId])
      await pull(source, who, unbound)
      expect((await reviewItem(source, who))?.reason).toBe('目录成员尚未绑定本地用户。')
      expect(await people.linkOf(unboundId)).toEqual(left)
    })

    // Last: a member of two organizations keeps the rule from being switched on.
    it('somebody who is a member here as well is linked, while the rule only watches', async () => {
      const [org, other] = [await people.org(), await people.org()]
      const source = await people.connection(org, AUTOMATIC)
      const both = await people.person([other, org])
      const who = member('both')
      await people.identity(both.id, { ...who, corpId: source.tenantKey })
      expect(await pull(source, who)).toMatchObject({ linkedCount: 1, autoAdmissionFailedCount: 0 })
      expect(await linkTo(source, who)).toMatchObject({ local_user_id: both.id, link_status: 'linked', review_note: null })
    })
  })

  /** Ways into `org` for somebody at home in `other`. The attempt answers with the code of its refusal. */
  const INTO: Record<string, (org: string, other: string) => Promise<{ who: Person; attempt: () => Promise<string | undefined> }>> = {
    'a local account': async (org, other) => {
      const who = await people.person([other])
      return { who, attempt: async () => (await post(org, '/local/accounts', { localUserId: who.id })).body.error?.code }
    },
    'the undoing of a departure': async (org, other) => {
      const source = await people.connection(org)
      const [who, gone] = [await people.person([org]), member('gone')]
      await people.link((await people.account(source, gone)).id, who.id)
      process.env.DIRECTORY_DEPROVISION_ENABLED = 'true'
      try {
        await pull(source, member('stays'))
      } finally {
        delete process.env.DIRECTORY_DEPROVISION_ENABLED
      }
      const [event] = await people.q('SELECT id FROM directory_deprovision_events WHERE local_user_id = $1', [who.id])
      await people.q('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [who.id, other])
      const undo = { confirm: true, note: 'back by hand' }
      return { who, attempt: async () => (await post(org, `/deprovision-events/${event.id}/force-reactivate`, undo)).body.error?.code }
    },
    'an activation': async (org, other) => {
      const who = await people.person([], { pending: true })
      await people.link((await people.account(await people.connection(org))).id, who.id)
      await people.q(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ($1, $2, 'test')`, [who.id, other])
      return { who, attempt: () => activate(who.id).then(() => undefined, (error: { code?: string }) => error.code) }
    },
  }

  describe('somebody at home in another organization is not brought in while the rule of one home only watches', () => {
    it.each([
      ['a local account', 'PRINCIPAL_NOT_IN_ORG'],
      ['the undoing of a departure', 'HOME_ORG_ELSEWHERE'],
      ['an activation', 'ACTIVATE_HOME_ORG_ELSEWHERE'],
    ])('by %s', async (way, code) => {
      const { attempt } = await INTO[way](await people.org(), await people.org())
      const before = await people.written()
      expect(await attempt()).toBe(code)
      expect(await people.written()).toBe(before)
    })

    it('by a run that finds the link they had here', async () => {
      const [org, other] = [await people.org(), await people.org()]
      const [source, who, moved] = [await people.connection(org), await people.person([org]), member('moved')]
      const account = (await people.account(source, moved)).id
      await people.link(account, who.id)
      await people.q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [who.id])
      await people.q('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [who.id, other])
      const [link, before] = [await people.linkOf(account), await people.written({ links: false })]
      expect(await pull(source, moved)).toMatchObject({ linkedCount: 1 })
      expect(await people.linkOf(account)).toEqual(link)
      expect(await people.written({ links: false })).toBe(before)
    })

    it('a local account for them is answered like one for somebody who does not exist; an account without an organization gets its first', async () => {
      const [org, other] = [await people.org(), await people.org()]
      const ask = async (localUserId: string) => {
        const answer = await post(org, '/local/accounts', { localUserId })
        return [answer.status, answer.text]
      }
      const unknown = await ask(`nobody-${uid()}`)
      expect([unknown[0], JSON.parse(String(unknown[1])).error.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
      const [active, off, free] = [await people.person([other]), await people.person([other]), await people.person([])]
      await people.q('UPDATE users SET is_active = false WHERE id = $1', [off.id])
      expect([await ask(active.id), await ask(off.id)]).toEqual([unknown, unknown])
      expect((await ask(free.id))[0]).toBe(200)
      expect([await people.homeOf(free.id), await people.orgsOf(free.id)]).toEqual([org, [org]])
    })
  })

  /** A pending account linked to an account of each connection. */
  async function waitsIn(...sources: SeededDirectorySource[]): Promise<Person & { accounts: string[] }> {
    const who = await people.person([], { pending: true })
    const accounts: string[] = []
    for (const source of sources) {
      const { id } = await people.account(source)
      await people.link(id, who.id)
      accounts.push(id)
    }
    return { ...who, accounts }
  }
  const PLAIN = { mode: 'admin_no_password' }
  const twoConnections = async () => [await people.connection(await people.org()), await people.connection(await people.org())] as const

  describe('an administrator activates the people of the organization they act in', () => {
    /** An answer without the id that the request named. */
    const said = (answer: { status: number; text: string }, id: string) => ({ status: answer.status, text: answer.text.split(id).join('<id>') })
    const NOBODY = [404, 'ACTIVATE_USER_NOT_FOUND']

    /** Whoever of these is asked for from `here`. */
    const OTHERS: Record<string, (here: SeededDirectorySource, there: SeededDirectorySource) => Promise<Person>> = {
      'waits in another organization': (_here, there) => waitsIn(there),
      'waits, linked here as well, and is at home in another organization': async (here, there) => {
        const who = await waitsIn(here, there)
        await people.q(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ($1, $2, 'test')`, [who.id, there.orgId])
        return who
      },
      'waits in another organization and had an account here': async (here, there) => {
        const who = await waitsIn(here, there)
        await people.q('UPDATE directory_accounts SET is_active = false WHERE id = $1', [who.accounts[0]])
        return who
      },
      'waits in another organization, while the connection here is switched off': async (here, there) => {
        await people.q(`UPDATE directory_integrations SET status = 'inactive' WHERE id = $1`, [here.integrationId])
        return waitsIn(here, there)
      },
      'waits in another organization and is suggested for an account here': async (here, there) => {
        const who = await waitsIn(there)
        await people.link((await people.account(here)).id, who.id, 'pending', 'email')
        return who
      },
      'waits and is linked nowhere': () => waitsIn(),
      'works in another organization': (_here, there) => people.person([there.orgId]),
    }
    it.each(Object.keys(OTHERS))('somebody who %s is answered like somebody who does not exist', async (kind) => {
      const [here, there] = await twoConnections()
      const [who, unknown] = [await OTHERS[kind](here, there), `nobody-${uid()}`]
      const before = [await people.written(), await people.versionOf(who.id)]
      for (const extra of [{}, { orgId: here.orgId }, { orgId: there.orgId }, { enableDingTalkGrant: true }]) {
        const single = (id: string) => activations(here.orgId, `/${id}/activate`, { ...PLAIN, ...extra })
        const answer = await single(who.id)
        expect([answer.status, answer.body.error?.code], answer.text).toEqual(NOBODY)
        expect(said(answer, who.id)).toEqual(said(await single(unknown), unknown))
        const batch = (id: string) => activations(here.orgId, '/activate/bulk', { items: [{ userId: id, ...PLAIN, ...extra }] })
        const many = await batch(who.id)
        expect([many.status, many.body.data?.successCount, many.body.data?.failureCount], many.text).toEqual([200, 0, 1])
        expect(said(many, who.id)).toEqual(said(await batch(unknown), unknown))
      }
      expect([await people.written(), await people.versionOf(who.id)]).toEqual(before)
    })

    it('a batch activates those of the organization, and the others fail in it like somebody who does not exist', async () => {
      const [here, there] = await twoConnections()
      const [own, foreign, unknown] = [await waitsIn(here), await waitsIn(there), `nobody-${uid()}`]
      const answer = await activations(here.orgId, '/activate/bulk', { items: [foreign.id, own.id, unknown].map((userId) => ({ userId, ...PLAIN })) })
      expect([answer.status, answer.body.data?.successCount, answer.body.data?.failureCount], answer.text).toEqual([200, 1, 2])
      const [first, second, third] = answer.body.data.items
      expect(second).toMatchObject({ userId: own.id, ok: true, result: { activationStatus: 'activated', membershipOrgId: here.orgId } })
      expect(third).toMatchObject({ userId: unknown, ok: false, error: { status: 404, code: 'ACTIVATE_USER_NOT_FOUND' } })
      expect(first).toEqual({ ...third, userId: foreign.id })
      expect(answer.text).not.toContain(there.orgId)
      expect([await people.orgsOf(own.id), await people.orgsOf(foreign.id)]).toEqual([[here.orgId], []])
      // They wait for the administrator of their own organization.
      expect((await activations(there.orgId, `/${foreign.id}/activate`, PLAIN)).status).toBe(200)
      expect(await people.orgsOf(foreign.id)).toEqual([there.orgId])
    })

    it('somebody who waits in two organizations comes into this one, and the request does not reach the other', async () => {
      const [here, there] = await twoConnections()
      const [who, foreign] = [await waitsIn(here, there), await waitsIn(there)]
      const ask = (extra: object) => activations(here.orgId, `/${who.id}/activate`, { ...PLAIN, ...extra })
      const before = await people.written()
      // Another organization, or an account in its directory: each like one that nobody has.
      for (const [theirs, nobodys] of [
        [{ orgId: there.orgId }, { orgId: `people-${uid()}` }],
        [{ directoryAccountId: who.accounts[1] }, { directoryAccountId: randomUUID() }],
        [{ directoryAccountId: foreign.accounts[0] }, { directoryAccountId: randomUUID() }],
      ]) {
        const answer = await ask(theirs)
        expect(answer.status, answer.text).toBe(409)
        expect(said(answer, who.id)).toEqual(said(await ask(nobodys), who.id))
      }
      expect(await people.written()).toBe(before)
      const answer = await ask({})
      expect([answer.status, answer.body.data?.membershipOrgId], answer.text).toEqual([200, here.orgId])
      expect([await people.homeOf(who.id), await people.orgsOf(who.id)]).toEqual([here.orgId, [here.orgId]])
    })

    it('somebody who comes to another organization while the activation waits for the account is not activated', async () => {
      const [here, there] = await twoConnections()
      const who = await waitsIn(here)
      const account = await people.account(there)
      const answer = await people.whileHeld(who.id, async (holder) => {
        await holder.query('DELETE FROM directory_account_links WHERE local_user_id = $1', [who.id])
        await holder.query(
          `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy) VALUES ($1, $2, 'linked', 'manual')`,
          [account.id, who.id])
        const waiting = activations(here.orgId, `/${who.id}/activate`, PLAIN).then((found) => found)
        await people.untilItWaits(waiting)
        await holder.query('COMMIT')
        return waiting
      })
      expect([answer.status, answer.body.error?.code], answer.text).toEqual(NOBODY)
      expect([await people.homeOf(who.id), await people.orgsOf(who.id)]).toEqual([null, []])
    })

    it('an account of another organization that is in use there is not waited for', async () => {
      const [here, there] = await twoConnections()
      const who = await waitsIn(there)
      const answer = await people.whileHeld(who.id, async () => activations(here.orgId, `/${who.id}/activate`, PLAIN))
      expect([answer.status, answer.body.error?.code], answer.text).toEqual(NOBODY)
    })

    it('a session without an organization activates nobody', async () => {
      const who = await waitsIn(await people.connection(await people.org()))
      for (const [path, body] of [[`/${who.id}/activate`, PLAIN], ['/activate/bulk', { items: [{ userId: who.id, ...PLAIN }] }]] as const) {
        const answer = await activations('', path, body).unset('x-org')
        expect([answer.status, answer.body.error?.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
      }
      expect(await people.orgsOf(who.id)).toEqual([])
    })
  })

  describe('compatibility mode is as before', () => {
    beforeAll(() => { mode.strict = false })
    afterAll(() => { mode.strict = true })

    it('an administrator activates whoever waits, and nobody is asked where they belong', async () => {
      const [here, there] = await twoConnections()
      const [one, two, both] = [await waitsIn(there), await waitsIn(there), await waitsIn(here, there)]
      const statements = await statementsOf(async () => {
        expect((await activations(here.orgId, `/${one.id}/activate`, PLAIN)).status).toBe(200)
        const many = await activations('', '/activate/bulk', { items: [{ userId: two.id, ...PLAIN }] }).unset('x-org')
        expect([many.status, many.body.data?.successCount]).toEqual([200, 1])
        expect((await activations(here.orgId, `/${both.id}/activate`, { ...PLAIN, orgId: there.orgId })).status).toBe(200)
      })
      for (const who of [one, two, both]) expect(await people.orgsOf(who.id)).toEqual([there.orgId])
      expect(statements.filter((sql) => sql.includes('user_home_org'))).toEqual([])
    })

    it.each(Object.keys(INTO))('%s reaches somebody at home elsewhere', async (way) => {
      const other = await people.org()
      const { who, attempt } = await INTO[way](await people.org(), other)
      const before = await people.orgsOf(who.id)
      expect(await attempt()).toBeUndefined()
      expect(await people.orgsOf(who.id)).toHaveLength(before.length + 1)
      expect(await people.homeOf(who.id)).toBe(other)
    })

    it.each(['another organization holds the enterprise', 'the organization is suspended'])('people are admitted while %s', async (state) => {
      const source = await NOT_IN_FORCE[state]()
      expect((await admit('single', source.orgId, await people.account(source))).status).toBe(200)
      expect((await admit('batch', source.orgId, await people.account(source))).status).toBe(200)
      expect(await pull(source, member('newcomer'))).toMatchObject({ autoAdmittedCount: 1 })
    })

    it('suggestions and links by a stored identity reach every account, and a failed admission is only counted', async () => {
      const [org, other] = [await people.org(), await people.org()]
      const source = await people.connection(org, AUTOMATIC)
      const [suggested, held, keyed] = [await people.person([other]), await people.person([other]), await people.person([other])]
      const [byMail, byIdentity, byKey] = [member('mail', { email: suggested.email }), member('held'), member('keyed')]
      await people.identity(held.id, { ...byIdentity, corpId: source.tenantKey })
      await people.identity(keyed.id, { ...byKey, corpId: source.tenantKey })
      await people.q('UPDATE user_external_identities SET provider_open_id = NULL, provider_union_id = NULL WHERE local_user_id = $1', [keyed.id])
      expect(await pull(source, byMail, byIdentity, byKey)).toMatchObject({ autoAdmissionFailedCount: 1, linkedCount: 1, pendingCount: 1, unmatchedCount: 1 })
      expect(await linkTo(source, byMail)).toMatchObject({ local_user_id: suggested.id, link_status: 'pending' })
      expect((await reviewItem(source, byMail))?.recommendations.map((entry) => entry.localUser.id)).toEqual([suggested.id])
      expect(await linkTo(source, byIdentity)).toMatchObject({ local_user_id: held.id, link_status: 'linked' })
      expect(await people.orgsOf(held.id)).toEqual([org, other].sort())
      expect(await linkTo(source, byKey)).toMatchObject({ link_status: 'unmatched', review_note: null })
      expect((await reviewItem(source, byKey))?.reason).toBe('目录成员尚未绑定本地用户。')
    })
  })
})
