import { beforeEach, describe, expect, it, vi } from 'vitest'

const pgMocks = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
}))

const clientMocks = vi.hoisted(() => ({
  exchangeCodeForUserAccessToken: vi.fn(),
  fetchDingTalkCurrentUser: vi.fn(),
  fetchDingTalkAppAccessToken: vi.fn(),
  getDingTalkUserDetail: vi.fn(),
  getDingTalkUserInfoByAuthCode: vi.fn(),
  isDingTalkConfigured: vi.fn(),
  readDingTalkOauthConfig: vi.fn(),
}))

vi.mock('ioredis', () => {
  class MockRedis {
    constructor(_url: string, _opts: Record<string, unknown>) {}
    async connect() {}
    on(_event: string, _cb: (...args: unknown[]) => void) {}
    async quit() {}
    disconnect() {}
  }

  return { default: MockRedis }
})

vi.mock('../../src/db/pg', () => ({
  query: pgMocks.query,
  transaction: pgMocks.transaction,
}))

vi.mock('../../src/integrations/dingtalk/client', () => ({
  exchangeCodeForUserAccessToken: clientMocks.exchangeCodeForUserAccessToken,
  fetchDingTalkCurrentUser: clientMocks.fetchDingTalkCurrentUser,
  fetchDingTalkAppAccessToken: clientMocks.fetchDingTalkAppAccessToken,
  getDingTalkUserDetail: clientMocks.getDingTalkUserDetail,
  getDingTalkUserInfoByAuthCode: clientMocks.getDingTalkUserInfoByAuthCode,
  isDingTalkConfigured: clientMocks.isDingTalkConfigured,
  readDingTalkOauthConfig: clientMocks.readDingTalkOauthConfig,
}))

import {
  __resetDingTalkOAuthStateStoreForTests,
  bindDingTalkIdentityToUser,
  exchangeCodeForUser,
  exchangeEnterpriseAuthCodeForUser,
  getDingTalkRuntimeStatus,
  listMissingDingTalkLoginEnv,
} from '../../src/auth/dingtalk-oauth'
import { strictLoginUninstalledRows } from '../utils/strict-login-uninstalled-fixture'
import { deriveUserAccessLockKey } from '../../src/auth/user-access-lock'

const defaultTransactionStatements: string[] = []

function createDefaultTransactionQuery(options: { grant?: boolean | null; identity?: Record<string, unknown> } = {}) {
  const aliasOwners = new Map<string, string>()
  return vi.fn(async (sql: string, params: unknown[] = []) => {
    const statement = String(sql)
    defaultTransactionStatements.push(statement)
    const uninstalled = strictLoginUninstalledRows(statement)
    if (uninstalled !== undefined) return { rows: uninstalled }
    if (/INSERT INTO users/i.test(statement)) {
      return {
        rows: [{
          id: String(params[0]),
          email: String(params[1]),
          name: String(params[2]),
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      }
    }
    if (/INSERT INTO user_login_aliases/i.test(statement)) {
      aliasOwners.set(String(params[2]), String(params[0]))
      return { rows: [] }
    }
    if (/SELECT user_id FROM user_login_aliases/i.test(statement)) {
      const ownerId = aliasOwners.get(String(params[0]))
      return { rows: ownerId ? [{ user_id: ownerId }] : [] }
    }
    if (/FROM users[\s\S]*FOR UPDATE/i.test(statement)) {
      return {
        rows: [{
          id: String(params[0]),
          name: 'Alpha',
          email: 'alpha@example.com',
          username: null,
          mobile: '13800000000',
          activation_status: 'activated',
          is_active: true,
          access_generation: 0,
        }],
      }
    }
    if (/SELECT COALESCE\(role[\s\S]*FROM users/i.test(statement)) {
      return { rows: [{ role: 'user', is_active: true, activation_status: 'activated' }] }
    }
    if (/SELECT enabled[\s\S]*FROM user_external_auth_grants/i.test(statement)) {
      return { rows: options.grant === null ? [] : [{ enabled: options.grant ?? true }] }
    }
    if (/SELECT id,[\s\S]*FROM user_external_identities/i.test(statement)) {
      return { rows: options.identity ? [options.identity] : [] }
    }
    if (/INSERT INTO user_external_identities/i.test(statement)) {
      return { rows: [{ id: 'identity-new' }] }
    }
    if (/INSERT INTO user_external_auth_grants/i.test(statement)) {
      return { rows: [{ local_user_id: String(params[1]) }] }
    }
    if (/UPDATE users[\s\S]*access_generation/i.test(statement)) {
      return { rows: [{ access_generation: 1 }] }
    }
    return { rows: [] }
  })
}

describe('dingtalk oauth login gates', () => {
  beforeEach(async () => {
    vi.unstubAllEnvs()
    defaultTransactionStatements.length = 0
    pgMocks.query.mockReset()
    pgMocks.transaction.mockReset()
    clientMocks.exchangeCodeForUserAccessToken.mockReset()
    clientMocks.fetchDingTalkCurrentUser.mockReset()
    clientMocks.isDingTalkConfigured.mockReset()
    clientMocks.readDingTalkOauthConfig.mockReset()
    clientMocks.exchangeCodeForUserAccessToken.mockResolvedValue({ accessToken: 'dt-access-token' })
    clientMocks.fetchDingTalkCurrentUser.mockResolvedValue({
      openId: 'open-1',
      unionId: 'union-1',
      nick: 'Alpha',
      email: 'alpha@example.com',
      mobile: '13800000000',
      avatarUrl: '',
    })
    clientMocks.fetchDingTalkAppAccessToken.mockReset()
    clientMocks.getDingTalkUserDetail.mockReset()
    clientMocks.getDingTalkUserInfoByAuthCode.mockReset()
    clientMocks.fetchDingTalkAppAccessToken.mockResolvedValue('app-token')
    clientMocks.getDingTalkUserInfoByAuthCode.mockResolvedValue({
      userId: 'emp-1',
      unionId: undefined,
      source: {},
    })
    clientMocks.getDingTalkUserDetail.mockResolvedValue({
      userId: 'emp-1',
      name: 'Alpha',
      unionId: 'union-1',
      email: 'alpha@example.com',
      mobile: '13800000000',
      avatarUrl: '',
      departmentIds: [],
      source: {},
    })
    clientMocks.readDingTalkOauthConfig.mockReturnValue({
      clientId: 'dt-client',
      clientSecret: 'dt-secret',
      redirectUri: 'https://app.example.com/login/dingtalk/callback',
      corpId: 'ding-corp',
      baseUrl: 'https://oapi.dingtalk.com',
    })
    pgMocks.transaction.mockImplementation(
      async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) =>
        callback({
          query: createDefaultTransactionQuery() as unknown as typeof pgMocks.query,
        }),
    )
    await __resetDingTalkOAuthStateStoreForTests()
  })

  it.each(['deleted_at', 'purged_at'])('rejects an identity-linked account marked %s before identity writes', async (marker) => {
    pgMocks.query.mockResolvedValueOnce({ rows: [{
      id: 'user-recycled', email: 'synthetic@example.test', name: 'Synthetic', role: 'user',
      is_active: true, activation_status: 'activated', [marker]: '2026-10-01T00:00:00Z',
    }] })
    await expect(exchangeCodeForUser('synthetic-code')).rejects.toMatchObject({ statusCode: 403, code: 'local_user_disabled' })
    expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
    expect(defaultTransactionStatements.filter(sql => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toEqual([])
    expect(String(pgMocks.query.mock.calls[0][0])).toContain(marker)
  })

  it('uses only existing identities for a directory-selected app even with legacy auto-link and JIT enabled', async () => {
    vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
    vi.stubEnv('DINGTALK_AUTH_AUTO_PROVISION', '1')
    pgMocks.query.mockResolvedValue({ rows: [] })
    await expect(exchangeCodeForUser('code', {
      appKey: 'app', corpId: 'corp', configuredCorp: 'corp', orgId: 'org', connectionId: 'dir',
      strict: false, explicit: false, webLoginRevision: 'r1',
    }, { clientId: 'app', clientSecret: 'synthetic', corpId: 'corp', redirectUri: 'https://staff.example.org/login/dingtalk/callback' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'unlinked_local_user' })
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'directory selection, no grant', selected: true, initial: null, locked: null, allowed: false },
    { name: 'directory selection, revoked grant', selected: true, initial: false, locked: false, allowed: false },
    { name: 'directory selection, grant removed during login', selected: true, initial: true, locked: null, allowed: false },
    { name: 'directory selection, enabled grant', selected: true, initial: true, locked: true, allowed: true },
    { name: 'environment source, no grant', selected: false, initial: null, locked: null, allowed: true },
  ])('$name for an existing identity with legacy grant mode off', async ({ selected, initial, locked, allowed }) => {
    vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', 'false')
    const connectionId = 'a1000000-0000-4000-8000-000000000001'
    const source = { appKey: 'dt-client', corpId: 'ding-corp', configuredCorp: 'ding-corp',
      orgId: 'default', connectionId, strict: false, explicit: false, ...(selected ? { webLoginRevision: 'r1' } : {}) }
    const user = { id: 'learner', email: 'learner@example.test', name: 'Learner', role: 'user', is_active: true, activation_status: 'activated' }
    pgMocks.query.mockResolvedValueOnce({ rows: [user] })
      .mockResolvedValueOnce({ rows: initial === null ? [] : [{ enabled: initial }] })
    const fallback = createDefaultTransactionQuery({ grant: locked, identity: {
      id: 'identity-1', external_key: 'ding-corp:open-1', provider_union_id: 'union-1', provider_open_id: 'open-1', corp_id: 'ding-corp',
    } })
    pgMocks.transaction.mockImplementation(async callback => callback({
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('SELECT singleton FROM directory_web_login')) return { rows: [{ singleton: true }] }
        if (sql.includes('SELECT id FROM directory_integrations WHERE id = $1::uuid')
          || sql.includes('SELECT id::text FROM directory_integrations WHERE provider = $1 AND corp_id = $2 LIMIT 2')) {
          return { rows: [{ id: connectionId }] }
        }
        if (sql.includes('JOIN users u ON u.id = identity.local_user_id')) return { rows: [user] }
        return fallback(sql, params)
      },
    }))
    const login = exchangeCodeForUser('directory-code', source)
    if (allowed) await expect(login).resolves.toMatchObject({ localUserId: 'learner', localUserRole: 'user', isNewUser: false })
    else await expect(login).rejects.toMatchObject({ statusCode: 403, code: 'grant_required' })
    expect(defaultTransactionStatements.some(sql => /INSERT INTO user_external_auth_grants/i.test(sql))).toBe(false)
  })

  it('rejects email-linked login when strict grant mode is enabled and no grant exists', async () => {
    vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
    vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      })
      .mockResolvedValueOnce({ rows: [] })

    await expect(exchangeCodeForUser('code-1')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 403,
      code: 'grant_required',
      message: 'DingTalk login is not enabled for this user',
    })
  })

  it('bootstraps a missing openId for an existing union-linked identity before strict grant rejection', async () => {
    vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
    const txCalls: Array<{ sql: string; params: unknown[] }> = []
    pgMocks.transaction.mockImplementation(async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) => {
      const fallback = createDefaultTransactionQuery({ identity: {
        id: 'identity-1', external_key: 'ding-corp:union-1',
        provider_union_id: 'union-1', provider_open_id: null, corp_id: 'ding-corp',
      } })
      const txQuery = vi.fn(async (sql: string, params: unknown[]) => {
        txCalls.push({ sql: String(sql), params })
        if (String(sql).includes('SELECT local_user_id')) return { rows: [] }
        return fallback(sql, params)
      })
      return callback({ query: txQuery as unknown as typeof pgMocks.query })
    })
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      })
      .mockResolvedValueOnce({ rows: [] })

    await expect(exchangeCodeForUser('code-openid-bootstrap')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 403,
      code: 'grant_required',
      message: 'DingTalk login is not enabled for this user',
    })

    const update = txCalls.find(call => call.sql.includes('UPDATE user_external_identities'))
    expect(update, 'expected rejected login to enrich the missing openId').toBeTruthy()
    expect(update!.sql).toContain('provider_open_id = $5')
    expect(update!.sql).not.toContain('last_login_at')
    expect(update!.sql).toContain("COALESCE(provider_open_id, '') = ''")
    expect(update!.params).toEqual([
      'dingtalk',
      'user-1',
      'ding-corp:open-1',
      'union-1',
      'open-1',
      'ding-corp',
      expect.stringContaining('"openId":"open-1"'),
    ])
  })

  describe('an account that is busy', () => {
    // The key of the account is not granted within the wait of the declaration.
    function busyTransactions(code = '55P03'): Array<{ sql: string; params: unknown[] }> {
      const issued: Array<{ sql: string; params: unknown[] }> = []
      pgMocks.transaction.mockImplementation(async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) => {
        const fallback = createDefaultTransactionQuery()
        const txQuery = vi.fn(async (sql: string, params: unknown[] = []) => {
          issued.push({ sql: String(sql), params })
          if (String(sql).includes('pg_advisory_xact_lock($1::int4, $2::int4)') && params[1] === deriveUserAccessLockKey('user-1')) {
            throw Object.assign(new Error('canceling statement due to lock timeout'), { code })
          }
          return fallback(sql, params)
        })
        return callback({ query: txQuery as unknown as typeof pgMocks.query })
      })
      return issued
    }
    const USER = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', is_active: true, activation_status: 'activated' }
    const wrote = (issued: Array<{ sql: string }>) => issued.filter(({ sql }) => /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(sql) || /FOR UPDATE|FOR SHARE/.test(sql))

    it('a sign-in that would write the identity is answered 409 and told to start again; nothing is locked or written', async () => {
      vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
      vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
      const issued = busyTransactions()
      pgMocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [USER] })
        .mockResolvedValueOnce({ rows: [{ enabled: true }] })

      await expect(exchangeCodeForUser('code-busy')).rejects.toMatchObject({
        name: 'DingTalkLoginPolicyError',
        statusCode: 409,
        code: 'user_access_busy',
        message: 'The account is busy; start the sign-in again.',
      })
      expect(issued.some(({ sql }) => sql.includes('pg_advisory_xact_lock($1::int4, $2::int4)'))).toBe(true)
      expect(wrote(issued)).toEqual([])
    })

    it('a sign-in that is refused stays refused: the identifier is not added this time and the refusal is answered, not the wait', async () => {
      vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
      const issued = busyTransactions()
      pgMocks.query
        .mockResolvedValueOnce({ rows: [USER] })
        .mockResolvedValueOnce({ rows: [] })

      await expect(exchangeCodeForUser('code-busy-refused')).rejects.toMatchObject({
        name: 'DingTalkLoginPolicyError',
        statusCode: 403,
        code: 'grant_required',
      })
      expect(issued.some(({ sql }) => sql.includes('pg_advisory_xact_lock($1::int4, $2::int4)'))).toBe(true)
      expect(wrote(issued)).toEqual([])
    })

    it('a failure of the enrichment that is not a busy account is not swallowed', async () => {
      vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
      // The same statement fails, with a code that is not a wait that ran out.
      busyTransactions('42P01')
      pgMocks.query
        .mockResolvedValueOnce({ rows: [USER] })
        .mockResolvedValueOnce({ rows: [] })

      await expect(exchangeCodeForUser('code-enrich-fails')).rejects.toMatchObject({ code: '42P01' })
    })
  })

  it('does not bootstrap openId when the OAuth identity already belongs to another local user', async () => {
    vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
    const txCalls: Array<{ sql: string; params: unknown[] }> = []
    pgMocks.transaction.mockImplementation(async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) => {
      const fallback = createDefaultTransactionQuery({ identity: {
        id: 'identity-1', external_key: 'ding-corp:union-1',
        provider_union_id: 'union-1', provider_open_id: null, corp_id: 'ding-corp',
      } })
      const txQuery = vi.fn(async (sql: string, params: unknown[]) => {
        txCalls.push({ sql: String(sql), params })
        if (String(sql).includes('SELECT local_user_id')) {
          return { rows: [{ local_user_id: 'other-user' }] }
        }
        return fallback(sql, params)
      })
      return callback({ query: txQuery as unknown as typeof pgMocks.query })
    })
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      })
      .mockResolvedValueOnce({ rows: [] })

    await expect(exchangeCodeForUser('code-openid-conflict')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 409,
      code: 'identity_already_bound',
    })

    expect(txCalls.some(call => call.sql.includes('UPDATE user_external_identities'))).toBe(false)
  })

  // Post-merge review 2026-08-10 P1: readGrantEnabled caught any DB error and returned null,
  // which is the SAME value as "no grant row"; the deny gate is `=== disabled`, so null slipped
  // through and (with DINGTALK_AUTH_REQUIRE_GRANT off — its default) a deprovisioned user with
  // an explicit disabled deny row would log in on a transient read failure. The read now fails
  // CLOSED. These three lock the tri-state: error → deny; absent → allow; disabled → deny.
  it('FAILS CLOSED when the grant read errors — a deprovision deny row cannot be bypassed by a query blip', async () => {
    vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1') // requireGrant defaults OFF — the vulnerable config
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] }) // findIdentityUser: none
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      }) // findUserByEmail
      .mockRejectedValueOnce(new Error('terminating connection due to administrator command')) // grant read blows up

    await expect(exchangeCodeForUser('code-grant-read-fails')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 503,
      code: 'grant_state_unavailable',
    })
    // Fail-closed means nothing downstream ran. Grant/identity writes run on the TRANSACTION
    // client, so assert against its capture (a pgMocks.query check would be vacuous — those
    // INSERTs never touch pgMocks.query).
    expect(defaultTransactionStatements.some((sql) =>
      /INSERT INTO user_external_auth_grants/i.test(sql))).toBe(false)
    expect(defaultTransactionStatements.some((sql) =>
      /UPDATE user_external_identities|INSERT INTO user_external_identities/i.test(sql))).toBe(false)
  })

  it('POSITIVE CONTROL: an ABSENT grant (no row) still logs in under the default non-strict mode', async () => {
    vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1') // requireGrant defaults OFF
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] }) // findIdentityUser: none
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      }) // findUserByEmail
      .mockResolvedValueOnce({ rows: [] }) // grant read → ABSENT (must NOT be treated as denial)

    pgMocks.transaction.mockImplementation(async callback => callback({
      query: createDefaultTransactionQuery({ grant: null }),
    }))
    const result = await exchangeCodeForUser('code-grant-absent')
    expect(result).toMatchObject({ localUserId: 'user-1', isNewUser: false })
    // Absent under non-strict mode creates the grant in the identity transaction.
    expect(defaultTransactionStatements.some((sql) =>
      /INSERT INTO user_external_auth_grants/i.test(sql))).toBe(true)
  })

  it('a DISABLED grant row still denies login with grant_disabled (Rev 4.4 deny gate intact)', async () => {
    vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1') // requireGrant defaults OFF — deny must fire anyway
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] }) // findIdentityUser: none
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      }) // findUserByEmail
      .mockResolvedValueOnce({ rows: [{ enabled: false }] }) // grant read → DISABLED deny row

    await expect(exchangeCodeForUser('code-grant-disabled')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 403,
      code: 'grant_disabled',
    })
    expect(defaultTransactionStatements.some((sql) =>
      /INSERT INTO user_external_auth_grants/i.test(sql))).toBe(false)
  })

  // Post-merge review P2-1: the three tests above take the EMAIL-linked branch (query #1 =
  // findIdentityUser miss). The IDENTITY-direct path has its OWN readGrantState gates — and the
  // deprovision SWEEP writes the deny row while touching no identity rows, so a swept user's
  // next login hits exactly this path. Neutering the identity deny/read gates left all tests
  // green until these. Also P2-2: findIdentityUser itself now fails closed on a read error.
  const IDENTITY_USER = {
    id: 'user-1',
    email: 'alpha@example.com',
    name: 'Alpha',
    role: 'user',
    is_active: true,
    activation_status: 'activated',
  }

  it('identity-direct path: a DISABLED grant denies login (grant_disabled) even with requireGrant OFF', async () => {
    // No-op transaction client so the rejected-login openId enrichment is harmless here.
    pgMocks.transaction.mockImplementation(
      async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) =>
        callback({ query: (async (sql: string) => ({ rows: strictLoginUninstalledRows(sql) ?? [] })) as unknown as typeof pgMocks.query }),
    )
    pgMocks.query
      .mockResolvedValueOnce({ rows: [IDENTITY_USER] }) // findIdentityUser: HIT
      .mockResolvedValueOnce({ rows: [{ enabled: false }] }) // readGrantState → disabled

    await expect(exchangeCodeForUser('code-identity-disabled')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 403,
      code: 'grant_disabled',
    })
  })

  it('identity-direct path: a grant read failure fails CLOSED (grant_state_unavailable)', async () => {
    pgMocks.query
      .mockResolvedValueOnce({ rows: [IDENTITY_USER] }) // findIdentityUser: HIT
      .mockRejectedValueOnce(new Error('terminating connection due to administrator command'))

    await expect(exchangeCodeForUser('code-identity-read-fails')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 503,
      code: 'grant_state_unavailable',
    })
    expect(defaultTransactionStatements.some((sql) =>
      /INSERT INTO user_external_auth_grants|user_external_identities/i.test(sql))).toBe(false)
  })

  it('findIdentityUser fails CLOSED on a read error — no fall-through to email/provision (P2-2)', async () => {
    vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
    vi.stubEnv('DINGTALK_AUTH_AUTO_PROVISION', '1')
    vi.stubEnv('DINGTALK_ALLOWED_CORP_IDS', 'ding-corp')
    pgMocks.query.mockRejectedValueOnce(new Error('terminating connection due to administrator command')) // findIdentityUser blows up

    await expect(exchangeCodeForUser('code-identity-lookup-fails')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 503,
      code: 'grant_state_unavailable',
    })
    // Fail-closed and DISCRIMINATING (review NIT): exactly ONE query ran — findIdentityUser —
    // and it threw. Under the fail-open mutation control reaches findUserByEmail (a 2nd query),
    // so this call-count is what actually proves no fall-through to email-link/auto-provision.
    expect(pgMocks.query).toHaveBeenCalledTimes(1)
  })

  it('allows email-linked login when strict grant mode is enabled and grant is present', async () => {
    vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
    vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      })
      .mockResolvedValueOnce({ rows: [{ enabled: true }] })

    const result = await exchangeCodeForUser('code-2')

    expect(result).toMatchObject({
      localUserId: 'user-1',
      localUserEmail: 'alpha@example.com',
      isNewUser: false,
    })
    expect(pgMocks.query.mock.calls.some((call) => String(call[0]).includes('INSERT INTO user_external_auth_grants'))).toBe(false)
  })

  it('disables auto-provision when strict grant mode is enabled', async () => {
    vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
    vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
    vi.stubEnv('DINGTALK_AUTH_AUTO_PROVISION', '1')
    clientMocks.fetchDingTalkCurrentUser.mockResolvedValue({
      openId: 'open-2',
      unionId: 'union-2',
      nick: 'Beta',
      email: 'beta@example.com',
      mobile: '13900000000',
      avatarUrl: '',
    })
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })

    await expect(exchangeCodeForUser('code-3')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 403,
      code: 'unlinked_enabled_local_user',
      message: 'DingTalk account is not linked to an enabled local user',
    })
  })

  it('refuses auto-provision when DINGTALK_ALLOWED_CORP_IDS is unset (unscoped allowlist guard, DT-HARDEN-09)', async () => {
    vi.stubEnv('DINGTALK_AUTH_AUTO_PROVISION', '1')
    // DINGTALK_ALLOWED_CORP_IDS deliberately left unset: isDingTalkCorpAllowed
    // is permissive when empty, so auto-provision must refuse to create a
    // local user rather than silently onboard any corp's OAuth user.
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] }) // findIdentityUser: no existing identity link

    await expect(exchangeCodeForUser('code-4')).rejects.toMatchObject({
      name: 'DingTalkLoginPolicyError',
      statusCode: 403,
      code: 'unlinked_local_user',
      message: 'DingTalk account is not linked to a local user',
    })
    expect(pgMocks.query.mock.calls.some((call) => String(call[0]).includes('INSERT INTO users'))).toBe(false)
  })

  it.each([
    ['strict grant mode', { DINGTALK_AUTH_REQUIRE_GRANT: '1', DINGTALK_AUTH_AUTO_LINK_EMAIL: '1' }, 'unlinked_enabled_local_user', 'DingTalk account is not linked to an enabled local user'],
    ['auto-provision off', {}, 'unlinked_local_user', 'DingTalk account is not linked to a local user'],
    ['auto-provision without an allowlist', { DINGTALK_AUTH_AUTO_PROVISION: '1' }, 'unlinked_local_user', 'DingTalk account is not linked to a local user'],
  ])('an unlinked scan (%s) is refused with a message that carries no profile value', async (_label, env, code, message) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
    const syntheticEmail = 'marker-unlinked@example.test'
    clientMocks.fetchDingTalkCurrentUser.mockResolvedValue({
      openId: 'open-unlinked',
      unionId: 'union-unlinked',
      nick: 'Synthetic Unlinked',
      email: syntheticEmail,
      mobile: '13900000077',
      avatarUrl: '',
    })
    pgMocks.query.mockResolvedValue({ rows: [] })

    const refusal = await exchangeCodeForUser('code-unlinked').catch((caught: unknown) => caught)
    expect(refusal).toMatchObject({ name: 'DingTalkLoginPolicyError', statusCode: 403, code, message })
    const text = String((refusal as Error).message)
    for (const value of [syntheticEmail, '13900000077', 'union-unlinked', 'open-unlinked', 'Synthetic Unlinked']) {
      expect(text).not.toContain(value)
    }
    expect(pgMocks.query.mock.calls.some((call) => String(call[0]).includes('INSERT INTO users'))).toBe(false)
  })

  it('auto-provisions a local user when DINGTALK_ALLOWED_CORP_IDS is configured (existing behavior unaffected)', async () => {
    vi.stubEnv('DINGTALK_AUTH_AUTO_PROVISION', '1')
    vi.stubEnv('DINGTALK_ALLOWED_CORP_IDS', 'ding-corp')
    pgMocks.query
      .mockResolvedValueOnce({ rows: [] }) // findIdentityUser: no existing identity link
      .mockResolvedValueOnce({ rows: [] }) // findUserByEmail: no conflicting local account
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-new',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
          activation_status: 'activated',
        }],
      }) // INSERT INTO users

    const result = await exchangeCodeForUser('code-5')

    expect(result).toMatchObject({
      localUserId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
      localUserEmail: 'alpha@example.com',
      isNewUser: true,
    })
    expect(defaultTransactionStatements.some((statement) => statement.includes('INSERT INTO users'))).toBe(true)
  })

  it('does not supersede evidence for an idempotent explicit bind', async () => {
    const txCalls: Array<{ sql: string; params: unknown[] }> = []
    pgMocks.transaction.mockImplementation(async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) => {
      const fallback = createDefaultTransactionQuery()
      const txQuery = vi.fn(async (sql: string, params: unknown[]) => {
        const statement = String(sql)
        txCalls.push({ sql: statement, params })
        if (statement.includes('SELECT local_user_id')) return { rows: [] }
        if (
          statement.includes('SELECT id,')
          && statement.includes('FROM user_external_identities')
        ) {
          return {
            rows: [{
              id: 'identity-1',
              external_key: 'ding-corp:open-1',
              provider_union_id: 'union-1',
              provider_open_id: 'open-1',
              corp_id: 'ding-corp',
            }],
          }
        }
        if (statement.includes('INSERT INTO user_external_auth_grants')) {
          return { rows: [] }
        }
        return fallback(sql, params)
      })
      return callback({ query: txQuery as unknown as typeof pgMocks.query })
    })

    await bindDingTalkIdentityToUser({
      localUserId: 'user-1',
      boundBy: 'user-1',
      enableGrant: true,
      dtUser: {
        openId: 'open-1',
        unionId: 'union-1',
        nick: 'Alpha',
      },
    })

    expect(txCalls.some((call) => call.sql.includes('UPDATE user_external_identities'))).toBe(true)
    expect(txCalls.some((call) => call.sql.includes('UPDATE directory_deprovision_events'))).toBe(false)
    expect(txCalls.some((call) => /UPDATE users[\s\S]*access_generation/.test(call.sql))).toBe(false)
  })

  it('supersedes evidence when an explicit bind changes the canonical identity', async () => {
    const txCalls: Array<{ sql: string; params: unknown[] }> = []
    pgMocks.transaction.mockImplementation(async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) => {
      const fallback = createDefaultTransactionQuery()
      const txQuery = vi.fn(async (sql: string, params: unknown[]) => {
        const statement = String(sql)
        txCalls.push({ sql: statement, params })
        if (statement.includes('SELECT local_user_id')) return { rows: [] }
        if (
          statement.includes('SELECT id,')
          && statement.includes('FROM user_external_identities')
        ) {
          return {
            rows: [{
              id: 'identity-1',
              external_key: 'ding-corp:old-open',
              provider_union_id: 'old-union',
              provider_open_id: 'old-open',
              corp_id: 'ding-corp',
            }],
          }
        }
        if (statement.includes('INSERT INTO user_external_auth_grants')) {
          return { rows: [] }
        }
        return fallback(sql, params)
      })
      return callback({ query: txQuery as unknown as typeof pgMocks.query })
    })

    await bindDingTalkIdentityToUser({
      localUserId: 'user-1',
      boundBy: 'admin-1',
      enableGrant: true,
      dtUser: {
        openId: 'open-1',
        unionId: 'union-1',
        nick: 'Alpha',
      },
    })

    const lockIndex = txCalls.findIndex((call) => /FROM users[\s\S]*FOR UPDATE/.test(call.sql))
    const identityWriteIndex = txCalls.findIndex((call) => call.sql.includes('UPDATE user_external_identities'))
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(identityWriteIndex).toBeGreaterThan(lockIndex)
    expect(txCalls.some((call) => call.sql.includes('UPDATE directory_deprovision_events'))).toBe(true)
    expect(txCalls.some((call) => call.sql.includes('access_generation = COALESCE'))).toBe(true)
  })

  it('reports runtime status with grant mode and allowlist details', () => {
    vi.stubEnv('DINGTALK_CLIENT_ID', 'dt-client')
    vi.stubEnv('DINGTALK_CLIENT_SECRET', 'dt-secret')
    vi.stubEnv('DINGTALK_REDIRECT_URI', 'https://app.example.com/login/dingtalk/callback')
    vi.stubEnv('DINGTALK_CORP_ID', 'ding-corp')
    vi.stubEnv('DINGTALK_ALLOWED_CORP_IDS', 'ding-corp, ding-corp-2')
    vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
    vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '0')
    vi.stubEnv('DINGTALK_AUTH_AUTO_PROVISION', '0')

    expect(getDingTalkRuntimeStatus()).toEqual({
      configured: true,
      available: true,
      corpId: 'ding-corp',
      allowedCorpIds: ['ding-corp', 'ding-corp-2'],
      requireGrant: true,
      autoLinkEmail: false,
      autoProvision: false,
      unavailableReason: null,
      missingEnv: [],
    })
  })

  it('reports a machine-friendly reason when corpId is blocked by the allowlist', () => {
    vi.stubEnv('DINGTALK_CLIENT_ID', 'dt-client')
    vi.stubEnv('DINGTALK_CLIENT_SECRET', 'dt-secret')
    vi.stubEnv('DINGTALK_REDIRECT_URI', 'https://app.example.com/login/dingtalk/callback')
    vi.stubEnv('DINGTALK_CORP_ID', 'ding-corp-blocked')
    vi.stubEnv('DINGTALK_ALLOWED_CORP_IDS', 'ding-corp-allowed')

    expect(getDingTalkRuntimeStatus()).toMatchObject({
      configured: true,
      available: false,
      corpId: 'ding-corp-blocked',
      allowedCorpIds: ['ding-corp-allowed'],
      unavailableReason: 'corp_not_allowed',
      missingEnv: [],
    })
  })

  describe('#6467 missingEnv lists every missing login env NAME, never a value', () => {
    const CLIENT_ID = 'DINGTALK_CLIENT_ID|DINGTALK_APP_KEY'
    const CLIENT_SECRET = 'DINGTALK_CLIENT_SECRET|DINGTALK_APP_SECRET'
    const REDIRECT_URI = 'DINGTALK_REDIRECT_URI'
    const VALUES = {
      clientId: 'value-client-id-6467',
      clientSecret: 'value-client-secret-6467',
      redirectUri: 'https://value-host-6467.example.com/login/dingtalk/callback',
    }

    function stubLoginEnv(present: { clientId: boolean; clientSecret: boolean; redirectUri: boolean }) {
      // Blank counts as unset (readStringEnv trims); stub every name so the host env cannot leak in.
      for (const key of [
        'DINGTALK_CLIENT_ID', 'DINGTALK_APP_KEY',
        'DINGTALK_CLIENT_SECRET', 'DINGTALK_APP_SECRET',
        'DINGTALK_REDIRECT_URI', 'DINGTALK_CORP_ID', 'DINGTALK_ALLOWED_CORP_IDS',
      ]) vi.stubEnv(key, '')
      if (present.clientId) vi.stubEnv('DINGTALK_CLIENT_ID', VALUES.clientId)
      if (present.clientSecret) vi.stubEnv('DINGTALK_CLIENT_SECRET', VALUES.clientSecret)
      if (present.redirectUri) vi.stubEnv('DINGTALK_REDIRECT_URI', VALUES.redirectUri)
    }

    it.each([
      [{ clientId: false, clientSecret: false, redirectUri: false }, 'missing_client_id', [CLIENT_ID, CLIENT_SECRET, REDIRECT_URI]],
      [{ clientId: false, clientSecret: true, redirectUri: true }, 'missing_client_id', [CLIENT_ID]],
      [{ clientId: true, clientSecret: false, redirectUri: true }, 'missing_client_secret', [CLIENT_SECRET]],
      [{ clientId: true, clientSecret: true, redirectUri: false }, 'missing_redirect_uri', [REDIRECT_URI]],
      [{ clientId: false, clientSecret: false, redirectUri: true }, 'missing_client_id', [CLIENT_ID, CLIENT_SECRET]],
      [{ clientId: false, clientSecret: true, redirectUri: false }, 'missing_client_id', [CLIENT_ID, REDIRECT_URI]],
      [{ clientId: true, clientSecret: false, redirectUri: false }, 'missing_client_secret', [CLIENT_SECRET, REDIRECT_URI]],
      [{ clientId: true, clientSecret: true, redirectUri: true }, null, []],
    ] as const)('present=%j -> reason %s, missingEnv %j', (present, reason, missingEnv) => {
      stubLoginEnv(present)
      const status = getDingTalkRuntimeStatus()
      expect(status.unavailableReason).toBe(reason)
      expect(status.missingEnv).toEqual(missingEnv)
      expect(status.configured).toBe(missingEnv.length === 0)
      expect(listMissingDingTalkLoginEnv(present)).toEqual(missingEnv)
      const serialized = JSON.stringify(status.missingEnv)
      for (const value of Object.values(VALUES)) expect(serialized).not.toContain(value)
    })

    it('accepts the alias names and treats whitespace-only values as missing', () => {
      stubLoginEnv({ clientId: false, clientSecret: false, redirectUri: false })
      vi.stubEnv('DINGTALK_APP_KEY', 'value-alias-key-6467')
      vi.stubEnv('DINGTALK_APP_SECRET', 'value-alias-secret-6467')
      vi.stubEnv('DINGTALK_REDIRECT_URI', '   ')
      const status = getDingTalkRuntimeStatus()
      expect(status.unavailableReason).toBe('missing_redirect_uri')
      expect(status.missingEnv).toEqual([REDIRECT_URI])
    })

    it('corp_not_allowed reports an empty missingEnv (all three names are set)', () => {
      stubLoginEnv({ clientId: true, clientSecret: true, redirectUri: true })
      vi.stubEnv('DINGTALK_CORP_ID', 'value-corp-blocked-6467')
      vi.stubEnv('DINGTALK_ALLOWED_CORP_IDS', 'value-corp-allowed-6467')
      const status = getDingTalkRuntimeStatus()
      expect(status.unavailableReason).toBe('corp_not_allowed')
      expect(status.missingEnv).toEqual([])
    })
  })

  describe('E1 exchangeEnterpriseAuthCodeForUser (container 免登)', () => {
    it('resolves via unionId (user/get fallback) and applies the grant gate identically', async () => {
      vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
      vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
      pgMocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{
            id: 'user-1',
            email: 'alpha@example.com',
            name: 'Alpha',
            role: 'user',
            is_active: true,
            activation_status: 'activated',
          }],
        })
        .mockResolvedValueOnce({ rows: [{ enabled: true }] })

      const result = await exchangeEnterpriseAuthCodeForUser('auth-code-1')

      expect(clientMocks.fetchDingTalkAppAccessToken).toHaveBeenCalledTimes(1)
      expect(clientMocks.getDingTalkUserInfoByAuthCode).toHaveBeenCalledWith('app-token', 'auth-code-1', expect.anything())
      expect(clientMocks.getDingTalkUserDetail).toHaveBeenCalledWith('app-token', 'emp-1', expect.anything())
      expect(clientMocks.exchangeCodeForUserAccessToken).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        localUserId: 'user-1',
        localUserEmail: 'alpha@example.com',
        isNewUser: false,
      })
      expect(result.dingtalkUser.unionId).toBe('union-1')
      expect(result.dingtalkUser.openId).toBeUndefined()
    })

    it('a container sign-in whose account is busy is answered 409 and told to start again', async () => {
      vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
      vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
      // The key of the account is not granted within the wait of the declaration.
      pgMocks.transaction.mockImplementation(async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) => {
        const fallback = createDefaultTransactionQuery()
        const txQuery = vi.fn(async (sql: string, params: unknown[] = []) => {
          if (String(sql).includes('pg_advisory_xact_lock($1::int4, $2::int4)') && params[1] === deriveUserAccessLockKey('user-1')) {
            throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
          }
          return fallback(sql, params)
        })
        return callback({ query: txQuery as unknown as typeof pgMocks.query })
      })
      pgMocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', is_active: true, activation_status: 'activated' }] })
        .mockResolvedValueOnce({ rows: [{ enabled: true }] })

      await expect(exchangeEnterpriseAuthCodeForUser('auth-code-busy')).rejects.toMatchObject({
        name: 'DingTalkLoginPolicyError',
        statusCode: 409,
        code: 'user_access_busy',
      })
    })

    it('upsert is non-destructive for the container surface (hasOpenId=false, openId param null)', async () => {
      vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
      vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
      const txCalls: Array<{ sql: string; params: unknown[] }> = []
      pgMocks.transaction.mockImplementation(async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) => {
        const fallback = createDefaultTransactionQuery()
        const txQuery = vi.fn(async (sql: string, params: unknown[]) => {
          txCalls.push({ sql: String(sql), params })
          if (
            String(sql).includes('SELECT id,')
            && String(sql).includes('FROM user_external_identities')
          ) {
            return {
              rows: [{
                id: 'identity-1',
                external_key: 'ding-corp:union-1',
                provider_union_id: 'union-1',
                provider_open_id: null,
                corp_id: 'ding-corp',
              }],
            }
          }
          return fallback(sql, params)
        })
        return callback({ query: txQuery as unknown as typeof pgMocks.query })
      })
      pgMocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{
            id: 'user-1',
            email: 'alpha@example.com',
            name: 'Alpha',
            role: 'user',
            is_active: true,
            activation_status: 'activated',
          }],
        })
        .mockResolvedValueOnce({ rows: [{ enabled: true }] })

      await exchangeEnterpriseAuthCodeForUser('auth-code-2')

      const update = txCalls.find(call => call.sql.includes('UPDATE user_external_identities'))
      expect(update, 'expected identity UPDATE').toBeTruthy()
      expect(update!.sql).toContain('CASE WHEN $8::boolean')
      expect(update!.params[4]).toBeNull()
      expect(update!.params[7]).toBe(false)
    })

    it('keeps a missing identity corp and its existing evidence and generation on a same-person container login', async () => {
      vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
      vi.stubEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', '1')
      const txCalls: Array<{ sql: string; params: unknown[] }> = []
      pgMocks.transaction.mockImplementation(async (callback: (client: { query: typeof pgMocks.query }) => Promise<unknown>) => {
        const fallback = createDefaultTransactionQuery()
        const txQuery = vi.fn(async (sql: string, params: unknown[]) => {
          const statement = String(sql)
          txCalls.push({ sql: statement, params })
          if (
            statement.includes('SELECT id,')
            && statement.includes('FROM user_external_identities')
          ) {
            return {
              rows: [{
                id: 'identity-1',
                external_key: 'ding-corp:union-1',
                provider_union_id: 'union-1',
                provider_open_id: null,
                corp_id: null,
              }],
            }
          }
          return fallback(sql, params)
        })
        return callback({ query: txQuery as unknown as typeof pgMocks.query })
      })
      pgMocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{
            id: 'user-1',
            email: 'alpha@example.com',
            name: 'Alpha',
            role: 'user',
            is_active: true,
            activation_status: 'activated',
          }],
        })
        .mockResolvedValueOnce({ rows: [{ enabled: true }] })

      const result = await exchangeEnterpriseAuthCodeForUser('auth-code-existing-person')
      expect(result.localUserId).toBe('user-1')
      const identity = txCalls.find(call => call.sql.includes('UPDATE user_external_identities'))
      expect(identity?.params[2]).toBe('ding-corp:union-1')
      expect(identity?.params[5]).toBeNull()

      expect(
        txCalls.some((call) =>
          call.sql.includes('UPDATE directory_deprovision_events')),
      ).toBe(false)
      expect(
        txCalls.some((call) =>
          /UPDATE users[\s\S]*access_generation/.test(call.sql)),
      ).toBe(false)
    })

    it('proceeds on user/get failure when getuserinfo already carried unionid', async () => {
      vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
      clientMocks.getDingTalkUserInfoByAuthCode.mockResolvedValue({ userId: 'emp-2', unionId: 'union-9', source: {} })
      clientMocks.getDingTalkUserDetail.mockRejectedValue(new Error('boom'))
      pgMocks.query
        .mockResolvedValueOnce({
          rows: [{
            id: 'user-9',
            email: 'nine@example.com',
            name: 'Nine',
            role: 'user',
            is_active: true,
            activation_status: 'activated',
          }],
        })
        .mockResolvedValueOnce({ rows: [{ enabled: true }] })

      pgMocks.transaction.mockImplementation(async callback => callback({
        query: createDefaultTransactionQuery({ identity: {
          id: 'identity-9', external_key: 'ding-corp:union-9',
          provider_union_id: 'union-9', provider_open_id: null, corp_id: 'ding-corp',
        } }),
      }))
      const result = await exchangeEnterpriseAuthCodeForUser('auth-code-3')
      expect(result.dingtalkUser.unionId).toBe('union-9')
      expect(result.dingtalkUser.nick).toBe('dingtalk-emp-2')
    })

    it('hard-fails with identity_key_unavailable when no unionId can be resolved', async () => {
      clientMocks.getDingTalkUserInfoByAuthCode.mockResolvedValue({ userId: 'emp-3', unionId: undefined, source: {} })
      clientMocks.getDingTalkUserDetail.mockResolvedValue({
        userId: 'emp-3', name: 'NoUnion', unionId: undefined, departmentIds: [], source: {},
      })

      await expect(exchangeEnterpriseAuthCodeForUser('auth-code-4')).rejects.toMatchObject({
        name: 'DingTalkLoginPolicyError',
        statusCode: 502,
        code: 'identity_key_unavailable',
      })
      expect(pgMocks.query).not.toHaveBeenCalled()
    })

    it('keeps the unlinked gate semantics for container logins', async () => {
      vi.stubEnv('DINGTALK_AUTH_REQUIRE_GRANT', '1')
      pgMocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })

      await expect(exchangeEnterpriseAuthCodeForUser('auth-code-5')).rejects.toMatchObject({
        name: 'DingTalkLoginPolicyError',
        statusCode: 403,
      })
    })
  })
})
