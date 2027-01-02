/**
 * Strict mode, on real tables: a sign-in with DingTalk finds people only among the identities of the enterprise it came
 * from, only those at home in the organization that enterprise is bound to, and opens a session of that organization.
 * Everybody else is answered like somebody without an account, and nothing is written.
 *
 * DingTalk's endpoints are replaced; any other request of the process fails, so none leaves the machine. The last block
 * asks in compatibility mode.
 */
import { randomUUID } from 'node:crypto'
import express from 'express'
import jwt from 'jsonwebtoken'
import pg from 'pg'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDirectoryPeople, DIRECTORY_ADMIN, member, uid, type DirectoryMember, type DirectoryPeople, type Person,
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

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('dingtalk-login-enterprise-match.db.test.ts requires DATABASE_URL')
const suite = baseUrl ? describe : describe.skip

const APP = 'match-app'
const CALLBACK = 'https://app.test/login/dingtalk/callback'
const SETTINGS = [
  'DINGTALK_CLIENT_ID', 'DINGTALK_CLIENT_SECRET', 'DINGTALK_REDIRECT_URI', 'DINGTALK_CORP_ID', 'DINGTALK_ALLOWED_CORP_IDS',
  'DINGTALK_CONTAINER_LOGIN_ENABLED', 'DINGTALK_OAUTH_REQUIRE_SHARED_STATE_STORE', 'DINGTALK_AUTH_AUTO_LINK_EMAIL',
  'DINGTALK_AUTH_AUTO_PROVISION', 'DINGTALK_AUTH_REQUIRE_GRANT', 'AUTH_LOGIN_MAX_ATTEMPTS',
] as const
const NO_ACCOUNT = { success: false, error: 'DingTalk account is not linked to a local user', code: 'unlinked_local_user' }
const NO_SOURCE = { success: false, error: 'DingTalk login is not eligible for this source', code: 'strict_connection' }

type Surface = 'web' | 'container'
interface Named { body?: object; headers?: Record<string, string>; query?: string }

suite('a sign-in with DingTalk stays inside the enterprise it came from (real tables, strict mode)', () => {
  const server = usePinnedServer()
  const saved = Object.fromEntries(SETTINGS.map((key) => [key, process.env[key]]))
  let people: DirectoryPeople
  let org: string
  let other: string
  let source: SeededDirectorySource
  let foreign: SeededDirectorySource
  let oauth: typeof import('../../src/auth/dingtalk-oauth')
  let scanning: DirectoryMember
  let exchanges = 0
  /** Runs once while DingTalk answers: after the source was read, before anybody is looked for. */
  let meanwhile: (() => Promise<unknown>) | undefined

  const setting = (values: Partial<Record<(typeof SETTINGS)[number], string | undefined>>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  async function login(surface: Surface, as: DirectoryMember, named: Named = {}, state?: string) {
    scanning = as
    const web = surface === 'web'
    return request(server.url())
      .post(`${web ? '/api/auth/dingtalk/callback' : '/api/auth/login/dingtalk/container'}${named.query ?? ''}`)
      .set(named.headers ?? {})
      .send({ ...(web ? { state: state ?? await oauth.generateState({ intent: 'login' }), code: 'fixture' } : { authCode: 'fixture' }), ...named.body })
  }
  const orgOf = (answer: { body: { data?: { token?: string } } }): unknown =>
    (jwt.decode(answer.body.data?.token ?? '') as Record<string, unknown> | null)?.tenantId

  const connect = (orgId: string, app: string, tenantKey?: string) =>
    people.connection(orgId, { config: { appKey: app, appSecret: 'fixture-app-value' } }, tenantKey)
  /** Somebody whose identity in the enterprise is stored, as a sign-in or a link stores it. */
  async function known(orgs: readonly string[] = [org], who = member('known'), at = source): Promise<{ who: DirectoryMember; user: Person }> {
    const user = await people.person(orgs)
    await people.identity(user.id, { ...who, corpId: at.tenantKey })
    return { who, user }
  }
  const stored = (userId: string, row: { key: string; corp: string | null; open: string | null; union: string }) => people.q(
    `INSERT INTO user_external_identities (provider, external_key, local_user_id, corp_id, provider_open_id, provider_union_id, profile)
     VALUES ('dingtalk', $1, $2, $3, $4, $5, '{}'::jsonb)`, [row.key, userId, row.corp, row.open, row.union])

  const everything = async () => JSON.stringify([
    await people.written(),
    await people.q('SELECT * FROM user_sessions ORDER BY id'),
    await people.q('SELECT id, last_login_at, access_generation FROM users ORDER BY id'),
    await people.q('SELECT id, open_id FROM directory_accounts ORDER BY id'),
  ])
  async function refused(run: () => Promise<{ status: number; body: object }>, body: object, status = 403): Promise<void> {
    const before = await everything()
    const answer = await run()
    expect([answer.status, answer.body]).toEqual([status, body])
    expect(await everything()).toBe(before)
  }

  beforeAll(async () => {
    people = await createDirectoryPeople(baseUrl!, 'enterprisematch')
    ;[org, other] = [await people.org(), await people.org()]
    source = await connect(org, APP)
    foreign = await connect(other, 'match-other-app')
    vi.stubGlobal('fetch', async (url: string | URL) => {
      exchanges += 1
      const hook = meanwhile
      meanwhile = undefined
      await hook?.()
      const answers: Record<string, unknown> = {
        '/v1.0/oauth2/userAccessToken': { accessToken: 'fixture-web' },
        '/v1.0/contact/users/me': { openId: scanning.openId, unionId: scanning.unionId, nick: scanning.name, email: scanning.email },
        '/gettoken': { errcode: 0, access_token: 'fixture-app', expires_in: 3600 },
        '/topapi/v2/user/getuserinfo': { errcode: 0, result: { userid: scanning.ext, unionid: scanning.unionId } },
        '/topapi/v2/user/get': { errcode: 0, result: { userid: scanning.ext, unionid: scanning.unionId, name: scanning.name, email: scanning.email } },
      }
      const endpoint = new URL(url).pathname
      if (!(endpoint in answers)) throw new Error(`Unexpected provider operation ${endpoint}`)
      return new Response(JSON.stringify(answers[endpoint]), { headers: { 'Content-Type': 'application/json' } })
    })
    const [{ adminDirectoryRouter }, { authRouter }] = [await import('../../src/routes/admin-directory'), await import('../../src/routes/auth')]
    oauth = await import('../../src/auth/dingtalk-oauth')
    const app = express()
    app.use('/api/auth', express.json(), authRouter)
    app.use(people.app((use) => use('/api/admin/directory', adminDirectoryRouter())))
    server.setApp(app)
  }, 300_000)

  beforeEach(() => {
    mode.strict = true
    meanwhile = undefined
    setting({
      ...Object.fromEntries(SETTINGS.map((key) => [key, undefined])),
      DINGTALK_CLIENT_ID: APP, DINGTALK_CLIENT_SECRET: 'fixture-app-value', DINGTALK_REDIRECT_URI: CALLBACK,
      DINGTALK_CONTAINER_LOGIN_ENABLED: 'true', DINGTALK_OAUTH_REQUIRE_SHARED_STATE_STORE: 'false', AUTH_LOGIN_MAX_ATTEMPTS: '10000',
    })
  })
  afterEach(async () => {
    await people.q('DELETE FROM directory_web_login')
  })
  afterAll(async () => {
    setting(saved)
    vi.unstubAllGlobals()
    await (await import('../../src/integration/db/connection-pool')).poolManager.close()
    await people?.close()
  }, 60_000)

  const WAYS = (['web', 'container'] as const).flatMap((surface) => [
    { way: `${surface}, the enterprise is configured`, surface, configured: true },
    { way: `${surface}, no enterprise is configured`, surface, configured: false },
  ])
  describe.each(WAYS)('$way', ({ surface, configured }) => {
    const enterprise = (tenantKey: string) => setting({ DINGTALK_CORP_ID: configured ? tenantKey : undefined })
    beforeEach(() => enterprise(source.tenantKey))

    it('the session is one of the organization the enterprise is bound to, whatever the request names', async () => {
      // At home here, and a member of the other organization as well.
      const { who, user } = await known([org, other])
      const naming: Named[] = [
        {}, { headers: { 'x-tenant-id': other } }, { headers: { 'x-workspace-id': other } }, { query: `?tenantId=${other}` },
        { body: { tenantId: other } }, { body: { workspaceId: other } }, { body: { tenantId: `nowhere-${uid()}` } },
        { body: { connectionId: source.integrationId, corpId: source.tenantKey } },
      ]
      for (const named of naming) {
        const answer = await login(surface, who, named)
        expect([named, answer.status, answer.body.data?.user.id, orgOf(answer)]).toEqual([named, 200, user.id, org])
      }
      expect(await people.q('SELECT count(*)::int AS n FROM user_sessions WHERE user_id = $1', [user.id])).toEqual([{ n: naming.length }])
    })

    it('finds the person of this enterprise when another one has the same identity', async () => {
      const { who, user } = await known()
      await known([other], who, foreign)
      const answer = await login(surface, who)
      expect([answer.status, answer.body.data?.user.id, orgOf(answer)]).toEqual([200, user.id, org])
    })

    /** Whom the sign-in must not find; each is answered like the first one. */
    const NOBODY: Record<string, () => Promise<DirectoryMember>> = {
      'nobody at all': async () => member('nobody'),
      'somebody of another enterprise': async () => (await known([other], undefined, foreign)).who,
      'somebody of this organization, known in another enterprise': async () => (await known([org], undefined, foreign)).who,
      'an identity that names no enterprise': async () => {
        const [who, user] = [member('old'), await people.person([org])]
        await stored(user.id, { key: who.unionId, corp: null, open: who.openId, union: who.unionId })
        return who
      },
      'an identity that names the enterprise in its key only': async () => {
        const [who, user] = [member('old'), await people.person([org])]
        await stored(user.id, { key: `${source.tenantKey}:${surface === 'web' ? who.openId : who.unionId}`, corp: null, open: who.openId, union: who.unionId })
        return who
      },
      'an identity that names no enterprise, of somebody linked in the directory': async () => {
        const [who, user] = [member('old'), await people.person([org])]
        await stored(user.id, { key: who.unionId, corp: null, open: null, union: who.unionId })
        await people.link((await people.account(source, who)).id, user.id)
        return who
      },
      'somebody at home in another organization': async () => (await known([other])).who,
      'somebody at home in another organization who is a member here as well': async () => (await known([other, org])).who,
      'somebody whose membership here has ended': async () => {
        const { who, user } = await known()
        await people.q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [user.id])
        return who
      },
      'somebody without any organization': async () => (await known([])).who,
      'somebody known by the e-mail address': async () => {
        const who = member('mailed')
        await people.person([org], { email: who.email })
        return who
      },
      'an account that waits for activation': async () => {
        const [who, user] = [member('waiting'), await people.person([], { pending: true })]
        await people.identity(user.id, { ...who, corpId: source.tenantKey })
        await people.link((await people.account(source, who)).id, user.id)
        return who
      },
    }
    it.each(Object.keys(NOBODY))('does not find %s', async (what) => {
      const who = await NOBODY[what]()
      await refused(() => login(surface, who), NO_ACCOUNT)
      // Nor with the settings that let a sign-in associate or make an account, or that ask for a permission.
      setting({ DINGTALK_AUTH_AUTO_LINK_EMAIL: '1', DINGTALK_AUTH_AUTO_PROVISION: '1', DINGTALK_ALLOWED_CORP_IDS: source.tenantKey })
      await refused(() => login(surface, who), NO_ACCOUNT)
      setting({ DINGTALK_AUTH_REQUIRE_GRANT: '1' })
      await refused(() => login(surface, who), NO_ACCOUNT)
    })

    it('tells somebody of the organization why they cannot sign in', async () => {
      const off = await known()
      await people.grant(off.user.id, false)
      await refused(() => login(surface, off.who), { success: false, error: 'DingTalk login is disabled for this user', code: 'grant_disabled' })
      const never = await known()
      setting({ DINGTALK_AUTH_REQUIRE_GRANT: '1' })
      await refused(() => login(surface, never.who), { success: false, error: 'DingTalk login is not enabled for this user', code: 'grant_required' })

      const disabled = await known()
      await people.q('UPDATE users SET is_active = false WHERE id = $1', [disabled.user.id])
      await refused(() => login(surface, disabled.who), { success: false, error: 'DingTalk login is disabled for this user', code: 'local_user_disabled' })
    })

    it('leaves the identity of a person who was linked by an administrator in its enterprise', async () => {
      const [who, user] = [member('linked'), await people.person([org])]
      await stored(user.id, { key: `${source.tenantKey}:${who.unionId}`, corp: source.tenantKey, open: null, union: who.unionId })
      expect((await login(surface, who)).status).toBe(200)
      expect((await login(surface, who)).status).toBe(200)
      expect(await people.q('SELECT local_user_id, corp_id, provider_open_id, provider_union_id FROM user_external_identities WHERE provider_union_id = $1', [who.unionId]))
        .toEqual([{ local_user_id: user.id, corp_id: source.tenantKey, provider_open_id: surface === 'web' ? who.openId : null, provider_union_id: who.unionId }])
    })

    /** Connections that carry an application of their own, which then does not lead to one enterprise in force. */
    const NO_ONE_SOURCE: Record<string, (app: string) => Promise<SeededDirectorySource>> = {
      'no connection carries the application': () => connect(org, `other-${uid()}`),
      'two connections carry it': async (app) => {
        const first = await connect(org, app)
        await connect(other, app, first.tenantKey)
        return first
      },
      'its connection is switched off': async (app) => {
        const made = await connect(org, app)
        await people.q(`UPDATE directory_integrations SET status = 'inactive', sync_enabled = false WHERE id = $1`, [made.integrationId])
        return made
      },
      'its organization is suspended': async (app) => {
        const suspended = await people.org()
        const made = await connect(suspended, app)
        await people.q(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [suspended])
        return made
      },
      'another organization holds its enterprise': async (app) => {
        const held = await connect(other, `holder-${uid()}`)
        return connect(org, app, held.tenantKey)
      },
    }
    it.each(Object.keys(NO_ONE_SOURCE))('is refused before DingTalk is asked when %s', async (what) => {
      const app = `app-${uid()}`
      const at = await NO_ONE_SOURCE[what](app)
      const { who } = await known([at.orgId], undefined, at)
      setting({ DINGTALK_CLIENT_ID: app })
      enterprise(at.tenantKey)
      const asked = exchanges
      await refused(() => login(surface, who), NO_SOURCE)
      expect(exchanges).toBe(asked)
    })

    it('is refused when the binding of the enterprise ends while DingTalk answers', async () => {
      const app = `app-${uid()}`
      const closing = await people.org()
      const at = await connect(closing, app)
      const { who } = await known([closing], undefined, at)
      setting({ DINGTALK_CLIENT_ID: app })
      enterprise(at.tenantKey)
      expect((await login(surface, who)).status).toBe(200)
      meanwhile = () => people.q(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [closing])
      await refused(() => login(surface, who), NO_SOURCE)
    })

    it.each([
      ['the membership', `UPDATE user_orgs SET is_active = false WHERE user_id = NEW.local_user_id`, NO_ACCOUNT],
      ['the binding of the enterprise', `UPDATE orgs SET status = 'suspended' WHERE org_id = (SELECT org_id FROM user_orgs WHERE user_id = NEW.local_user_id)`, NO_SOURCE],
    ])('opens no session when %s ends after the person was found', async (_what, statement, body) => {
      const app = `app-${uid()}`
      const ending = await people.org()
      const at = await connect(ending, app)
      const { who, user } = await known([ending], undefined, at)
      setting({ DINGTALK_CLIENT_ID: app })
      enterprise(at.tenantKey)
      // It ends together with the first thing the sign-in writes, so it is over when the session is made.
      await people.q(`CREATE FUNCTION public.test_ends() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${statement}; RETURN NULL; END $$`)
      await people.q(`CREATE TRIGGER test_ends AFTER UPDATE ON user_external_identities FOR EACH ROW WHEN (NEW.local_user_id = '${user.id}') EXECUTE FUNCTION public.test_ends()`)
      try {
        const answer = await login(surface, who)
        expect([answer.status, answer.body]).toEqual([403, body])
      } finally {
        await people.q('DROP TRIGGER test_ends ON user_external_identities')
        await people.q('DROP FUNCTION public.test_ends()')
      }
      expect(await people.q('SELECT 1 FROM user_sessions WHERE user_id = $1', [user.id])).toEqual([])
      expect(await people.q('SELECT last_login_at FROM users WHERE id = $1', [user.id])).toEqual([{ last_login_at: null }])
    })

    it('does not store the identity again when somebody removes it after the person was found', async () => {
      const { who, user } = await known()
      const connections = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
      const removing = await connections.connect()
      try {
        await removing.query('BEGIN')
        await removing.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [user.id])
        const signingIn = login(surface, who)
        const waits = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
        for (const until = Date.now() + 4_000; (await connections.query(waits)).rowCount === 0;) {
          if (Date.now() > until) throw new Error('the sign-in did not wait for the account')
          await new Promise((done) => setTimeout(done, 20))
        }
        await removing.query('DELETE FROM user_external_identities WHERE local_user_id = $1', [user.id])
        await removing.query('COMMIT')
        const answer = await signingIn
        expect([answer.status, answer.body]).toEqual([403, NO_ACCOUNT])
      } finally {
        await removing.query('ROLLBACK').catch(() => undefined)
        removing.release()
        await connections.end()
      }
      expect(await people.q('SELECT 1 FROM user_external_identities WHERE local_user_id = $1', [user.id])).toEqual([])
      expect(await people.q('SELECT 1 FROM user_sessions WHERE user_id = $1', [user.id])).toEqual([])
    })
  })

  it('the application an organization selected for the web opens sessions of that organization only', async () => {
    const at = await connect(other, `web-${uid()}`)
    const [{ app_key: app }] = await people.q(`SELECT config->>'appKey' AS app_key FROM directory_integrations WHERE id = $1`, [at.integrationId])
    await people.q(
      `INSERT INTO directory_web_login (integration_id, org_id, corp_id, app_key, redirect_uri, updated_by) VALUES ($1, $2, $3, $4, $5, 'test')`,
      [at.integrationId, other, at.tenantKey, app, CALLBACK])
    const revision = (await (await import('../../src/auth/directory-web-login')).readDirectoryWebLogin())!.revision
    const web = async (who: DirectoryMember, named?: Named) => login('web', who, named, await oauth.generateState({ intent: 'login', webLoginRevision: revision }))

    const { who, user } = await known([other, org], undefined, at)
    await people.grant(user.id, true)
    const answer = await web(who, { body: { tenantId: org } })
    expect([answer.status, orgOf(answer)]).toEqual([200, other])
    const visitor = await known([org], undefined, at)
    await people.grant(visitor.user.id, true)
    await refused(() => web(visitor.who), NO_ACCOUNT)
  })

  describe('the activation of a waiting account by a sign-in', () => {
    async function admitted(at: SeededDirectorySource): Promise<{ who: DirectoryMember; userId: string }> {
      const who = member('waiting')
      const account = await people.account(at, who)
      process.env.DIRECTORY_PENDING_ACTIVATION_ENABLED = 'true'
      try {
        const answer = await request(server.url()).post(`/api/admin/directory/accounts/${account.id}/admit-user`).set('x-org', at.orgId).send({ name: who.name, email: who.email })
        expect(answer.status, JSON.stringify(answer.body)).toBe(200)
      } finally {
        delete process.env.DIRECTORY_PENDING_ACTIVATION_ENABLED
      }
      return { who, userId: String((await people.linkOf(account.id))?.local_user_id) }
    }
    const activate = async (who: DirectoryMember, userId: string, named?: Named) =>
      login('web', who, named, await oauth.generateState({ intent: 'activate', activateUserId: userId, activateAdminUserId: DIRECTORY_ADMIN }))

    it('opens a session of the organization of the enterprise, whatever the request names', async () => {
      setting({ DINGTALK_CORP_ID: source.tenantKey })
      const { who, userId } = await admitted(source)
      const answer = await activate(who, userId, { body: { tenantId: other } })
      expect([answer.status, answer.body.data?.user.id, orgOf(answer)]).toEqual([200, userId, org])
      expect([await people.homeOf(userId), await people.orgsOf(userId)]).toEqual([org, [org]])
      // The owner claimed the account themselves, so it may now be signed in to.
      expect(await people.q(`SELECT enabled FROM user_external_auth_grants WHERE provider = 'dingtalk' AND local_user_id = $1`, [userId])).toEqual([{ enabled: true }])
      const again = await login('web', who, { headers: { 'x-tenant-id': other } })
      expect([again.status, orgOf(again)]).toEqual([200, org])
    })

    it('is refused for somebody at home in another organization, and they go on waiting', async () => {
      setting({ DINGTALK_CORP_ID: source.tenantKey })
      const { who, userId } = await admitted(source)
      await people.q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, other])
      await refused(() => activate(who, userId), NO_ACCOUNT)
    })

    it('is refused when their membership ends before the session is written, and they go on waiting', async () => {
      setting({ DINGTALK_CORP_ID: source.tenantKey })
      const { who, userId } = await admitted(source)
      // The membership the activation writes ends at once, as when somebody else ends it in that moment.
      await people.q(`CREATE FUNCTION end_membership_at_once() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN UPDATE user_orgs SET is_active = false WHERE user_id = NEW.user_id AND org_id = NEW.org_id; RETURN NULL; END $$`)
      try {
        await people.q(`CREATE TRIGGER end_membership_at_once AFTER INSERT OR UPDATE OF is_active ON user_orgs
          FOR EACH ROW WHEN (NEW.is_active AND NEW.user_id = '${userId}') EXECUTE FUNCTION end_membership_at_once()`)
        await refused(() => activate(who, userId), NO_ACCOUNT)
      } finally {
        await people.q('DROP TRIGGER IF EXISTS end_membership_at_once ON user_orgs')
        await people.q('DROP FUNCTION end_membership_at_once()')
      }
      expect(await people.q('SELECT activation_status FROM users WHERE id = $1', [userId])).toEqual([{ activation_status: 'pending_activation' }])
      expect(await people.q('SELECT count(*)::int AS n FROM user_sessions WHERE user_id = $1', [userId])).toEqual([{ n: 0 }])
      // Nothing else stood in the way.
      expect((await activate(who, userId)).status).toBe(200)
    })

    it('is refused when the enterprise is not in force', async () => {
      const suspended = await people.org()
      const at = await connect(suspended, `app-${uid()}`)
      const { who, userId } = await admitted(at)
      const [{ app_key: app }] = await people.q(`SELECT config->>'appKey' AS app_key FROM directory_integrations WHERE id = $1`, [at.integrationId])
      setting({ DINGTALK_CLIENT_ID: String(app), DINGTALK_CORP_ID: at.tenantKey })
      await people.q(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [suspended])
      await refused(() => activate(who, userId), NO_SOURCE)
    })
  })

  it('nobody stores an identity for an existing account by the function behind the closed self-service', async () => {
    setting({ DINGTALK_CORP_ID: source.tenantKey })
    const [who, user] = [member('own'), await people.person([org])]
    const before = await everything()
    const dtUser = { openId: who.openId, unionId: who.unionId, nick: who.name }
    await expect(oauth.bindDingTalkIdentityToUser({ localUserId: user.id, dtUser, enableGrant: true })).rejects.toMatchObject({ statusCode: 403 })
    expect(await everything()).toBe(before)
  })

  /** The three records of the permission to sign in, on both ways in, for a person whose identity is stored. */
  describe.each(['web', 'container'] as const)('%s: the record of the permission to sign in', (surface) => {
    const RECORDS = { 'no record': null, 'switched off': false, 'switched on': true } as const
    const DISABLED = { success: false, error: 'DingTalk login is disabled for this user', code: 'grant_disabled' }
    const REQUIRED = { success: false, error: 'DingTalk login is not enabled for this user', code: 'grant_required' }
    /** One organization with the switch left at its default; several organizations with the switch they require. */
    const DEPLOYMENTS = {
      'one organization, the switch at its default': { strict: false, required: undefined, answers: { 'no record': null, 'switched off': DISABLED, 'switched on': null } },
      'several organizations, the switch on': { strict: true, required: 'true', answers: { 'no record': REQUIRED, 'switched off': REQUIRED, 'switched on': null } },
    } as const
    const CASES = (Object.keys(DEPLOYMENTS) as Array<keyof typeof DEPLOYMENTS>).flatMap((deployment) =>
      (Object.keys(RECORDS) as Array<keyof typeof RECORDS>).map((record) => [deployment, record] as const))

    it.each(CASES)('%s, %s', async (deployment, record) => {
      const { strict, required, answers } = DEPLOYMENTS[deployment]
      mode.strict = strict
      setting({ DINGTALK_AUTH_REQUIRE_GRANT: required })
      const { who, user } = await known()
      if (RECORDS[record] !== null) await people.grant(user.id, RECORDS[record])
      const records = () => people.q('SELECT enabled, granted_by, created_at, updated_at FROM user_external_auth_grants WHERE local_user_id = $1', [user.id])
      const sessions = () => people.q('SELECT count(*)::int AS n FROM user_sessions WHERE user_id = $1', [user.id])
      const before = await records()
      expect(before.map((row) => row.enabled)).toEqual(RECORDS[record] === null ? [] : [RECORDS[record]])
      const refusal = answers[record]
      if (refusal) {
        await refused(() => login(surface, who), refusal)
        expect(await sessions()).toEqual([{ n: 0 }])
      } else {
        const answer = await login(surface, who)
        expect([answer.status, answer.body.data?.user.id]).toEqual([200, user.id])
        expect(await sessions()).toEqual([{ n: 1 }])
      }
      // A sign-in writes no record for a person who is known, and changes nothing of the one there is: not whether it is
      // on, not who gave it, not when.
      expect(await records()).toEqual(before)
    })
  })

  describe('compatibility mode is as before', () => {
    beforeEach(() => { mode.strict = false })

    it.each(['web', 'container'] as const)('%s: whom strict mode does not find signs in, in the organization the request names', async (surface) => {
      const texts: string[] = []
      const query = pg.Client.prototype.query as (...args: unknown[]) => unknown
      const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function recorded(this: unknown, ...args: unknown[]) {
        texts.push(typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: string } | undefined)?.text))
        return query.apply(this, args)
      } as never)
      try {
        const visitor = await known([other, org])
        const old = member('old')
        const oldUser = await people.person([org])
        await stored(oldUser.id, { key: old.unionId, corp: null, open: old.openId, union: old.unionId })
        const mailed = member('mailed')
        const mailedUser = await people.person([org], { email: mailed.email })
        setting({ DINGTALK_AUTH_AUTO_LINK_EMAIL: '1' })
        texts.length = 0
        for (const [who, userId, named, expected] of [
          [visitor.who, visitor.user.id, other, other], [visitor.who, visitor.user.id, org, org],
          [old, oldUser.id, org, org], [mailed, mailedUser.id, undefined, org],
        ] as const) {
          const answer = await login(surface, who, named ? { body: { tenantId: named } } : {})
          expect([answer.status, answer.body.data?.user.id, orgOf(answer)]).toEqual([200, userId, expected])
        }
      } finally {
        spy.mockRestore()
      }
      expect(texts.length).toBeGreaterThan(20)
      expect(texts.filter((text) => /org_directory_sources|\borgs\b/.test(text))).toEqual([])
    })

    it.each(['web', 'container'] as const)('%s: an application without a connection still signs people in', async (surface) => {
      const { who, user } = await known([org], undefined, { ...source, tenantKey: `corp-${randomUUID()}` })
      setting({ DINGTALK_CLIENT_ID: `app-${uid()}` })
      const answer = await login(surface, who)
      expect([answer.status, answer.body.data?.user.id]).toEqual([200, user.id])
    })
  })
})
