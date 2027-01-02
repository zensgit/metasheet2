/**
 * Strict mode, on real tables: what an administrator does that gives an account a new way to sign in (a link that stores an
 * identity, a permission that is switched on) takes effect with a confirmation of the account's owner, once, and without a
 * valid one it is refused in one and the same way and writes nothing.
 *
 * The owner confirms through the verify route behind the real session gate, with a password they set themselves; the changes
 * go through the administration routes. DingTalk's client is replaced, so no request leaves the machine. The switch for
 * confirmations is on in this process only. The last block asks in compatibility mode.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import express from 'express'
import { Client, Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createDirectoryPeople, member, uid, type DirectoryAccount, type DirectoryPeople, type Person,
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
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('identity-credential-change-confirmation.db.test.ts requires DATABASE_URL')
const suite = baseUrl ? describe : describe.skip

const OWN_PASSWORD = 'Set-By-Owner-1'
const GIVEN_PASSWORD = 'Set-By-Admin-1'
const REFUSED = 'LOGIN_IDENTITY_CONFIRMATION_REQUIRED'
type Purpose = 'external_identity_bind' | 'external_identity_unbind' | 'login_grant_enable' | 'login_grant_disable'
type Answer = { status: number; body: { ok?: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } } }
interface Owner extends Person { token: string }
/** The whole body of a refusal of the verification route. */
const refusalOf = (code: string, details?: object) =>
  ({ ok: false, error: { code, message: 'Security action refused', ...(details ? { details } : {}) } })

suite('a new way to sign in is confirmed by the owner of the account (real tables, strict mode)', () => {
  const server = usePinnedServer()
  let people: DirectoryPeople
  let org: string
  let other: string
  let source: SeededDirectorySource
  let createToken: (user: never, options: { sid: string }) => string
  let hashSecret: (secret: string) => string

  const send = (method: 'post' | 'patch', path: string, body?: object) =>
    request(server.url())[method](`/api/admin${path}`).set('x-org', org).send(body)
  const link = (account: DirectoryAccount, who: Person, extra: object = {}) =>
    send('post', `/directory/accounts/${account.id}/bind`, { localUserRef: who.id, ...extra })
  const linkMany = (bindings: object[]) => send('post', '/directory/accounts/batch-bind', { bindings })
  const permit = (who: Person, enabled: boolean, extra: object = {}) => send('patch', `/users/${who.id}/dingtalk-grant`, { enabled, ...extra })
  const permitMany = (who: Person[], enabled: boolean, extra: object = {}) =>
    send('post', '/users/dingtalk-grants/bulk', { userIds: who.map((person) => person.id), enabled, ...extra })
  const unlink = (account: DirectoryAccount) => send('post', `/directory/accounts/${account.id}/unbind`, { disableDingTalkGrant: true })

  const identityOf = async (who: Person) =>
    (await people.q(`SELECT * FROM user_external_identities WHERE provider = 'dingtalk' AND local_user_id = $1`, [who.id]))[0]
  const permissionOf = async (who: Person): Promise<unknown> =>
    (await people.q(`SELECT enabled FROM user_external_auth_grants WHERE provider = 'dingtalk' AND local_user_id = $1`, [who.id]))[0]?.enabled
  const confirmations = () => people.q('SELECT id, status, consumed_action_ref FROM security_action_challenges ORDER BY id')
  const stateOf = async (proof: string): Promise<unknown> =>
    (await people.q('SELECT status FROM security_action_challenges WHERE id = $1', [proof.split('.')[1]]))[0]?.status

  async function setsPassword(userId: string, password = OWN_PASSWORD): Promise<void> {
    await people.q('UPDATE users SET password_hash = $2, local_password_set = true, must_change_password = false WHERE id = $1', [userId, bcrypt.hashSync(password, 4)])
    await people.q(
      `INSERT INTO user_local_credential_establishments (user_id, credential_version, kind, source_session_id)
       SELECT id, local_credential_version, 'self_password_change', 'test' FROM users WHERE id = $1`, [userId])
  }
  async function session(userId: string, orgId: string): Promise<string> {
    const sid = randomUUID()
    await people.q(`INSERT INTO user_sessions (id, user_id, issued_at, expires_at, last_seen_at) VALUES ($1, $2, now(), now() + interval '1 hour', now())`, [sid, userId])
    return createToken({ id: userId, email: null, role: 'user', tenantId: orgId } as never, { sid })
  }
  /** A member who set their password themselves and is signed in with it. */
  async function owner(orgs: readonly string[] = [org]): Promise<Owner> {
    const who = await people.person(orgs)
    await setsPassword(who.id)
    return { ...who, token: await session(who.id, orgs[0]) }
  }

  const verify = (token: string, body: object) => request(server.url()).post('/api/auth/security-actions/verify')
    .set('authorization', `Bearer ${token}`).send({ method: 'local_password', password: OWN_PASSWORD, ...body })
  const asks = (account: DirectoryAccount, purpose: Purpose = 'external_identity_bind', at = source) =>
    ({ purpose, connectionId: at.integrationId, directoryAccountId: account.id })
  async function confirms(who: Owner, account: DirectoryAccount, purpose: Purpose = 'external_identity_bind'): Promise<string> {
    const answer = await verify(who.token, asks(account, purpose))
    expect([answer.status, answer.body.error?.code]).toEqual([200, undefined])
    return answer.body.data.proof as string
  }
  /** The stored confirmation made again with other contents and a secret of its own; the first one no longer counts. */
  async function remade(proof: string, changes: Record<string, unknown>): Promise<string> {
    const [row] = await people.q(
      `UPDATE security_action_challenges SET status = 'superseded', superseded_at = clock_timestamp() WHERE id = $1 RETURNING *`, [proof.split('.')[1]])
    const [id, secret] = [randomUUID(), randomBytes(32).toString('base64url')]
    const made: Record<string, unknown> = { ...row, id, status: 'issued', superseded_at: null, proof_hash: hashSecret(secret), ...changes }
    const columns = Object.keys(made)
    await people.q(`INSERT INTO security_action_challenges (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(made))
    return `sap1.${id}.${secret}`
  }
  /** The times of a confirmation made so many milliseconds ago; it holds for five minutes. */
  const madeAgo = (ms: number) => {
    const at = Date.now() - ms
    return { created_at: new Date(at), expires_at: new Date(at + 300_000) }
  }

  /** Refused as ever: the status and the code, no word about the confirmation, nothing written, no confirmation used up. */
  async function refused(run: () => PromiseLike<Answer>, status = 409, code = REFUSED): Promise<Answer['body']> {
    const before = [await people.written(), await confirmations()]
    const answer = await run()
    expect([answer.status, answer.body.error?.code]).toEqual([status, code])
    expect([await people.written(), await confirmations()]).toEqual(before)
    return answer.body
  }

  beforeAll(async () => {
    people = await createDirectoryPeople(baseUrl!, 'credentialconfirmation')
    Object.assign(process.env, {
      SECURITY_ACTION_PROOF_ENABLED: 'true', AUTH_LOGIN_MAX_ATTEMPTS: '1000',
      DINGTALK_CLIENT_ID: 'confirmation-app', DINGTALK_CLIENT_SECRET: 'fixture-app-value', DINGTALK_REDIRECT_URI: 'https://app.test/login/dingtalk/callback',
    })
    ;[org, other] = [await people.org(), await people.org()]
    source = await people.connection(org)
    const [{ adminDirectoryRouter }, { adminUsersRouter }, { authRouter }, { securityActionsRouter }, { isWhitelisted, jwtAuthMiddleware }, { authService }, proofs] = [
      await import('../../src/routes/admin-directory'), await import('../../src/routes/admin-users'), await import('../../src/routes/auth'),
      await import('../../src/routes/security-actions'), await import('../../src/auth/jwt-middleware'), await import('../../src/auth/AuthService'),
      await import('../../src/auth/security-action-proof'),
    ]
    createToken = (user, options) => authService.createToken(user, options)
    hashSecret = proofs.hashProofSecret
    const app = express()
    app.use((req, res, next) => (req.path.startsWith('/api/auth/') && !isWhitelisted(req.path) ? jwtAuthMiddleware(req, res, next) : next()))
    app.use('/api/auth/security-actions', express.json(), securityActionsRouter()!)
    app.use('/api/auth', express.json(), authRouter)
    app.use(people.app((use) => {
      use('/api/admin/directory', adminDirectoryRouter())
      use('/', adminUsersRouter())
    }))
    server.setApp(app)
  }, 300_000)

  afterAll(async () => {
    for (const key of ['SECURITY_ACTION_PROOF_ENABLED', 'AUTH_LOGIN_MAX_ATTEMPTS', 'DINGTALK_CLIENT_ID', 'DINGTALK_CLIENT_SECRET', 'DINGTALK_REDIRECT_URI']) delete process.env[key]
    await (await import('../../src/integration/db/connection-pool')).poolManager.close()
    await people?.close()
  }, 60_000)

  /**
   * The four requests that can give an account a way to sign in, each with a person who does not have it yet. A link asks
   * for a first identity here; the permission is that of somebody whose identity is stored and linked, and it is off.
   */
  interface Change {
    purpose: Purpose
    ready: () => Promise<{ who: Owner; account: DirectoryAccount }>
    run: (at: { who: Owner; account: DirectoryAccount }, proof?: unknown) => PromiseLike<Answer>
  }
  const newcomer = async () => ({ who: await owner(), account: await people.account(source) })
  async function switchedOff(): Promise<{ who: Owner; account: DirectoryAccount }> {
    const at = await newcomer()
    await people.identity(at.who.id, at.account)
    await people.link(at.account.id, at.who.id)
    await people.grant(at.who.id, false)
    return at
  }
  const given = (proof: unknown, name = 'proof') => proof === undefined ? {} : { [name]: proof }
  const CHANGES: Record<string, Change> = {
    'a link': { purpose: 'external_identity_bind', ready: newcomer, run: ({ who, account }, proof) => link(account, who, given(proof)) },
    'a link in a batch': {
      purpose: 'external_identity_bind', ready: newcomer,
      run: ({ who, account }, proof) => linkMany([{ accountId: account.id, localUserRef: who.id, ...given(proof) }]),
    },
    'the permission': { purpose: 'login_grant_enable', ready: switchedOff, run: ({ who }, proof) => permit(who, true, given(proof)) },
    'the permission of several': {
      purpose: 'login_grant_enable', ready: switchedOff,
      run: ({ who }, proof) => permitMany([who], true, given(proof === undefined ? undefined : { [who.id]: proof }, 'proofs')),
    },
  }

  describe.each(Object.keys(CHANGES))('%s', (kind) => {
    const { purpose, ready, run } = CHANGES[kind]

    it('takes effect with the confirmation of the owner, and that confirmation once', async () => {
      const at = await ready()
      await refused(() => run(at))
      const proof = await confirms(at.who, at.account, purpose)
      const answer = await run(at, proof)
      expect([answer.status, answer.body.error?.code]).toEqual([200, undefined])
      expect(await identityOf(at.who)).toMatchObject({
        corp_id: at.account.corpId, provider_union_id: at.account.unionId, provider_open_id: at.account.openId,
        external_key: `${at.account.corpId}:${at.account.openId}`,
      })
      expect(await people.linkOf(at.account.id)).toMatchObject({ local_user_id: at.who.id, link_status: 'linked' })
      expect([await permissionOf(at.who), await stateOf(proof)]).toEqual([true, 'consumed'])
      expect(JSON.stringify(answer.body)).not.toContain(proof)

      expect((await permit(at.who, false)).status).toBe(200)
      await refused(() => run(at, proof))
    })

    /** What stands in the place of a confirmation; every one is answered like none at all. */
    const NOT_VALID: Record<string, (at: { who: Owner; account: DirectoryAccount }) => Promise<unknown>> = {
      'a value that is not a text': async () => ({ proof: true }),
      'an empty text': async () => '',
      'a text of another form': async () => 'confirmed',
      'one that was never made': async () => `sap1.${randomUUID()}.${randomBytes(32).toString('base64url')}`,
      'only its id': async ({ who, account }) => (await confirms(who, account, purpose)).split('.')[1],
      'its id with another secret': async ({ who, account }) =>
        `${(await confirms(who, account, purpose)).split('.').slice(0, 2).join('.')}.${randomBytes(32).toString('base64url')}`,
      'that of another member for the same directory account': async ({ who, account }) => {
        const proof = await confirms(who, account, purpose)
        const [mine] = await people.q('SELECT target_kind, target_witness FROM security_action_challenges WHERE id = $1', [proof.split('.')[1]])
        const [someone, theirs] = [await owner(), await people.account(source)]
        await people.identity(someone.id, theirs)
        await people.link(theirs.id, someone.id)
        return remade(await confirms(someone, theirs, purpose), mine)
      },
      'one for another directory account': async ({ who }) => {
        const elsewhere = await people.account(source)
        const [row] = await people.q('SELECT count(*)::int AS n FROM user_external_identities WHERE local_user_id = $1', [who.id])
        if (row.n === 0) return confirms(who, elsewhere, purpose)
        // The permission is only confirmed for the account whose identity is stored: another one is made by hand.
        const someone = await owner()
        await people.identity(someone.id, elsewhere)
        await people.link(elsewhere.id, someone.id)
        return remade(await confirms(someone, elsewhere, purpose), { user_id: who.id })
      },
      'one for something else': async ({ who, account }) => remade(await confirms(who, account, purpose), {
        purpose: purpose === 'external_identity_bind' ? 'login_grant_enable' : 'external_identity_bind',
      }),
      'one for another connection': async ({ who, account }) =>
        remade(await confirms(who, account, purpose), { connection_id: (await people.connection(org)).integrationId }),
      'one made in another organization': async ({ who, account }) => remade(await confirms(who, account, purpose), { org_id: other }),
      'one that has expired': async ({ who, account }) => remade(await confirms(who, account, purpose), madeAgo(400_000)),
      'one that is used up': async ({ who, account }) => {
        const proof = await confirms(who, account, purpose)
        await people.q(`UPDATE security_action_challenges SET status = 'consumed', consumed_at = clock_timestamp(), consumed_action_ref = 'test' WHERE id = $1`, [proof.split('.')[1]])
        return proof
      },
      'one that a later one replaced': async ({ who, account }) => {
        const proof = await confirms(who, account, purpose)
        await confirms(who, account, purpose)
        return proof
      },
      'one bound to the browser it was made in': async ({ who, account }) =>
        (await verify(who.token, { ...asks(account, purpose), clientBindingDigest: 'a'.repeat(64) })).body.data.proof,
      'one of a session that has ended': async ({ who, account }) => {
        const proof = await confirms(who, account, purpose)
        await people.q('UPDATE user_sessions SET revoked_at = clock_timestamp() WHERE user_id = $1', [who.id])
        return proof
      },
      'one from before all sessions were ended': async ({ who, account }) => {
        const proof = await remade(await confirms(who, account, purpose), madeAgo(60_000))
        await people.q(`INSERT INTO user_session_revocations (user_id, revoked_after, updated_at) VALUES ($1, now() - interval '30 seconds', now())`, [who.id])
        return proof
      },
      'one from before an administrator set another password': async ({ who, account }) => {
        const proof = await confirms(who, account, purpose)
        await people.q('UPDATE users SET password_hash = $2 WHERE id = $1', [who.id, bcrypt.hashSync(GIVEN_PASSWORD, 4)])
        return proof
      },
      'one from before the access of the person changed': async ({ who, account }) => {
        const proof = await confirms(who, account, purpose)
        await people.q('UPDATE users SET access_generation = access_generation + 1 WHERE id = $1', [who.id])
        return proof
      },
      'one from before the directory account became somebody else': async ({ who, account }) => {
        const [proof, someone] = [await confirms(who, account, purpose), member('someone')]
        await people.q('UPDATE directory_accounts SET union_id = $2, open_id = $3 WHERE id = $1', [account.id, someone.unionId, someone.openId])
        // For the permission the stored identity follows, so that it is still that of the directory account.
        await people.q(`UPDATE user_external_identities SET provider_union_id = $2, provider_open_id = $3, external_key = $4 WHERE local_user_id = $1`,
          [who.id, someone.unionId, someone.openId, `${account.corpId}:${someone.openId}`])
        return proof
      },
    }
    it.each(Object.keys(NOT_VALID))('is refused with %s', async (what) => {
      const at = await ready()
      const without = await refused(() => run(at))
      const value = await NOT_VALID[what](at)
      expect(await refused(() => run(at, value))).toEqual(without)
    })

    it('is refused while confirmations are switched off, with a valid one too', async () => {
      const at = await ready()
      const proof = await confirms(at.who, at.account, purpose)
      delete process.env.SECURITY_ACTION_PROOF_ENABLED
      try {
        await refused(() => run(at, proof))
      } finally {
        process.env.SECURITY_ACTION_PROOF_ENABLED = 'true'
      }
      expect((await run(at, proof)).status).toBe(200)
    })

    it('is done once when two requests bring the same confirmation at once', async () => {
      const at = await ready()
      const proof = await confirms(at.who, at.account, purpose)
      const watch = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
      const holder = await watch.connect()
      const waiting = async (n: number) => {
        for (const until = Date.now() + 4_000; Date.now() < until;) {
          const { rows } = await watch.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)
          if (rows[0].n >= n) return
          await new Promise((done) => setTimeout(done, 20))
        }
        throw new Error('the requests did not wait for the account')
      }
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [at.who.id])
        const first = Promise.resolve(run(at, proof))
        await waiting(1)
        const second = Promise.resolve(run(at, proof))
        await waiting(2)
        await holder.query('COMMIT')
        const answers = await Promise.all([first, second])
        expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409])
        expect(answers.find((answer) => answer.status === 409)!.body.error?.code).toBe(REFUSED)
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined)
        holder.release()
        await watch.end()
      }
      expect([await permissionOf(at.who), await stateOf(proof)]).toEqual([true, 'consumed'])
    }, 30_000)

    it('locks the account, then what it writes, then the session, then the confirmation', async () => {
      const at = await ready()
      const proof = await confirms(at.who, at.account, purpose)
      const queries = vi.spyOn(Client.prototype, 'query')
      let statements: string[]
      try {
        expect((await run(at, proof)).status).toBe(200)
        statements = (queries.mock.calls as unknown[][]).map(([sent]) => typeof sent === 'string' ? sent : String((sent as { text?: string }).text))
      } finally {
        queries.mockRestore()
      }
      // The first statement that locks rows of each table. One that names the rows it locks counts for the tables it names.
      const order = ['users', 'directory_account_links', 'user_external_identities', 'user_external_auth_grants', 'user_sessions', 'security_action_challenges']
        .map((table) => statements.findIndex((text) => new RegExp(`\\b${table}\\b[^;]*\\bFOR (?:UPDATE|SHARE|KEY SHARE OF l, a, e)\\s*$`).test(text)))
      expect(order).not.toContain(-1)
      expect(order).toEqual([...order].sort((a, b) => a - b))
    })

    it('fails without writing anything when the confirmation cannot be read, and that is no refusal', async () => {
      const at = await ready()
      const proof = await confirms(at.who, at.account, purpose)
      const before = await people.written()
      await people.q('ALTER TABLE security_action_challenges RENAME TO security_action_challenges_away')
      let answer: Answer
      try {
        answer = await run(at, proof)
      } finally {
        await people.q('ALTER TABLE security_action_challenges_away RENAME TO security_action_challenges')
      }
      expect([answer.status, answer.body.error?.code === REFUSED]).toEqual([500, false])
      expect([await people.written(), await stateOf(proof)]).toEqual([before, 'issued'])
    })

    it('leaves no trace of the confirmation in what is recorded', async () => {
      const at = await ready()
      const proof = await confirms(at.who, at.account, purpose)
      const { Logger } = await import('../../src/core/logger')
      const said: unknown[] = []
      const spies = (['debug', 'info', 'warn', 'error', 'logWithoutRequestContext'] as const).map((level) =>
        vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
          said.push(args.map((arg) => arg instanceof Error ? [arg.message, arg.stack] : arg))
        }))
      try {
        await refused(() => run(at, `${proof.slice(0, -4)}AAAA`))
        expect((await run(at, proof)).status).toBe(200)
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
      const [{ n }] = await people.q('SELECT count(*)::int AS n FROM audit_logs')
      expect(n).toBeGreaterThan(0)
      const recorded = JSON.stringify([await people.q('SELECT * FROM audit_logs'), said])
      const secret = proof.split('.')[2]
      expect([recorded.includes('sap1.'), recorded.includes(secret), recorded.includes(secret.slice(0, 20))]).toEqual([false, false, false])
    })
  })

  describe('a link', () => {
    it('replaces the stored identity of another enterprise with the one that was confirmed', async () => {
      const [who, account] = [await owner(), await people.account(source)]
      await people.identity(who.id, { ...member('former'), corpId: `corp-${uid()}` })
      await people.grant(who.id, true)
      await refused(() => link(account, who))
      expect((await link(account, who, { proof: await confirms(who, account) })).status).toBe(200)
      expect(await people.q('SELECT corp_id, provider_union_id FROM user_external_identities WHERE local_user_id = $1', [who.id]))
        .toEqual([{ corp_id: account.corpId, provider_union_id: account.unionId }])
    })

    it('needs the confirmation for a first identity also when no permission is asked for, and then gives none', async () => {
      const [who, account] = [await owner(), await people.account(source)]
      await refused(() => link(account, who, { enableDingTalkGrant: false }))
      expect((await link(account, who, { enableDingTalkGrant: false, proof: await confirms(who, account) })).status).toBe(200)
      expect([(await identityOf(who))?.provider_union_id, await permissionOf(who)]).toEqual([account.unionId, undefined])
    })

    it('switches the permission on again with a confirmation, and leaves the identity as it is', async () => {
      for (const granted of [false, null]) {
        const [who, account] = [await owner(), await people.account(source)]
        await people.identity(who.id, account)
        if (granted !== null) await people.grant(who.id, granted)
        const stored = async () => {
          const { external_key, corp_id, provider_union_id, provider_open_id } = await identityOf(who)
          return { external_key, corp_id, provider_union_id, provider_open_id }
        }
        const before = await stored()
        await refused(() => link(account, who))
        expect((await link(account, who, { proof: await confirms(who, account) })).status).toBe(200)
        expect([await stored(), await permissionOf(who)]).toEqual([before, true])
      }
    })

    it('that is refused for another reason does not use the confirmation up', async () => {
      const [who, first, second] = [await owner(), await people.account(source), await people.account(source)]
      await people.link(first.id, who.id)
      const proof = await confirms(who, second)
      await refused(() => link(second, who, { proof }), 409, 'DIRECTORY_BIND_FAILED')
      expect(await stateOf(proof)).toBe('issued')
    })

    it('does not take a confirmation of the permission for the same directory account', async () => {
      const { who, account } = await switchedOff()
      await refused(() => link(account, who, { }))
      const proof = await confirms(who, account, 'login_grant_enable')
      await refused(() => link(account, who, { proof }))
      expect((await permit(who, true, { proof })).status).toBe(200)
    })

    it('in a batch is decided for each person by their own confirmation', async () => {
      const at = await Promise.all([1, 2, 3, 4].map(newcomer))
      const [confirmed, silent, borrowed, known] = at
      await people.identity(known.who.id, known.account)
      await people.grant(known.who.id, true)
      const stranger = await people.person([other])
      const foreign = await people.account(source)
      const proof = await confirms(confirmed.who, confirmed.account)
      const answer = await linkMany([
        { accountId: silent.account.id, localUserRef: silent.who.id },
        { accountId: borrowed.account.id, localUserRef: borrowed.who.id, proof },
        { accountId: confirmed.account.id, localUserRef: confirmed.who.id, proof },
        { accountId: known.account.id, localUserRef: known.who.id },
        { accountId: foreign.id, localUserRef: stranger.id, proof },
      ])
      expect(answer.status).toBe(200)
      expect(answer.body.data.items.map((item: { id: string }) => item.id)).toEqual([confirmed.account.id, known.account.id])
      const required = { code: REFUSED, error: expect.any(String) }
      expect(answer.body.data.failed).toEqual([
        { accountId: silent.account.id, ...required }, { accountId: borrowed.account.id, ...required },
        { accountId: foreign.id, code: 'PRINCIPAL_NOT_IN_ORG', error: expect.any(String) },
      ])
      expect([await identityOf(silent.who), await identityOf(borrowed.who)]).toEqual([undefined, undefined])
    })
  })

  describe('the platform administrator switches a permission', () => {
    // MO-H8: the permission is switched from the account's own organization; from another one the account is not there.
    it.each(['single', 'bulk'])('%s: works from the session organization of the account only, and uses the proof of the owner', async (kind) => {
      const { who, account } = await switchedOff()
      const proof = await confirms(who, account, 'login_grant_enable')
      const enable = () => kind === 'single'
        ? permit(who, true, { proof })
        : permitMany([who], true, { proofs: { [who.id]: proof } })
      const disable = () => kind === 'single' ? permit(who, false) : permitMany([who], false)
      const absent = kind === 'single' ? 'NOT_FOUND' : 'USERS_NOT_FOUND'
      await refused(() => enable().unset('x-org'), 403, 'SESSION_ORG_REQUIRED')
      await refused(() => enable().set('x-org', other), 404, absent)
      const enabled = await enable()
      expect([enabled.status, await permissionOf(who), await stateOf(proof)]).toEqual([200, true, 'consumed'])
      await refused(() => disable().unset('x-org'), 403, 'SESSION_ORG_REQUIRED')
      await refused(() => disable().set('x-org', other), 404, absent)
      const disabled = await disable()
      expect([disabled.status, await permissionOf(who)]).toEqual([200, false])
    })

    it('checks every proof sent for a batch even when nobody in it needs one', async () => {
      // Its permission is on already, so switching it on again asks for nothing.
      const { who } = await switchedOff()
      await people.q('UPDATE user_external_auth_grants SET enabled = true WHERE local_user_id = $1', [who.id])
      await refused(() => permit(who, true, { proof: 'incomplete' }))
      for (const proofs of ['incomplete', ['incomplete'], { other: 'incomplete' }, { [who.id]: 'incomplete' }]) {
        await refused(() => permitMany([who], true, { proofs }))
      }
      expect((await permitMany([who], true)).status).toBe(200)
      await refused(() => permitMany([who], true, { proofs: ['incomplete'] }))
      mode.strict = false
      try {
        expect((await permitMany([who], true, { proofs: ['incomplete'] }).unset('x-org')).status).toBe(200)
      } finally {
        mode.strict = true
      }
    })
  })

  describe('the permission of several', () => {
    it('is given to all of them or to nobody', async () => {
      const [one, two, on, waiting] = [await switchedOff(), await switchedOff(), await switchedOff(), await people.person([], { pending: true })]
      await people.q('UPDATE user_external_auth_grants SET enabled = true WHERE local_user_id = $1', [on.who.id])
      const waitingAccount = await people.account(source)
      await people.identity(waiting.id, waitingAccount)
      await people.link(waitingAccount.id, waiting.id)
      const everybody = [one.who, two.who, on.who]
      const [first, second] = [await confirms(one.who, one.account, 'login_grant_enable'), await confirms(two.who, two.account, 'login_grant_enable')]
      // One who waits for activation cannot confirm, and is not let through with the others.
      await refused(() => permitMany([...everybody, waiting], true, { proofs: { [one.who.id]: first, [two.who.id]: second } }))
      await refused(() => permitMany(everybody, true, { proofs: { [one.who.id]: first } }))
      await refused(() => permitMany(everybody, true, { proofs: { [one.who.id]: first, [two.who.id]: first } }))
      await refused(() => permitMany(everybody, true, { proofs: [first, second] }))
      expect((await permitMany(everybody, true, { proofs: { [one.who.id]: first, [two.who.id]: second } })).status).toBe(200)
      expect(await Promise.all(everybody.map(permissionOf))).toEqual([true, true, true])
      expect(await permissionOf(waiting)).toBeUndefined()
      expect([await stateOf(first), await stateOf(second)]).toEqual(['consumed', 'consumed'])
    })

    it('carries out fifty confirmations that one request brings', async () => {
      const many: Array<{ who: Owner; proof: string }> = []
      for (let made = 0; made < 50; made += 1) {
        const at = await switchedOff()
        many.push({ who: at.who, proof: await confirms(at.who, at.account, 'login_grant_enable') })
      }
      const answer = await permitMany(many.map(({ who }) => who), true, { proofs: Object.fromEntries(many.map(({ who, proof }) => [who.id, proof])) })
      expect(answer.status).toBe(200)
      expect(await Promise.all(many.map(({ who }) => permissionOf(who)))).toEqual(many.map(() => true))
      expect(await Promise.all(many.map(({ proof }) => stateOf(proof)))).toEqual(many.map(() => 'consumed'))
    }, 180_000)

    it('takes fifty confirmations in one request at most', async () => {
      const asking = (count: number) => {
        const nobody = Array.from({ length: count }, () => ({ id: randomUUID() }) as Person)
        return permitMany(nobody, true, { proofs: Object.fromEntries(nobody.map(({ id }) => [id, 'incomplete'])) })
      }
      await refused(() => asking(51), 400, 'CONFIRMATION_BATCH_TOO_LARGE')
      // Fifty are looked at: these name accounts nobody has.
      await refused(() => asking(50), 404, 'USERS_NOT_FOUND')
      mode.strict = false
      try {
        expect((await asking(51).unset('x-org')).body.error?.code).toBe('USERS_NOT_FOUND')
      } finally {
        mode.strict = true
      }
    })
  })

  it.each(['a link', 'the permission', 'the permission of several'])('%s that needs no confirmation takes effect without one, and one that is sent has to hold', async (kind) => {
    const { purpose, run } = CHANGES[kind]
    const at = await newcomer()
    await people.identity(at.who.id, at.account)
    await people.link(at.account.id, at.who.id)
    await people.grant(at.who.id, true)
    expect((await run(at)).status).toBe(200)
    await refused(() => run(at, 'confirmed'))
    const proof = await confirms(at.who, at.account, purpose)
    expect([(await run(at, proof)).status, await stateOf(proof)]).toEqual([200, 'consumed'])
  })

  describe('null is no confirmation', () => {
    it.each(Object.keys(CHANGES))('%s: refused where one is needed, and not looked at where none is', async (kind) => {
      const { ready, run } = CHANGES[kind]
      const needing = await ready()
      await refused(() => run(needing, null))
      const at = await newcomer()
      await people.identity(at.who.id, at.account)
      await people.link(at.account.id, at.who.id)
      await people.grant(at.who.id, true)
      const answer = await run(at, null)
      expect([answer.status, answer.body.error?.code, answer.body.data?.failed ?? []]).toEqual([200, undefined, []])
    })

    it('a batch of permissions takes null for the whole of its confirmations, and counts none that is null', async () => {
      const { who } = await switchedOff()
      await people.q('UPDATE user_external_auth_grants SET enabled = true WHERE local_user_id = $1', [who.id])
      const answer = await permitMany([who], true, { proofs: null })
      expect([answer.status, answer.body.error?.code]).toEqual([200, undefined])
      // One more than a request may bring, and none of them a confirmation: these name accounts nobody has.
      const nobody = Array.from({ length: 51 }, () => ({ id: randomUUID() }) as Person)
      await refused(() => permitMany(nobody, true, { proofs: Object.fromEntries(nobody.map(({ id }) => [id, null])) }), 404, 'USERS_NOT_FOUND')
    })
  })

  describe('what a confirmation has to stand for when it is used', () => {
    it.each(['single', 'bulk'])('%s: refused, and not used up, when no linked directory account is left for it to stand for', async (kind) => {
      const { who, account } = await switchedOff()
      const proof = await confirms(who, account, 'login_grant_enable')
      await people.q(`UPDATE directory_account_links SET link_status = 'pending' WHERE directory_account_id = $1`, [account.id])
      await refused(() => kind === 'single' ? permit(who, true, { proof }) : permitMany([who], true, { proofs: { [who.id]: proof } }))
      expect([await permissionOf(who), await stateOf(proof)]).toEqual([false, 'issued'])
    })

    /**
     * The same directory account, now of another enterprise: its connection, its account, the stored identity and the
     * source of the organization follow, past the rules that keep an enterprise from changing like that.
     */
    async function moveToAnotherEnterprise(at: SeededDirectorySource, account: DirectoryAccount, userId: string): Promise<DirectoryAccount> {
      const enterprise = `corp-${uid()}`
      const client = new Client({ connectionString: process.env.DATABASE_URL })
      await client.connect()
      try {
        await client.query('SET session_replication_role = replica')
        await client.query('UPDATE directory_integrations SET corp_id = $2 WHERE id = $1', [at.integrationId, enterprise])
        await client.query('UPDATE directory_accounts SET corp_id = $2 WHERE id = $1', [account.id, enterprise])
        await client.query(`UPDATE user_external_identities SET corp_id = $2, external_key = $2 || ':' || provider_open_id WHERE local_user_id = $1`, [userId, enterprise])
        await client.query(`UPDATE org_directory_sources SET tenant_key = lower($3) WHERE org_id = $1 AND tenant_key = lower($2)`, [org, at.tenantKey, enterprise])
      } finally {
        await client.end()
      }
      return { ...account, corpId: enterprise }
    }

    it.each(['a link', 'the permission'])('%s: a confirmation does not stand for the same directory account once it is of another enterprise', async (kind) => {
      const purpose: Purpose = kind === 'a link' ? 'external_identity_bind' : 'login_grant_enable'
      const at = await people.connection(org)
      const [who, account] = [await owner(), await people.account(at)]
      if (kind === 'the permission') {
        await people.identity(who.id, account)
        await people.link(account.id, who.id)
        await people.grant(who.id, false)
      }
      const confirm = async (): Promise<string> => {
        const answer = await verify(who.token, asks(account, purpose, at))
        expect([answer.status, answer.body.error?.code]).toEqual([200, undefined])
        return answer.body.data.proof as string
      }
      const change = (proof: string) => kind === 'a link' ? link(account, who, { proof }) : permit(who, true, { proof })
      const before = await confirm()
      await moveToAnotherEnterprise(at, account, who.id)
      await refused(() => change(before))
      expect(await stateOf(before)).toBe('issued')
      // Confirmed again, as the account now is, the change takes effect.
      const again = await confirm()
      const answer = await change(again)
      expect([answer.status, answer.body.error?.code]).toEqual([200, undefined])
      expect([await permissionOf(who), await stateOf(again)]).toEqual([true, 'consumed'])
    })
  })

  describe('a connection that is switched off', () => {
    const switchConnection = (at: SeededDirectorySource, status: 'active' | 'inactive') =>
      people.q('UPDATE directory_integrations SET status = $2, sync_enabled = $3 WHERE id = $1', [at.integrationId, status, status === 'active'])
    const recorded = async (): Promise<unknown> => (await people.q('SELECT count(*)::int AS n FROM audit_logs'))[0].n

    /** What a change needs, on a connection of its own, and the confirmation of it, made while the connection was on. */
    async function confirmedOn(kind: string) {
      const { purpose } = CHANGES[kind]
      const at = await people.connection(org)
      const [who, account] = [await owner(), await people.account(at)]
      if (purpose === 'login_grant_enable') {
        await people.identity(who.id, account)
        await people.link(account.id, who.id)
        await people.grant(who.id, false)
      }
      const confirm = () => verify(who.token, asks(account, purpose, at))
      const answer = await confirm()
      expect([answer.status, answer.body.error?.code]).toEqual([200, undefined])
      return { at, who, account, confirm, proof: answer.body.data.proof as string }
    }
    /** A link is refused before its confirmation is looked at; the permission is refused like one without a confirmation. */
    const REFUSAL: Record<string, string> = {
      'a link': 'DIRECTORY_BIND_FAILED', 'a link in a batch': 'DIRECTORY_BATCH_BIND_FAILED',
      'the permission': REFUSED, 'the permission of several': REFUSED,
    }

    it.each(['external_identity_bind', 'login_grant_enable'] as const)('no confirmation is made for it (%s)', async (purpose) => {
      const at = await people.connection(org)
      const [who, account] = [await owner(), await people.account(at)]
      await people.identity(who.id, account)
      await people.link(account.id, who.id)
      await switchConnection(at, 'inactive')
      const answer = await verify(who.token, asks(account, purpose, at))
      expect([answer.status, answer.body]).toEqual([403, refusalOf('SECURITY_ACTION_CONNECTION_NOT_PERMITTED')])
      expect(await people.q('SELECT 1 FROM security_action_challenges WHERE user_id = $1', [who.id])).toEqual([])
    })

    it.each(Object.keys(CHANGES))('%s: a confirmation made before is refused and kept, and holds once the connection is on again', async (kind) => {
      const { run } = CHANGES[kind]
      const made = await confirmedOn(kind)
      await switchConnection(made.at, 'inactive')
      const before = await recorded()
      await refused(() => run(made, made.proof), 409, REFUSAL[kind])
      expect([await recorded(), await stateOf(made.proof)]).toEqual([before, 'issued'])

      await switchConnection(made.at, 'active')
      const answer = await run(made, made.proof)
      expect([answer.status, answer.body.error?.code, answer.body.data?.failed ?? []]).toEqual([200, undefined, []])
      expect([await permissionOf(made.who), await stateOf(made.proof)]).toEqual([true, 'consumed'])
    })

    it.each(Object.keys(CHANGES))('%s: a confirmation that expired meanwhile does not hold once the connection is on again', async (kind) => {
      const { run } = CHANGES[kind]
      const made = await confirmedOn(kind)
      await switchConnection(made.at, 'inactive')
      const old = await remade(made.proof, madeAgo(400_000))
      await switchConnection(made.at, 'active')
      await refused(() => run(made, old))
    })

    it.each(Object.keys(CHANGES))('%s: waits for a switching off that is under way, and judges the connection after it', async (kind) => {
      const { run } = CHANGES[kind]
      const made = await confirmedOn(kind)
      const watch = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
      const holder = await watch.connect()
      let answer: Answer
      try {
        await holder.query('BEGIN')
        await holder.query(`UPDATE directory_integrations SET status = 'inactive', sync_enabled = false WHERE id = $1`, [made.at.integrationId])
        const running = Promise.resolve(run(made, made.proof))
        for (const until = Date.now() + 4_000; ;) {
          const { rows } = await watch.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)
          if (rows[0].n >= 1) break
          if (Date.now() > until) throw new Error('the request did not wait for the connection')
          await new Promise((done) => setTimeout(done, 20))
        }
        await holder.query('COMMIT')
        answer = await running
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined)
        holder.release()
        await watch.end()
      }
      expect([answer.status, answer.body.error?.code]).toEqual([409, REFUSAL[kind]])
      expect([await permissionOf(made.who), await stateOf(made.proof)]).toEqual([kind.startsWith('a link') ? undefined : false, 'issued'])
    }, 30_000)

    it('writes no link that needs no confirmation either, and admits nobody', async () => {
      const at = await people.connection(org)
      const [who, account, unlinked] = [await owner(), await people.account(at), await people.account(at)]
      await people.identity(who.id, account)
      await people.link(account.id, who.id)
      await people.grant(who.id, true)
      await switchConnection(at, 'inactive')
      await refused(() => link(account, who), 409, 'DIRECTORY_BIND_FAILED')
      const before = await people.written()
      const admitted = await send('post', `/directory/accounts/${unlinked.id}/admit-user`, { name: unlinked.name, email: unlinked.email })
      expect([admitted.status, await people.written()]).toEqual([409, before])
    })

    it('is not there for a batch of the member comparison', async () => {
      const made = await confirmedOn('the permission')
      await switchConnection(made.at, 'inactive')
      const before = await recorded()
      await refused(() => send('post', `/directory/integrations/${made.at.integrationId}/member-batch`,
        { action: 'grant', members: [{ externalUserId: made.account.ext, selectionKey: '0'.repeat(64) }] }), 404, 'DIRECTORY_MEMBER_BATCH_FAILED')
      expect([await recorded(), await stateOf(made.proof)]).toEqual([before, 'issued'])
    })
  })

  describe('the operator script that repairs an identity', () => {
    const scripted = () => import('../../src/auth/dingtalk-identity-repair')
    const saidBy = (run: Promise<unknown>) => run.then(() => 'done', (error: Error) => error.message)
    /** Past the rule that this one never goes back. */
    async function latch(state: 'absent' | 'latched'): Promise<void> {
      const client = new Client({ connectionString: process.env.DATABASE_URL })
      await client.connect()
      try {
        await client.query('SET session_replication_role = replica')
        await client.query(`UPDATE org_isolation_rules SET mode = $1 WHERE rule = 'multi_org_data'`, [state])
      } finally {
        await client.end()
      }
    }

    it.each([
      ['with the switch in its environment', true, 'absent'], ['without it, on a database that is latched', false, 'latched'],
    ] as const)('gives nobody another identity %s, and still releases a repair that was made before', async (_where, strict, state) => {
      const repair = await scripted()
      mode.strict = strict
      await latch(state)
      try {
        expect(await saidBy(repair.verifyDingTalkRepair('target', OWN_PASSWORD, 'code', 'operator', OWN_PASSWORD))).toBe('REPAIR_STRICT_MODE_REFUSED')
        expect(await saidBy(repair.applyDingTalkRepair('proof', 'digest', 'apply'))).toBe('REPAIR_STRICT_MODE_REFUSED')
        expect(await saidBy(repair.rollbackDingTalkRepair(randomUUID(), 'operator', OWN_PASSWORD, 'digest', 'rollback'))).toBe('REPAIR_STRICT_MODE_REFUSED')
        expect(await saidBy(repair.releaseDingTalkRepair(randomUUID(), 'operator', OWN_PASSWORD, 'digest', 'other'))).toBe('REPAIR_APPROVAL_REQUIRED')
      } finally {
        await latch('absent')
        mode.strict = true
      }
    })

    it('works as before in compatibility mode', async () => {
      const repair = await scripted()
      mode.strict = false
      try {
        for (const said of [
          await saidBy(repair.verifyDingTalkRepair('target', OWN_PASSWORD, 'code', 'operator', OWN_PASSWORD)),
          await saidBy(repair.applyDingTalkRepair('proof', 'digest', 'apply')),
          await saidBy(repair.rollbackDingTalkRepair(randomUUID(), 'operator', OWN_PASSWORD, 'digest', 'other')),
        ]) expect(said).not.toMatch(/^(?:done|REPAIR_STRICT_MODE_REFUSED)$/)
      } finally {
        mode.strict = true
      }
    })
  })

  describe('whose confirmation it is', () => {
    it('an account that waited for activation before the request needs one, as it does once its owner activated it', async () => {
      const waiting = await people.person([], { pending: true })
      const account = await people.account(source)
      await people.identity(waiting.id, account)
      await people.link(account.id, waiting.id)
      await refused(() => permit(waiting, true))
      expect((await permit(waiting, false)).status).toBe(200)
      // Activated, and without a session ever since.
      await people.q(`UPDATE users SET activation_status = 'activated', is_active = true WHERE id = $1`, [waiting.id])
      await people.q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [waiting.id, org])
      await refused(() => permit(waiting, true))
    })

    /** Admitted by an administrator, who asks for the permission too. */
    async function admitted(): Promise<{ who: Person; account: DirectoryAccount }> {
      const account = await people.account(source)
      const answer = await send('post', `/directory/accounts/${account.id}/admit-user`, { name: account.name, email: account.email, enableDingTalkGrant: true })
      expect(answer.status).toBe(200)
      return { who: { id: String((await people.linkOf(account.id))?.local_user_id) } as Person, account }
    }
    const activationOf = async (who: Person): Promise<unknown> =>
      (await people.q('SELECT activation_status FROM users WHERE id = $1', [who.id]))[0]?.activation_status

    it('an account made in the same request keeps its first identity without one, and waits without the permission', async () => {
      const { who, account } = await admitted()
      expect(await identityOf(who)).toMatchObject({ provider_union_id: account.unionId })
      expect([await activationOf(who), await permissionOf(who)]).toEqual(['pending_activation', undefined])
    })

    it.each(['temp_password', 'admin_no_password', 'sso'])('an administrator who activates it (%s) gives no permission: asked for, nothing is activated', async (mode) => {
      const { who } = await admitted()
      await refused(() => send('post', `/users/${who.id}/activate`, { mode, enableDingTalkGrant: true }))
      expect([await activationOf(who), await permissionOf(who)]).toEqual(['pending_activation', undefined])
      expect((await send('post', `/users/${who.id}/activate`, { mode })).status).toBe(200)
      expect([await activationOf(who), await permissionOf(who)]).toEqual(['activated', undefined])
    })

    it('in a batch of activations each one that asks for the permission is refused, and the others are activated without it', async () => {
      const [asking, plain] = [await admitted(), await admitted()]
      const answer = await send('post', '/users/activate/bulk', { items: [
        { userId: asking.who.id, mode: 'temp_password', enableDingTalkGrant: true },
        { userId: plain.who.id, mode: 'temp_password' },
      ] })
      expect(answer.status).toBe(200)
      type Item = { userId: string; ok: boolean; error?: { status: number; code: string } }
      expect((answer.body.data.items as Item[]).map((item) => [item.userId, item.ok, item.error?.status, item.error?.code])).toEqual([
        [asking.who.id, false, 409, REFUSED], [plain.who.id, true, undefined, undefined],
      ])
      expect([await activationOf(asking.who), await permissionOf(asking.who)]).toEqual(['pending_activation', undefined])
      expect([await activationOf(plain.who), await permissionOf(plain.who)]).toEqual(['activated', undefined])
    })

    it('in compatibility mode an activation by an administrator gives the permission, as before', async () => {
      const account = await people.account(source)
      mode.strict = false
      process.env.DIRECTORY_PENDING_ACTIVATION_ENABLED = 'true'
      try {
        expect((await send('post', `/directory/accounts/${account.id}/admit-user`, { name: account.name, email: account.email }).unset('x-org')).status).toBe(200)
        const who = { id: String((await people.linkOf(account.id))?.local_user_id) } as Person
        expect((await send('post', `/users/${who.id}/activate`, { mode: 'temp_password', enableDingTalkGrant: true }).unset('x-org')).status).toBe(200)
        expect([await activationOf(who), await permissionOf(who)]).toEqual(['activated', true])
      } finally {
        delete process.env.DIRECTORY_PENDING_ACTIVATION_ENABLED
        mode.strict = true
      }
    })

    it('is asked for with a password the person set themselves, and with no other', async () => {
      const [who, account] = [await owner(), await people.account(source)]
      const wrong = await verify(who.token, { ...asks(account), password: GIVEN_PASSWORD })
      expect([wrong.status, wrong.body]).toEqual([403, refusalOf('SECURITY_ACTION_CREDENTIAL_REJECTED', { nextStep: 'admin_assisted_local_credential' })])
      await people.q('UPDATE users SET password_hash = $2 WHERE id = $1', [who.id, bcrypt.hashSync(GIVEN_PASSWORD, 4)])
      const given = await verify(who.token, { ...asks(account), password: GIVEN_PASSWORD })
      expect([given.status, given.body]).toEqual([403, refusalOf('SECURITY_ACTION_METHOD_UNAVAILABLE', { nextStep: 'admin_assisted_local_credential' })])
      expect(await people.q('SELECT 1 FROM security_action_challenges WHERE user_id = $1 AND status = $2', [who.id, 'issued'])).toEqual([])
    })

    it('is given by somebody after they replaced the password an administrator gave them, from sign-in to link', async () => {
      const [who, account] = [await people.person([org]), await people.account(source)]
      await people.q('UPDATE users SET password_hash = $2, local_password_set = true, must_change_password = true WHERE id = $1', [who.id, bcrypt.hashSync(GIVEN_PASSWORD, 4)])
      const post = (path: string, body: object, token?: string) => {
        const sent = request(server.url()).post(`/api/auth${path}`)
        return (token ? sent.set('authorization', `Bearer ${token}`) : sent).send(body)
      }
      const signedIn = await post('/login', { identifier: who.email, password: GIVEN_PASSWORD })
      expect([signedIn.status, signedIn.body.data?.passwordChangeRequired]).toEqual([200, true])
      const changed = await post('/password/change', { password: OWN_PASSWORD }, signedIn.body.data.token)
      expect(changed.status, JSON.stringify(changed.body.error)).toBe(200)
      expect((await link(account, who, { proof: await confirms({ ...who, token: changed.body.data.token }, account) })).status).toBe(200)
      expect(await identityOf(who)).toMatchObject({ provider_union_id: account.unionId })
    })

    it('is not given by somebody with administrative rights, and does not link them', async () => {
      const [who, account] = [await owner(), await people.account(source)]
      const proof = await confirms(who, account)
      await people.q('UPDATE users SET is_admin = true WHERE id = $1', [who.id])
      await refused(() => link(account, who, { proof }), 409, 'LINK_TARGET_PRIVILEGED')
      const answer = await verify(who.token, asks(account))
      expect([answer.status, answer.body.error.code]).toEqual([403, 'SECURITY_ACTION_HIGH_PRIVILEGE_SELF_SERVICE_DENIED'])
    })

    it('is made only for a directory account of their own organization, whose enterprise is in force', async () => {
      const who = await owner()
      const [foreign, suspended] = [await people.connection(other), await people.org()]
      const inactive = await people.account(source)
      await people.q('UPDATE directory_accounts SET is_active = false WHERE id = $1', [inactive.id])
      const claimed = `corp-${uid()}`
      await people.connection(other, {}, claimed)
      const second = await people.connection(org, {}, claimed)
      const lost = await people.connection(suspended)
      await people.q(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [suspended])
      const nobody = { ...(await people.account(source)), id: randomUUID() }
      const cases: Array<[string, object]> = [
        ['nobody', asks(nobody)],
        ['another organization', asks(await people.account(foreign), 'external_identity_bind', foreign)],
        ['another connection than named', asks(await people.account(await people.connection(org)))],
        ['no longer in the directory', asks(inactive)],
        ['an enterprise another organization holds', asks(await people.account(second), 'external_identity_bind', second)],
        ['an organization that is suspended', asks(await people.account(lost), 'external_identity_bind', lost)],
      ]
      for (const [what, body] of cases) {
        const answer = await verify(who.token, body)
        expect([what, answer.status, answer.body]).toEqual([what, 403, {
          ok: false, error: { code: 'SECURITY_ACTION_CONNECTION_NOT_PERMITTED', message: 'Security action refused' },
        }])
      }
      // A session in another organization confirms nothing for this one.
      const visitor = await owner([org, other])
      const abroad = await verify(await session(visitor.id, other), asks(await people.account(source)))
      expect([abroad.status, abroad.body.error.code]).toEqual([403, 'SECURITY_ACTION_CONNECTION_NOT_PERMITTED'])
    })

    it('of the permission is made only for the linked directory account whose identity is stored', async () => {
      const ask = async (who: Owner, account: DirectoryAccount) => {
        const answer = await verify(who.token, asks(account, 'login_grant_enable'))
        return [answer.status, answer.body.error?.code]
      }
      const conflict = [409, 'SECURITY_ACTION_TARGET_CONFLICT']
      const bare = await newcomer()
      expect(await ask(bare.who, bare.account)).toEqual(conflict)
      await people.link(bare.account.id, bare.who.id)
      expect(await ask(bare.who, bare.account)).toEqual(conflict)
      await people.identity(bare.who.id, { ...bare.account, ...member('else') })
      expect(await ask(bare.who, bare.account)).toEqual(conflict)
      const unlinked = await newcomer()
      await people.identity(unlinked.who.id, unlinked.account)
      expect(await ask(unlinked.who, unlinked.account)).toEqual(conflict)
    })

    it('names the directory account, and nothing that belongs to the other purposes', async () => {
      const [who, account] = [await owner(), await people.account(source)]
      const { directoryAccountId: _left, ...without } = asks(account)
      const fields = async (body: object) => {
        const answer = await verify(who.token, body)
        return [answer.status, answer.body.error?.code, answer.body.error?.details?.fields]
      }
      expect(await fields(without)).toEqual([422, 'SECURITY_ACTION_INVALID_REQUEST', ['directoryAccountId']])
      expect(await fields({ ...asks(account), directoryAccountId: 'x' })).toEqual([422, 'SECURITY_ACTION_INVALID_REQUEST', ['directoryAccountId']])
      expect(await fields({ ...asks(account), targetIdentityId: randomUUID(), expectedBindingRevision: 1 }))
        .toEqual([422, 'SECURITY_ACTION_INVALID_REQUEST', ['targetIdentityId']])
      for (const purpose of ['external_identity_unbind', 'login_grant_disable'] as const) {
        const identity = { targetIdentityId: randomUUID(), expectedBindingRevision: 1 }
        expect(await fields({ ...asks(account, purpose), ...identity })).toEqual([422, 'SECURITY_ACTION_INVALID_REQUEST', ['directoryAccountId']])
        expect(await fields({ purpose, connectionId: source.integrationId, ...identity })).toEqual([403, 'SECURITY_ACTION_PURPOSE_UNAVAILABLE', undefined])
      }
    })
  })

  /** The read behind the page on which the owner confirms: which directory account they are asked about. */
  describe('what the owner sees before they confirm', () => {
    const look = (token: string, named: object) =>
      request(server.url()).get('/api/auth/security-actions/target').query(named).set('authorization', `Bearer ${token}`)
    const enterpriseOf = async (at: SeededDirectorySource): Promise<unknown> =>
      (await people.q('SELECT name FROM directory_integrations WHERE id = $1', [at.integrationId]))[0].name
    async function joins(account: DirectoryAccount, at: SeededDirectorySource, departments: Array<{ name: string; path: string | null }>): Promise<void> {
      for (const { name, path } of departments) {
        const [row] = await people.q(
          `INSERT INTO directory_departments (integration_id, external_department_id, name, full_path) VALUES ($1, $2, $3, $4) RETURNING id`,
          [at.integrationId, uid(), name, path])
        await people.q('INSERT INTO directory_account_departments (directory_account_id, directory_department_id) VALUES ($1, $2)', [account.id, row.id])
      }
    }

    it('is the name, the departments and the enterprise of the directory account, and nothing more', async () => {
      const named = await people.connection(org, { config: { appKey: 'key', appSecret: 'seeded-secret', corpName: ' Example Works ' } })
      const account = await people.account(named)
      await joins(account, named, [{ name: 'Stores', path: null }, { name: 'Assembly', path: 'Works/Assembly' }])
      const answer = await look((await owner()).token, asks(account, 'external_identity_bind', named))
      expect([answer.status, answer.body]).toEqual([200, {
        ok: true, data: { name: account.name, departments: ['Stores', 'Works/Assembly'], enterprise: 'Example Works' },
      }])
      expect([answer.headers['cache-control'], answer.headers.pragma]).toEqual(['no-store', 'no-cache'])

      // The permission is about the directory account linked to them. An enterprise without a name of its own has the connection's.
      const at = await switchedOff()
      const own = await look(at.who.token, asks(at.account, 'login_grant_enable'))
      expect([own.status, own.body]).toEqual([200, { ok: true, data: { name: at.account.name, departments: [], enterprise: await enterpriseOf(source) } }])
      expect((await look(at.who.token, asks(at.account))).body).toEqual(own.body)
    })

    it('shows only current departments on the confirmed connection, even with old or inconsistent memberships', async () => {
      const account = await people.account(source)
      await joins(account, source, [{ name: 'Former', path: null }, { name: 'Current', path: null }])
      await people.q(`UPDATE directory_departments SET is_active = false WHERE integration_id = $1 AND name = 'Former'`, [source.integrationId])
      await joins(account, await people.connection(org), [{ name: 'Other directory', path: null }])
      await joins(account, await people.connection(other), [{ name: 'Other organization', path: null }])

      const answer = await look((await owner()).token, asks(account))
      expect([answer.status, answer.body.data?.departments]).toEqual([200, ['Current']])
    })

    it('is one and the same answer for every directory account they are not asked about', async () => {
      const [foreign, suspended] = [await people.connection(other), await people.org()]
      const left = await people.account(source)
      await people.q('UPDATE directory_accounts SET is_active = false WHERE id = $1', [left.id])
      const paused = await people.connection(org, { status: 'inactive' })
      const claimed = `corp-${uid()}`
      await people.connection(other, {}, claimed)
      const second = await people.connection(org, {}, claimed)
      const lost = await people.connection(suspended)
      await people.q(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [suspended])
      const [theirs, free] = [await switchedOff(), await people.account(source)]
      const cases: Array<[string, object]> = [
        ['nobody', asks({ ...free, id: randomUUID() })],
        ['another organization', asks(await people.account(foreign), 'external_identity_bind', foreign)],
        ['another connection than named', asks(await people.account(await people.connection(org)))],
        ['no longer in the directory', asks(left)],
        ['a connection that is not active', asks(await people.account(paused), 'external_identity_bind', paused)],
        ['an enterprise another organization holds', asks(await people.account(second), 'external_identity_bind', second)],
        ['an organization that is suspended', asks(await people.account(lost), 'external_identity_bind', lost)],
        ['linked to somebody else', asks(theirs.account)],
        ['the permission of somebody else', asks(theirs.account, 'login_grant_enable')],
        ['the permission, and linked to nobody', asks(free, 'login_grant_enable')],
      ]
      for (const [what, named] of cases) {
        const answer = await look((await owner()).token, named)
        expect([what, answer.status, answer.text, answer.headers['cache-control']]).toEqual([
          what, 404, '{"ok":false,"error":{"code":"SECURITY_ACTION_CONNECTION_NOT_PERMITTED","message":"Security action refused"}}', 'no-store',
        ])
      }
      // A suggestion that names somebody is no link.
      await people.link(free.id, theirs.who.id, 'pending')
      expect((await look((await owner()).token, asks(free))).status).toBe(200)
    })

    it('is only for a member, in the organization of the session', async () => {
      const [account, visitor, left] = [await people.account(source), await owner([org, other]), await owner()]
      expect((await look(visitor.token, asks(account))).status).toBe(200)
      const abroad = await look(await session(visitor.id, other), asks(account))
      expect([abroad.status, abroad.body.error.code]).toEqual([404, 'SECURITY_ACTION_CONNECTION_NOT_PERMITTED'])
      await people.q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [left.id])
      const gone = await look(left.token, asks(account))
      expect([gone.status, gone.body.error.code]).toEqual([409, 'SECURITY_ACTION_ORG_CONTEXT_REQUIRED'])
    })

    it('writes nothing and makes no confirmation, and leaves it to the confirmation whether they can', async () => {
      const [who, account] = [await owner(), await people.account(source)]
      await people.q('UPDATE users SET is_admin = true WHERE id = $1', [who.id])
      const state = async () => [await people.written(), await confirmations(), await people.q('SELECT count(*)::int AS n FROM audit_logs')]
      const before = await state()
      expect((await look(who.token, asks(account))).status).toBe(200)
      expect((await look(who.token, asks({ ...account, id: randomUUID() }))).status).toBe(404)
      expect(await state()).toEqual(before)
      expect((await verify(who.token, asks(account))).body.error.code).toBe('SECURITY_ACTION_HIGH_PRIVILEGE_SELF_SERVICE_DENIED')
    })

    it('is limited per person, whatever they ask for, and the confirmation is not', async () => {
      const [who, account] = [await owner(), await people.account(source)]
      const nobody = { ...account, id: randomUUID() }
      for (let asked = 0; asked < 10; asked += 1) {
        expect((await look(who.token, asks(asked % 2 ? nobody : account))).status).toBe(asked % 2 ? 404 : 200)
      }
      for (const named of [account, nobody]) {
        const answer = await look(who.token, asks(named))
        const after = Number(answer.headers['retry-after'])
        expect([answer.status, answer.body, answer.headers['cache-control']]).toEqual([429, {
          ok: false, error: { code: 'SECURITY_ACTION_RATE_LIMITED', message: 'Security action refused', details: { retryAfter: after } },
        }, 'no-store'])
        expect(after > 0 && after <= 900).toBe(true)
      }
      expect((await look((await owner()).token, asks(account))).status).toBe(200)
      await confirms(who, account)
    })

    it('names a purpose and the two ids, and only the purposes about a directory account', async () => {
      const [who, account] = [await owner(), await people.account(source)]
      const fields = async (named: object) => {
        const answer = await look(who.token, named)
        return [answer.status, answer.body.error?.code, answer.body.error?.details?.fields]
      }
      expect(await fields({})).toEqual([422, 'SECURITY_ACTION_INVALID_REQUEST', ['connectionId', 'directoryAccountId', 'purpose']])
      expect(await fields({ ...asks(account), directoryAccountId: `${account.id}x` })).toEqual([422, 'SECURITY_ACTION_INVALID_REQUEST', ['directoryAccountId']])
      expect(await fields({ ...asks(account), purpose: ['login_grant_enable', 'external_identity_bind'] })).toEqual([422, 'SECURITY_ACTION_INVALID_REQUEST', ['purpose']])
      for (const purpose of ['external_identity_unbind', 'login_grant_disable'] as const) {
        expect(await fields(asks(account, purpose))).toEqual([403, 'SECURITY_ACTION_PURPOSE_UNAVAILABLE', undefined])
      }
      mode.strict = false
      try {
        expect(await fields(asks(account))).toEqual([403, 'SECURITY_ACTION_PURPOSE_UNAVAILABLE', undefined])
      } finally {
        mode.strict = true
      }
    })
  })

  /** What an unlink leaves behind, and who can store an identity after it. */
  describe('after an administrator unlinked somebody', () => {
    async function signsIn(): Promise<{ who: Owner; account: DirectoryAccount }> {
      const at = await newcomer()
      expect((await link(at.account, at.who, { proof: await confirms(at.who, at.account) })).status).toBe(200)
      return at
    }

    it('they are linked again with their confirmation while they are still a member', async () => {
      const { who, account } = await signsIn()
      // A second directory account keeps the membership: here one that is kept by hand.
      const local = await people.connection(org, { provider: 'local' }, `local:${org}`)
      const [row] = await people.q(
        `INSERT INTO directory_accounts (integration_id, provider, external_user_id, external_key, name, is_active, last_seen_at)
         VALUES ($1, 'local', $2, $3, 'Kept by hand', true, now()) RETURNING id`, [local.integrationId, who.id, `${org}:${who.id}`])
      await people.link(String(row.id), who.id)
      expect((await unlink(account)).status).toBe(200)
      expect([await identityOf(who), await permissionOf(who), await people.orgsOf(who.id)]).toEqual([undefined, false, [org]])
      await refused(() => link(account, who))
      expect((await link(account, who, { proof: await confirms(who, account) })).status).toBe(200)
      expect([(await identityOf(who))?.provider_union_id, await permissionOf(who)]).toEqual([account.unionId, true])
    })

    it('their membership ends with their last directory account, and then nobody stores an identity for them', async () => {
      const { who, account } = await signsIn()
      expect((await unlink(account)).status).toBe(200)
      expect([await identityOf(who), await permissionOf(who), await people.orgsOf(who.id)]).toEqual([undefined, false, []])
      // Their sessions are not ended by it.
      expect(await people.q('SELECT count(*)::int AS live FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL', [who.id])).toEqual([{ live: 1 }])
      await refused(() => link(account, who), 422, 'PRINCIPAL_NOT_IN_ORG')
      expect((await verify(who.token, asks(account))).status).not.toBe(200)
      const own = await request(server.url()).get('/api/auth/dingtalk/launch?intent=bind').set('authorization', `Bearer ${who.token}`)
      expect([own.status, own.body.code]).toEqual([403, 'self_service_disabled'])
    })
  })

  /** A departure leaves a row that refuses the stored identity; without a row that identity signs in again. */
  describe('the refusal that a departure left on somebody who is back', () => {
    async function returned() {
      const at = await switchedOff()
      await people.q(`UPDATE user_external_auth_grants SET granted_by = 'system:directory-deprovision' WHERE local_user_id = $1`, [at.who.id])
      const [run] = await people.q(
        `INSERT INTO directory_sync_runs (integration_id, status, triggered_by, trigger_source) VALUES ($1, 'success', 'test', 'manual') RETURNING id`, [source.integrationId])
      const [event] = await people.q(
        `INSERT INTO directory_deprovision_events
           (org_id, integration_id, directory_account_id, local_user_id, run_id, triggered_by, event_origin, link_witness_account_id,
            link_witness_local_user_id, policy, globally_clear, access_generation_at_apply, status)
         SELECT $1, $2::uuid, $3::uuid, id, $4::uuid, 'test', 'sync', $3::uuid, id, 'mark_inactive', true, access_generation, 'superseded' FROM users WHERE id = $5
         RETURNING id`, [org, source.integrationId, at.account.id, run.id, at.who.id])
      await people.q(
        `INSERT INTO directory_deprovision_effects
           (event_id, local_user_id, effect_type, before_active, after_active, grant_row_created, access_generation_at_apply, status, provider)
         SELECT $1::uuid, id, 'grant_changed', false, false, true, access_generation, 'superseded', 'dingtalk' FROM users WHERE id = $2`, [event.id, at.who.id])
      const evidence = async () => (await people.q('SELECT status FROM directory_deprovision_effects WHERE event_id = $1', [event.id]))[0].status
      const remove = () => send('post', `/directory/deprovision-events/${event.id}/compensate-orphan-deny`, { confirm: true, note: 'back since this week' })
      return { ...at, evidence, remove }
    }

    it('is not removed by an administrator; its owner confirms the permission, which switches it on', async () => {
      const { who, account, evidence, remove } = await returned()
      await refused(remove)
      expect([await permissionOf(who), await evidence()]).toEqual([false, 'superseded'])
      expect((await permit(who, true, { proof: await confirms(who, account, 'login_grant_enable') })).status).toBe(200)
      expect(await permissionOf(who)).toBe(true)
    })

    it('is removed as before in compatibility mode', async () => {
      const { who, evidence, remove } = await returned()
      mode.strict = false
      try {
        const answer = await remove()
        expect([answer.status, answer.body.data?.grantRow]).toEqual([200, 'deleted'])
      } finally {
        mode.strict = true
      }
      expect([await permissionOf(who), await evidence()]).toEqual([undefined, 'compensated'])
    })
  })

  it('there is nothing to ask while confirmations are switched off', async () => {
    const { securityActionsRouter } = await import('../../src/routes/security-actions')
    const { who, account } = await newcomer()
    delete process.env.SECURITY_ACTION_PROOF_ENABLED
    try {
      expect(securityActionsRouter()).toBeNull()
      const answer = await verify(who.token, asks(account))
      expect([answer.status, answer.body.error.code]).toEqual([503, 'SECURITY_ACTION_PROOF_UNAVAILABLE'])
    } finally {
      process.env.SECURITY_ACTION_PROOF_ENABLED = 'true'
    }
  })

  describe('compatibility mode is as before', () => {
    it.each(Object.keys(CHANGES))('%s takes effect without a confirmation, and one that is sent is not looked at', async (kind) => {
      const { purpose, ready, run } = CHANGES[kind]
      const [without, wrong, right] = [await ready(), await ready(), await ready()]
      const proof = await confirms(right.who, right.account, purpose)
      mode.strict = false
      try {
        for (const [at, value] of [[without, undefined], [wrong, 'confirmed'], [right, proof]] as const) {
          expect((await run(at, value)).status).toBe(200)
          expect([(await identityOf(at.who))?.provider_union_id, await permissionOf(at.who)]).toEqual([at.account.unionId, true])
        }
        expect(await stateOf(proof)).toBe('issued')
        const answer = await verify(right.who.token, asks(right.account, purpose))
        expect([answer.status, answer.body]).toEqual([403, refusalOf('SECURITY_ACTION_PURPOSE_UNAVAILABLE')])
      } finally {
        mode.strict = true
      }
    })
  })
})
