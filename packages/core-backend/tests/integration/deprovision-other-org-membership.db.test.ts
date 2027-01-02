/**
 * Somebody leaves the directory of one organization and may still be a member of another one: what a departure run
 * ends, what a restore gives back, and what the evidence and the preview say about it. The membership elsewhere keeps the
 * account, with strict mode and without it.
 *
 * Runs in its own scratch database through the real sync, preview and restore. The directory client is replaced, so no
 * request leaves the machine.
 */
import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'

const mode = vi.hoisted(() => ({ strict: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))
// A sign-in of its own that a connection gave somebody takes an installation to make. Here one answers that it took one back.
const signIn = vi.hoisted(() => ({ takenBack: false }))
vi.mock('../../src/auth/strict-login-grant-store', async (importOriginal) => {
  const store = await importOriginal<typeof import('../../src/auth/strict-login-grant-store')>()
  const unless = <T extends (...args: never[]) => Promise<unknown>>(real: T, answer: unknown): T =>
    (async (...args: Parameters<T>) => signIn.takenBack ? answer : real(...args)) as unknown as T
  return {
    ...store,
    readConnectionLoginScope: unless(store.readConnectionLoginScope, { installation: 'installed', scope: {} }),
    revokeForUserInScope: unless(store.revokeForUserInScope, { grantIds: ['taken-back'] }),
    collectStrictGrantSessionUsers: unless(store.collectStrictGrantSessionUsers, []),
    revokeSessionsForExactGrants: unless(store.revokeSessionsForExactGrants, { userIds: [], sessionIds: [] }),
  }
})
const clientMocks = vi.hoisted(() => ({
  fetchDingTalkAppAccessToken: vi.fn(),
  listDingTalkDepartments: vi.fn(),
  getDingTalkDepartmentDetail: vi.fn(),
  listDingTalkDepartmentUsers: vi.fn(),
  getDingTalkUserDetail: vi.fn(),
}))
vi.mock('../../src/integrations/dingtalk/client', () => clientMocks)

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

type Row = Record<string, unknown>
type Listed = { ext: string; leads?: boolean }
type Connection = { id: string; orgId: string; corpId: string; dept: string; people: Listed[] }

const ADMIN = 'departure-admin'
const NOTE = 'restored by hand for this test'
const KEPT_NOTE = 'account kept: active member of another organization'
const GRANT_NOTE = 'sign-in permission kept off: the person has to confirm it'
const CHANGED = 'directory synchronization changed account or binding state'
const ENV = ['DATABASE_URL', 'DIRECTORY_DEPROVISION_ENABLED', 'DIRECTORY_DEPROVISION_REVOKE_CREDENTIALS_ENABLED'] as const
const uid = () => randomUUID().slice(0, 8)

suite('departure from one of several organizations', () => {
  let scratch: MigratedScratchDatabase
  let pool: Pool
  let sync: typeof import('../../src/directory/directory-sync')
  let local: typeof import('../../src/directory/local-directory-org')
  let evidence: typeof import('../../src/directory/deprovision-evidence-api')
  let ledger: typeof import('../../src/directory/deprovision-ledger')
  const prior = Object.fromEntries(ENV.map((name) => [name, process.env[name]]))
  /** What each connection's directory holds; the access token of a connection is its application key. */
  const directories = new Map<string, Connection>()

  const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows

  async function newOrg(): Promise<string> {
    const id = `org-${uid()}`
    await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test')`, [id])
    return id
  }
  async function newUser(): Promise<string> {
    const id = `person-${uid()}`
    await q(`INSERT INTO users (id, email, name, password_hash, is_active, activation_status)
      VALUES ($1, $1 || '@example.test', $1, 'x', true, 'activated')`, [id])
    await q(`INSERT INTO user_external_identities (provider, external_key, provider_union_id, corp_id, local_user_id)
      VALUES ('dingtalk', 'corp:' || $1, $1, 'corp', $1)`, [id])
    await q(`INSERT INTO user_external_auth_grants (provider, local_user_id, enabled, granted_by) VALUES ('dingtalk', $1, true, 'test')`, [id])
    await q(`INSERT INTO user_sessions (id, user_id, issued_at, expires_at, last_seen_at)
      VALUES ($1 || '-session', $1, now(), now() + interval '1 hour', now())`, [id])
    await q(`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, created_by) VALUES ($1 || '-token', 't', $1, 'test', $1)`, [id])
    return id
  }
  const join = (userId: string, orgId: string, active = true) =>
    q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3)`, [userId, orgId, active])
  async function setOrg(orgId: string, status: string): Promise<void> {
    if (status === 'closed') {
      // An organization is closed only after its directory was detached.
      await q(`UPDATE directory_integrations SET status = 'inactive', sync_enabled = false WHERE org_id = $1 AND provider <> 'local'`, [orgId])
      await q(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL, updated_by = 'test' WHERE org_id = $1 AND provider <> 'local'`, [orgId])
    }
    await q(`UPDATE orgs SET status = $2::text, closed_at = CASE WHEN $2::text = 'closed' THEN now() END WHERE org_id = $1`, [orgId, status])
  }

  /** A connection of `orgId`; somebody who stays keeps the pull from looking like a broken one. */
  async function connect(orgId: string, corpId = `corp-${uid()}`, defaultDeprovisionPolicy = 'mark_inactive'): Promise<Connection> {
    const key = `key-${uid()}`
    const created = await sync.createDirectoryIntegration({
      name: `connection-${uid()}`, corpId, appKey: key, appSecret: 'secret',
      admissionMode: 'manual_only', defaultDeprovisionPolicy,
    } as never, { orgId, actorId: ADMIN })
    const connection = { id: created.id, orgId, corpId, dept: `dept-${uid()}`, people: [{ ext: `stays-${uid()}` }] }
    directories.set(key, connection)
    return connection
  }
  /** Puts the person into the directory of the connection and links them; the first run writes the membership. */
  async function employ(connection: Connection, userId: string, leads = false): Promise<string> {
    const ext = `${userId}-${uid()}`
    const id = String((await q(`INSERT INTO directory_accounts
        (integration_id, corp_id, external_user_id, union_id, open_id, external_key, name, is_active, last_seen_at)
      VALUES ($1, $2, $3, $3 || '-union', $3 || '-open', $3 || '-union', $3, true, now()) RETURNING id`,
    [connection.id, connection.corpId, ext]))[0].id)
    await q(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
      VALUES ($1, $2, 'linked', 'manual')`, [id, userId])
    connection.people.push({ ext, leads })
    return ext
  }
  async function run(connection: Connection): Promise<string> {
    const result = await sync.syncDirectoryIntegration(connection.id, 'system:test', 'manual')
    expect(result.run.status).toBe('completed')
    return result.run.id
  }
  /**
   * Writes a membership from before strict mode, where a run writes none for somebody who is at home elsewhere, and none
   * from a connection whose enterprise another organization holds.
   */
  async function firstRun(connection: Connection): Promise<string> {
    const { strict } = mode
    mode.strict = false
    try {
      return await run(connection)
    } finally {
      mode.strict = strict
    }
  }
  const leave = (connection: Connection, ext: string): Promise<string> => {
    connection.people = connection.people.filter((p) => p.ext !== ext)
    return run(connection)
  }
  const comeBack = (connection: Connection, ext: string): Promise<string> => {
    connection.people.push({ ext })
    return run(connection)
  }

  const activeOrgs = async (userId: string): Promise<string[]> =>
    (await q(`SELECT org_id FROM user_orgs WHERE user_id = $1 AND is_active ORDER BY org_id`, [userId])).map((r) => String(r.org_id))
  const accountOn = async (userId: string): Promise<boolean> =>
    (await q(`SELECT is_active FROM users WHERE id = $1`, [userId]))[0].is_active === true
  /** What a departure can take away besides memberships. */
  const access = async (userId: string): Promise<Row> => (await q(
    `SELECT (SELECT is_active FROM users WHERE id = $1) AS account,
            (SELECT enabled FROM user_external_auth_grants WHERE local_user_id = $1) AS grant,
            (SELECT revoked_at IS NULL FROM user_sessions WHERE user_id = $1) AS session,
            (SELECT revoked_at IS NULL FROM multitable_api_tokens WHERE created_by = $1) AS token`, [userId]))[0]
  const KEPT = { account: true, grant: true, session: true, token: true }
  const ENDED = { account: false, grant: false, session: false, token: false }

  const events = (userId: string): Promise<Row[]> => q(
    `SELECT to_jsonb(event) || jsonb_build_object('effects', (SELECT jsonb_agg(to_jsonb(effect) ORDER BY effect.effect_type)
              FROM directory_deprovision_effects effect WHERE effect.event_id = event.id)) AS event
       FROM directory_deprovision_events event WHERE event.local_user_id = $1 ORDER BY event.access_generation_at_apply`, [userId],
  ).then((rows) => rows.map((row) => row.event as Row))
  const lastEvent = async (userId: string): Promise<Row & { id: string }> => (await events(userId)).at(-1) as Row & { id: string }
  const effectsOf = (event: Row): string[] => (event.effects as Row[]).map((e) => `${e.effect_type}:${e.org_id ?? '-'}`)

  const restore = (eventId: string, how: 'rehire' | 'admin_force') => evidence.restoreDeprovisionEvent({
    eventId, mode: how, adminUserId: ADMIN, ...(how === 'admin_force' ? { confirm: true, note: NOTE } : {}),
  })
  const localAccounts = (userId: string): Promise<Row[]> => q(
    `SELECT account.id, integration.org_id, account.is_active, link.local_user_id, link.link_status, link.match_strategy
       FROM directory_accounts account
       JOIN directory_integrations integration ON integration.id = account.integration_id AND integration.provider = 'local'
       LEFT JOIN directory_account_links link ON link.directory_account_id = account.id
      WHERE account.external_user_id = $1`, [userId])

  /** An approval that waits for the person; the ones who hold its seats now. */
  async function seat(userId: string, orgId: string | null): Promise<string> {
    const id = `approval-${uid()}`
    await q(`INSERT INTO approval_instances (id, status, version, org_id) VALUES ($1, 'pending', 0, $2)`, [id, orgId])
    await q(`INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, source_step, metadata, is_active)
      VALUES ($1, 'user', $2, 0, '{}'::jsonb, true)`, [id, userId])
    return id
  }
  const holdersOf = (approvals: string[]) => Promise.all(approvals.map(async (id) =>
    (await q(`SELECT assignee_id FROM approval_assignments WHERE instance_id = $1 AND is_active`, [id])).map((row) => row.assignee_id)))

  /** Waits until `count` sessions of this database wait for a lock. */
  async function blocked(count: number): Promise<void> {
    for (let i = 0; i < 400; i += 1) {
      const waiting = await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)
      if (Number(waiting[0].n) >= count) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`fewer than ${count} sessions wait for a lock`)
  }

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(baseUrl!, 'departure')
    pool = new Pool({ connectionString: scratch.url, max: 4 })
    // The modules below bind their pool to DATABASE_URL when they are first imported.
    process.env.DATABASE_URL = scratch.url
    process.env.DIRECTORY_DEPROVISION_ENABLED = 'true'
    process.env.DIRECTORY_DEPROVISION_REVOKE_CREDENTIALS_ENABLED = 'true'
    sync = await import('../../src/directory/directory-sync')
    local = await import('../../src/directory/local-directory-org')
    evidence = await import('../../src/directory/deprovision-evidence-api')
    ledger = await import('../../src/directory/deprovision-ledger')

    const of = (token: string): Connection => directories.get(token)!
    clientMocks.fetchDingTalkAppAccessToken.mockImplementation(async (config: { appKey: string }) => config.appKey)
    clientMocks.listDingTalkDepartments.mockImplementation(async (token: string, parent: string) =>
      parent === '1' ? [{ id: of(token).dept, parentId: '1', name: 'Department', order: 0, source: {} }] : [])
    clientMocks.getDingTalkDepartmentDetail.mockResolvedValue({ deptManagerUserIdList: [] })
    const sourceOf = (token: string, p: Listed) => (p.leads ? { leader_in_dept: [{ dept_id: of(token).dept, leader: true }] } : {})
    clientMocks.listDingTalkDepartmentUsers.mockImplementation(async (token: string, dept: string) => ({
      users: dept === of(token).dept
        ? of(token).people.map((p) => ({ userId: p.ext, name: p.ext, departmentIds: [dept], source: sourceOf(token, p) }))
        : [],
      nextCursor: null,
      hasMore: false,
    }))
    clientMocks.getDingTalkUserDetail.mockImplementation(async (token: string, ext: string) => ({
      userId: ext, name: ext, unionId: `${ext}-union`, openId: `${ext}-open`, departmentIds: [of(token).dept],
      source: sourceOf(token, of(token).people.find((p) => p.ext === ext)!),
    }))
  }, 300_000)

  afterAll(async () => {
    for (const name of ENV) {
      if (prior[name] === undefined) delete process.env[name]
      else process.env[name] = prior[name]
    }
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    await poolManager.close().catch(() => undefined)
    await pool?.end()
    await scratch?.drop()
  }, 60_000)

  /** Turns the rule of the one home on and back. The database lets nobody do that once it is on, hence the replica role. */
  async function withOneHomeEnforced(work: () => Promise<unknown>): Promise<void> {
    const client = new Client({ connectionString: scratch.url })
    await client.connect()
    try {
      await client.query('SET session_replication_role = replica')
      const { rows } = await client.query("SELECT mode FROM org_isolation_rules WHERE rule = 'single_home'")
      const set = (value: string) => client.query("UPDATE org_isolation_rules SET mode = $1 WHERE rule = 'single_home'", [value])
      await set('enforcing')
      try { await work() } finally { await set(rows[0].mode) }
    } finally {
      await client.end()
    }
  }

  describe.each([['compatibility', false], ['strict', true]] as const)('%s mode', (_name, strict) => {
    beforeAll(() => { mode.strict = strict })
    afterAll(() => { mode.strict = false })

    it.each([
      'no other membership', 'an ended membership elsewhere', 'a membership in a closed organization',
    ])('switches the account off with %s', async (what) => {
      const [left, other] = [await newOrg(), await newOrg()]
      const userId = await newUser()
      if (what !== 'no other membership') await join(userId, other, what !== 'an ended membership elsewhere')
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await firstRun(connection)
      if (what.includes('closed')) await setOrg(other, 'closed')
      const elsewhere = (await activeOrgs(userId)).filter((orgId) => orgId !== left)

      const { plan } = await evidence.previewDeprovisionForUser(userId, connection.id)
      expect(plan.effects.map((e) => e.type)).toEqual(['membership_changed', 'grant_changed', 'user_changed'])
      expect(plan).not.toHaveProperty('memberElsewhere')

      await leave(connection, ext)
      expect(await access(userId)).toEqual(ENDED)
      expect(await activeOrgs(userId)).toEqual(elsewhere)
      const event = await lastEvent(userId)
      expect(effectsOf(event)).toEqual(['grant_changed:-', `membership_changed:${left}`, 'user_changed:-'])
      expect(event).toMatchObject({ status: 'applied', globally_clear: true, resolve_note: null })
    })

    it.each([false, true])('an active membership away from home keeps the account only until everybody has one home (enforced: %s)', async (enforced) => {
      const [left, other] = [await newOrg(), await newOrg()]
      const userId = await newUser()
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await run(connection)
      await join(userId, other)
      expect(await q('SELECT org_id FROM user_home_org WHERE user_id = $1', [userId])).toEqual([{ org_id: left }])
      if (enforced) await withOneHomeEnforced(() => leave(connection, ext))
      else await leave(connection, ext)
      expect([await access(userId), await activeOrgs(userId)]).toEqual([enforced ? ENDED : KEPT, [other]])
      expect((await lastEvent(userId)).globally_clear).toBe(enforced)
    })

    it('a departure that takes back the sign-in of its connection ends nothing of somebody who stays a member elsewhere', async () => {
      const [left, other] = [await newOrg(), await newOrg()]
      const connection = await connect(left)
      const [stays, goes] = [await newUser(), await newUser()]
      await join(stays, other)
      const exts = [await employ(connection, stays), await employ(connection, goes)]
      // No way to sign in is left to either of them.
      await q("UPDATE users SET password_hash = 'unusable:test', local_password_set = false WHERE id = ANY($1)", [[stays, goes]])
      await firstRun(connection)
      signIn.takenBack = true
      try {
        await leave(connection, exts[0])
        await leave(connection, exts[1])
      } finally {
        signIn.takenBack = false
      }
      expect([await access(stays), await activeOrgs(stays)]).toEqual([KEPT, [other]])
      expect([await access(goes), await activeOrgs(goes)]).toEqual([ENDED, []])
    })

    it('an old link reaches nobody who is at home in another organization, although the home rule only watches', async () => {
      const [left, home] = [await newOrg(), await newOrg()]
      const connection = await connect(left)
      const [away, here] = [await newUser(), await newUser()]
      await join(away, home)
      // Their membership at home is not active at the moment, so no membership keeps the account.
      await q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [away])
      await join(here, left)
      for (const userId of [away, here]) await employ(connection, userId)
      connection.people = connection.people.slice(0, 1)
      await run(connection)
      expect(await access(here)).toEqual(ENDED)
      expect([await access(away), (await events(away)).length]).toEqual(strict ? [KEPT, 0] : [ENDED, 1])
    })

    it('two runs at the same time: the second one sees that the first ended the other membership', async () => {
      const [a, b] = [await connect(await newOrg()), await connect(await newOrg())]
      const userId = await newUser()
      const exts = [await employ(a, userId), await employ(b, userId)]
      await firstRun(a)
      await firstRun(b)
      expect(await activeOrgs(userId)).toEqual([a.orgId, b.orgId].sort())

      const holder = new Client({ connectionString: scratch.url })
      await holder.connect()
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId])
        const both = Promise.all([leave(a, exts[0]), leave(b, exts[1])])
        await blocked(2)
        await holder.query('COMMIT')
        await both
      } finally {
        await holder.end()
      }
      expect(await activeOrgs(userId)).toEqual([])
      expect(await access(userId)).toEqual(ENDED)
      const [first, second] = await events(userId)
      // The other directory still vouched for them when the first run looked: that, not a membership, kept the account.
      expect(first).toMatchObject({ status: 'superseded', globally_clear: false, resolve_note: CHANGED })
      expect(second).toMatchObject({ status: 'applied', globally_clear: true, resolve_note: null })
      expect(effectsOf(second)).toEqual(['grant_changed:-', `membership_changed:${second.org_id}`, 'user_changed:-'])
    })

    it.each(['rehire', 'admin_force'] as const)('%s gives back the membership the event names and no other', async (how) => {
      const [left, other, former] = [await newOrg(), await newOrg(), await newOrg()]
      for (const staysElsewhere of [true, false]) {
        const userId = await newUser()
        await join(userId, former, false)
        // The first membership is the home; a restore gives none back away from it.
        if (staysElsewhere) for (const orgId of [left, other]) await join(userId, orgId)
        const connection = await connect(left)
        const ext = await employ(connection, userId)
        await firstRun(connection)
        await leave(connection, ext)
        expect(await accountOn(userId)).toBe(staysElsewhere)
        if (how === 'rehire') await comeBack(connection, ext)
        const event = await lastEvent(userId)
        await restore(event.id, how)
        expect(await accountOn(userId)).toBe(true)
        expect(await activeOrgs(userId)).toEqual((staysElsewhere ? [left, other] : [left]).sort())
        expect((await localAccounts(userId)).map((row) => row.org_id)).toEqual(how === 'admin_force' ? [left] : [])
        const resolved = await lastEvent(userId)
        const text = how === 'rehire' ? 'rehire restore after the directory source became active' : NOTE
        expect(resolved).toMatchObject({
          id: event.id, status: 'fully_resolved',
          resolve_note: staysElsewhere ? `${KEPT_NOTE}; ${text}` : text,
        })
      }
    })

    it.each([
      ['the identity is the one of that time', true], ['the identity is another one now', false], ['it was never given', false],
    ])('a restore gives the permission to sign in back when it was on and the identity is unchanged: %s', async (what, comesBack) => {
      const left = await newOrg()
      const userId = await newUser()
      if (what === 'it was never given') await q('DELETE FROM user_external_auth_grants WHERE local_user_id = $1', [userId])
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await run(connection)
      await leave(connection, ext)
      expect(await access(userId)).toEqual(ENDED)
      if (what === 'the identity is another one now') {
        await q(`UPDATE user_external_identities SET external_key = external_key || '-2', provider_union_id = provider_union_id || '-2',
          updated_at = now() WHERE local_user_id = $1`, [userId])
      }

      const answer = await restore((await lastEvent(userId)).id, 'admin_force')
      expect([await accountOn(userId), await activeOrgs(userId)]).toEqual([true, [left]])
      const stays = strict && !comesBack
      expect((await access(userId)).grant).toBe(stays ? false : what === 'it was never given' ? null : true)
      expect(answer).toMatchObject({ restoredEffectCount: stays ? 2 : 3 })
      expect([answer.effectsReversed.includes('grant_changed'), 'loginGrantKeptOff' in answer]).toEqual([!stays, stays])
      const event = await lastEvent(userId)
      expect(event).toMatchObject({ status: 'fully_resolved', resolve_note: stays ? `${NOTE}; ${GRANT_NOTE}` : NOTE })
      expect((event.effects as Row[]).map((effect) => [effect.effect_type, effect.status])).toEqual([
        ['grant_changed', stays ? 'superseded' : 'reversed'], ['membership_changed', 'reversed'], ['user_changed', 'reversed'],
      ])
    })

    it.each([
      ['rehire', 'suspended'], ['rehire', 'closed'], ['admin_force', 'suspended'], ['admin_force', 'closed'],
    ] as const)('%s gives nothing back in an organization that is %s', async (how, status) => {
      const left = await newOrg()
      const userId = await newUser()
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await run(connection)
      await leave(connection, ext)
      if (how === 'rehire') await comeBack(connection, ext)
      const { id } = await lastEvent(userId)
      await setOrg(left, status)
      const answer = await restore(id, how).then(() => 'restored', (error: { code?: string }) => error.code)
      expect(answer).toBe('SOURCE_INACTIVE')
      expect([await accountOn(userId), await activeOrgs(userId), await localAccounts(userId)]).toEqual([false, [], []])
      expect((await lastEvent(userId)).status).toBe('applied')
    })

    it('rehire needs the enterprise of the connection to be the organization\'s own', async () => {
      const [holder, left] = [await newOrg(), await newOrg()]
      const corpId = `corp-${uid()}`
      await connect(holder, corpId)
      const connection = await connect(left, corpId)
      const userId = await newUser()
      const ext = await employ(connection, userId)
      await firstRun(connection)
      await leave(connection, ext)
      await comeBack(connection, ext)
      const { id } = await lastEvent(userId)
      const answer = await restore(id, 'rehire').then(() => 'restored', (error: { code?: string }) => error.code)
      expect([answer, await activeOrgs(userId)]).toEqual(strict ? ['SOURCE_INACTIVE', []] : ['restored', [left]])
      if (!strict) return
      await restore(id, 'admin_force')
      expect(await activeOrgs(userId)).toEqual([left])
    })

    it.each([
      ['a manual member', 'mark_inactive'], ['in the directory', 'mark_inactive'], ['a manual member', 'disable_grant_only'],
      ['no longer a member', 'mark_inactive'],
    ])('hands open approval seats to the manager in the organization somebody left: %s of another one, %s', async (what, policy) => {
      const [left, other] = [await newOrg(), await newOrg()]
      const [userId, managerId] = [await newUser(), await newUser()]
      if (what !== 'in the directory') {
        await join(userId, other, what === 'a manual member')
      } else {
        const there = await connect(other)
        await employ(there, userId)
        await firstRun(there)
      }
      const connection = await connect(left, undefined, policy)
      const ext = await employ(connection, userId)
      await employ(connection, managerId, true)
      await firstRun(connection)
      const seats = [await seat(userId, left), await seat(userId, other), await seat(userId, null)]
      await leave(connection, ext)
      const holders = await holdersOf(seats)
      const off = what === 'no longer a member'
      if (strict) {
        // Only what belongs to the organization they left, whether or not the account was kept.
        expect([await accountOn(userId), holders]).toEqual([!off, [[managerId], [userId], [userId]]])
        return
      }
      // The seats follow the account: all of them when it was switched off, none when it was not.
      expect([await accountOn(userId), holders]).toEqual([!off, seats.map(() => [off ? managerId : userId])])
    })

    it.each(['rehire', 'admin_force'] as const)('%s gives nothing back in an organization that is suspended while it waits for the person', async (how) => {
      const left = await newOrg()
      const [userId, colleague] = [await newUser(), await newUser()]
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await run(connection)
      // The local directory is there already: making it would hold the organization.
      await local.createLocalAccount({ orgId: left, localUserId: colleague })
      await leave(connection, ext)
      if (how === 'rehire') await comeBack(connection, ext)
      const { id } = await lastEvent(userId)
      const holder = new Client({ connectionString: scratch.url })
      await holder.connect()
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId])
        const answer = restore(id, how).then(() => 'restored', (error: { code?: string }) => error.code)
        await blocked(1)
        await setOrg(left, 'suspended')
        await holder.query('COMMIT')
        expect(await answer).toBe('SOURCE_INACTIVE')
      } finally {
        await holder.end()
      }
      expect([await access(userId), await activeOrgs(userId), await localAccounts(userId)]).toEqual([ENDED, [], []])
      expect((await lastEvent(userId)).status).toBe('applied')
    })

    it('an organization is not suspended between the check of a restore and its end', async () => {
      const left = await newOrg()
      const userId = await newUser()
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await run(connection)
      // No membership to give back: then no other statement of the restore holds the organization.
      await q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [userId])
      await leave(connection, ext)
      const { id } = await lastEvent(userId)
      const holder = new Client({ connectionString: scratch.url })
      await holder.connect()
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT 1 FROM user_external_auth_grants WHERE local_user_id = $1 FOR UPDATE', [userId])
        const restored = restore(id, 'admin_force')
        await blocked(1)
        const suspended = setOrg(left, 'suspended')
        await blocked(2)
        await holder.query('COMMIT')
        await Promise.all([restored, suspended])
      } finally {
        await holder.end()
      }
      expect([await accountOn(userId), (await lastEvent(userId)).status]).toEqual([true, 'fully_resolved'])
    })

    it.each([
      'active', 'suspended', 'the default one',
    ])('leaves the account on for a member of another organization that is %s: only the membership they left ends', async (which) => {
      const [left, other] = [await newOrg(), which === 'the default one' ? 'default' : await newOrg()]
      const userId = await newUser()
      await join(userId, other)
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await firstRun(connection)
      expect(await activeOrgs(userId)).toEqual([left, other].sort())
      if (which === 'suspended') await setOrg(other, which)
      // The word stands in the name of a setting as well.
      const itsName = other === 'default' ? '"default"' : other

      const preview = await evidence.previewDeprovisionForUser(userId, connection.id)
      expect(preview.plan).toMatchObject({ memberElsewhere: true, effects: [{ type: 'membership_changed', orgId: left }] })
      expect(preview.plan.effects).toHaveLength(1)
      expect(JSON.stringify(preview)).not.toContain(itsName)
      // A departure that only waits for a decision ends nothing here, so it says nothing about where they stay.
      const setPolicy = (policy: string) =>
        q(`UPDATE directory_integrations SET default_deprovision_policy = $2 WHERE id = $1`, [connection.id, policy])
      await setPolicy('manual_review')
      expect((await evidence.previewDeprovisionForUser(userId, connection.id)).plan).not.toHaveProperty('memberElsewhere')
      await setPolicy('mark_inactive')

      await leave(connection, ext)
      expect(await activeOrgs(userId)).toEqual([other])
      expect(await access(userId)).toEqual(KEPT)
      const event = await lastEvent(userId)
      expect(effectsOf(event)).toEqual([`membership_changed:${left}`])
      expect(event).toMatchObject({
        org_id: left, policy: 'mark_inactive', status: 'applied', globally_clear: false, resolve_note: KEPT_NOTE,
      })
      expect(JSON.stringify(event)).not.toContain(itsName)
    })

    it('leaving the last organization takes the account, and the first event still says why it was kept then', async () => {
      const [first, last] = [await connect(await newOrg()), await connect(await newOrg())]
      const userId = await newUser()
      await join(userId, last.orgId)
      for (const connection of [first, last]) {
        const ext = await employ(connection, userId)
        await firstRun(connection)
        expect(await accountOn(userId)).toBe(true)
        await leave(connection, ext)
      }
      expect([await access(userId), await activeOrgs(userId)]).toEqual([ENDED, []])
      expect((await events(userId)).map((event) => [event.org_id, event.status, event.resolve_note])).toEqual([
        [first.orgId, 'superseded', `${KEPT_NOTE}; ${CHANGED}`],
        [last.orgId, 'applied', null],
      ])
    })

    it('a membership elsewhere that starts while the writer waits for the person keeps the account, until that one ends', async () => {
      const [left, other] = [await newOrg(), await newOrg()]
      const userId = await newUser()
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      const runId = await run(connection)
      const account = (await q(`UPDATE directory_accounts SET is_active = false WHERE external_user_id = $1 RETURNING id`, [ext]))[0]
      const [holder, writer] = [new Client({ connectionString: scratch.url }), new Client({ connectionString: scratch.url })]
      await Promise.all([holder.connect(), writer.connect()])
      const depart = () => ledger.applyDirectoryDeprovisionCandidate(writer as never, {
        localUserId: userId, orgId: left, integrationId: connection.id, directoryAccountId: String(account.id),
        runId, triggeredBy: 'test', policy: 'mark_inactive', write: true,
      })
      try {
        await holder.query('BEGIN')
        await holder.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, other])
        await writer.query('BEGIN')
        const applied = depart()
        await blocked(1)
        await holder.query('COMMIT')
        expect((await applied).globallyClear).toBe(false)
        await writer.query('COMMIT')
        expect([await accountOn(userId), await activeOrgs(userId)]).toEqual([true, [other]])

        await holder.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [userId, other])
        await writer.query('BEGIN')
        expect((await depart()).globallyClear).toBe(true)
        await writer.query('COMMIT')
      } finally {
        await Promise.all([holder.end(), writer.end()])
      }
      expect(await access(userId)).toEqual(ENDED)
      // The event that takes the place of the first one leaves the reason there.
      expect((await events(userId)).map((event) => [event.status, event.resolve_note])).toEqual([
        ['superseded', `${KEPT_NOTE}; superseded by a newer directory deprovision event`],
        ['applied', null],
      ])
    })

    it('force makes nobody a manual member when the departure ended no membership', async () => {
      const left = await newOrg()
      const userId = await newUser()
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await run(connection)
      await q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [userId])
      await leave(connection, ext)
      await restore((await lastEvent(userId)).id, 'admin_force')
      expect([await accountOn(userId), await activeOrgs(userId)]).toEqual([true, []])
      // Not even the directory such a member would stand in.
      expect(await q('SELECT provider FROM directory_integrations WHERE org_id = $1', [left])).toEqual([{ provider: 'dingtalk' }])
    })

    it('a membership given back by force is still there after the next departure, and the manual member is used again', async () => {
      const left = await newOrg()
      const userId = await newUser()
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await run(connection)
      await leave(connection, ext)
      expect([await accountOn(userId), await activeOrgs(userId)]).toEqual([false, []])

      await restore((await lastEvent(userId)).id, 'admin_force')
      await comeBack(connection, ext)
      await leave(connection, ext)
      expect([await accountOn(userId), await activeOrgs(userId)]).toEqual([true, [left]])
      expect(await events(userId)).toHaveLength(1)
      const [manual] = await localAccounts(userId)
      expect(manual).toMatchObject({
        org_id: left, is_active: true, local_user_id: userId, link_status: 'linked', match_strategy: 'local_explicit',
      })

      // Without the manual member the next departure takes effect; the member that is there already is used again.
      await local.archiveLocalAccount(left, String(manual.id), ADMIN)
      await comeBack(connection, ext)
      await leave(connection, ext)
      expect([await accountOn(userId), await activeOrgs(userId)]).toEqual([false, []])
      await restore((await lastEvent(userId)).id, 'admin_force')
      expect(await localAccounts(userId)).toEqual([manual])
      expect([await accountOn(userId), await activeOrgs(userId)]).toEqual([true, [left]])
    })
  })

  describe('strict mode only', () => {
    beforeAll(() => { mode.strict = true })
    afterAll(() => { mode.strict = false })

    it.each(['mark_inactive', 'disable_grant_only'])('hands over only the seats of the organization somebody left also when no other membership is left: %s', async (policy) => {
      const [left, former] = [await newOrg(), await newOrg()]
      const [userId, managerId] = [await newUser(), await newUser()]
      await join(userId, former, false)
      const connection = await connect(left, undefined, policy)
      const ext = await employ(connection, userId)
      await employ(connection, managerId, true)
      await run(connection)
      const seats = [await seat(userId, left), await seat(userId, former), await seat(userId, null)]
      await leave(connection, ext)
      expect([await accountOn(userId), await activeOrgs(userId)]).toEqual([policy !== 'mark_inactive', []])
      expect(await holdersOf(seats)).toEqual([[managerId], [userId], [userId]])
    })

    it.each(['the admission', 'the departure'])('an admission at home and a departure from another organization wait for each other: %s comes first', async (first) => {
      const [left, home] = [await newOrg(), await newOrg()]
      const userId = await newUser()
      await join(userId, home)
      await q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [userId])
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await firstRun(connection)
      expect(await activeOrgs(userId)).toEqual([left])

      const admit = () => local.createLocalAccount({ orgId: home, localUserId: userId }).then(() => 'admitted', (error: Error) => error.message)
      const depart = () => leave(connection, ext).then(() => 'left')
      const holder = new Client({ connectionString: scratch.url })
      await holder.connect()
      const answers: Array<Promise<string>> = []
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId])
        for (const step of first === 'the admission' ? [admit, depart] : [depart, admit]) {
          answers.push(step())
          await blocked(answers.length)
        }
        await holder.query('COMMIT')
      } finally {
        await holder.end()
      }
      const admittedFirst = first === 'the admission'
      expect(await Promise.all(answers)).toEqual(admittedFirst ? ['admitted', 'left'] : ['left', 'local user is inactive'])
      expect([await access(userId), await activeOrgs(userId)]).toEqual(admittedFirst ? [KEPT, [home]] : [ENDED, []])
    })

    it('rehire gives nothing back when the enterprise is taken from the organization while it waits for the person', async () => {
      const left = await newOrg()
      const userId = await newUser()
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await run(connection)
      await leave(connection, ext)
      await comeBack(connection, ext)
      const { id } = await lastEvent(userId)
      const holder = new Client({ connectionString: scratch.url })
      const unbinder = new Client({ connectionString: scratch.url })
      await Promise.all([holder.connect(), unbinder.connect()])
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId])
        const answer = restore(id, 'rehire').then(() => 'restored', (error: { code?: string }) => error.code)
        await blocked(1)
        // Past the rule that switches the connection off first, so that the source is all that changes.
        await unbinder.query(`SET session_replication_role = replica`)
        await unbinder.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1 AND provider = 'dingtalk'`, [left])
        await holder.query('COMMIT')
        expect(await answer).toBe('SOURCE_INACTIVE')
      } finally {
        await Promise.all([holder.end(), unbinder.end()])
      }
      expect([await access(userId), await activeOrgs(userId), (await lastEvent(userId)).status]).toEqual([ENDED, [], 'applied'])
    })

    it('the enterprise is not taken from the organization between the check of a rehire and its end', async () => {
      const left = await newOrg()
      const userId = await newUser()
      const connection = await connect(left)
      const ext = await employ(connection, userId)
      await run(connection)
      // No membership to give back: then no other statement of the restore reads the source.
      await q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [userId])
      await leave(connection, ext)
      await comeBack(connection, ext)
      const { id } = await lastEvent(userId)
      const holder = new Client({ connectionString: scratch.url })
      const unbinder = new Client({ connectionString: scratch.url })
      await Promise.all([holder.connect(), unbinder.connect()])
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT 1 FROM user_external_auth_grants WHERE local_user_id = $1 FOR UPDATE', [userId])
        const answer = restore(id, 'rehire').then(() => 'restored', (error: { code?: string }) => error.code)
        await blocked(1)
        await unbinder.query('SET session_replication_role = replica')
        const taken = unbinder.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1 AND provider = 'dingtalk'`, [left])
        await blocked(2)
        await holder.query('COMMIT')
        expect(await answer).toBe('restored')
        await taken
      } finally {
        await Promise.all([holder.end(), unbinder.end()])
      }
      expect([await accountOn(userId), (await lastEvent(userId)).status]).toEqual([true, 'fully_resolved'])
    })

    it.each(['rehire', 'admin_force'] as const)('%s gives nothing back to somebody at home elsewhere by now, whatever the departure ended', async (how) => {
      const [left, home] = [await newOrg(), await newOrg()]
      for (const endsMembership of [true, false]) {
        const userId = await newUser()
        const connection = await connect(left)
        const ext = await employ(connection, userId)
        await run(connection)
        if (!endsMembership) await q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [userId])
        await leave(connection, ext)
        const event = await lastEvent(userId)
        expect(effectsOf(event)).toEqual(['grant_changed:-', ...(endsMembership ? [`membership_changed:${left}`] : []), 'user_changed:-'])
        await q(`UPDATE user_home_org SET org_id = $2, set_by = 'test' WHERE user_id = $1`, [userId, home])
        if (how === 'rehire') await comeBack(connection, ext)
        await expect(restore(event.id, how)).rejects.toMatchObject({ code: 'HOME_ORG_ELSEWHERE' })
        expect([await access(userId), await activeOrgs(userId), (await lastEvent(userId)).status]).toEqual([ENDED, [], 'applied'])
      }
    })

    it('after departures from two organizations only the last one is undone, and only where the person is at home', async () => {
      const [first, last] = [await connect(await newOrg()), await connect(await newOrg())]
      const userId = await newUser()
      const exts: string[] = []
      for (const connection of [first, last]) {
        exts.push(await employ(connection, userId))
        await firstRun(connection)
      }
      await leave(first, exts[0])
      await leave(last, exts[1])
      const [one, two] = (await events(userId)).map((event) => String(event.id))
      const undo = (id: string) => restore(id, 'admin_force').then(() => 'restored', (error: { code?: string }) => error.code)
      expect([await undo(one), await undo(two)]).toEqual(['EVENT_NOT_APPLIED', 'HOME_ORG_ELSEWHERE'])
      expect([await access(userId), await activeOrgs(userId)]).toEqual([ENDED, []])
      await q(`UPDATE user_home_org SET org_id = $2, set_by = 'test' WHERE user_id = $1`, [userId, last.orgId])
      expect([await undo(one), await undo(two)]).toEqual(['EVENT_NOT_APPLIED', 'restored'])
      expect([await accountOn(userId), await activeOrgs(userId)]).toEqual([true, [last.orgId]])
    })
  })
})
