import { beforeEach, describe, expect, it, vi } from 'vitest'
import { expectedExclusiveDeclaration } from '../helpers/user-access-declaration'

const pgMocks = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
}))

// An unbind reads the holder of the binding on the pool before its transaction, to declare it. That
// read is answered here, apart from the queued answers of the reads the cases are about.
const holderReadAhead = vi.hoisted(() => ({ userId: 'user-1' as string | null, calls: [] as unknown[][] }))
const HOLDER_READ_AHEAD = /^\s*SELECT l\.local_user_id\s+FROM directory_account_links l\s+WHERE l\.directory_account_id = \$1\s+LIMIT 1\s*$/

const authRuntimeMocks = vi.hoisted(() => ({
  getBcryptSaltRounds: vi.fn(() => 10),
}))

const inviteLedgerMocks = vi.hoisted(() => ({
  recordInvite: vi.fn(),
}))

const inviteTokenMocks = vi.hoisted(() => ({
  issueInviteToken: vi.fn(() => 'invite-token-fixed'),
}))

vi.mock('../../src/db/pg', () => ({
  query: (sql: string, params?: unknown[]) => {
    if (HOLDER_READ_AHEAD.test(String(sql))) {
      holderReadAhead.calls.push(params ?? [])
      return Promise.resolve({ rows: holderReadAhead.userId === null ? [] : [{ local_user_id: holderReadAhead.userId }] })
    }
    return pgMocks.query(sql, params)
  },
  transaction: pgMocks.transaction,
}))

vi.mock('../../src/security/auth-runtime-config', () => ({
  getBcryptSaltRounds: authRuntimeMocks.getBcryptSaltRounds,
}))

vi.mock('../../src/auth/invite-ledger', () => ({
  recordInvite: inviteLedgerMocks.recordInvite,
}))

vi.mock('../../src/auth/invite-tokens', () => ({
  issueInviteToken: inviteTokenMocks.issueInviteToken,
}))

import {
  DirectoryConflictError,
  DirectoryNotFoundError,
  DirectoryValidationError,
  __directorySyncInternalsForTests,
  admitDirectoryAccountUser,
  batchAdmitDirectoryAccountUsers,
  batchBindDirectoryAccounts,
  batchUnbindDirectoryAccounts,
  bindDirectoryAccount,
  unbindDirectoryAccount,
} from '../../src/directory/directory-sync'
import { strictLoginUninstalledRows } from '../utils/strict-login-uninstalled-fixture'

/** RFC connection id. Legacy grant admission rejects any other shape before it reads the witness. */
const CONNECTION_ID = '22222222-2222-4222-8222-222222222222'
import { LOGIN_NAME_RULE_MESSAGE, LoginNameRuleError } from '../../src/auth/login-name-rule'
import { PasswordPolicyError } from '../../src/auth/password-policy-error'

// Reads the value the directory_account_links upsert writes for one column, from the SQL text
// (the review note is a literal in the statement, not a bound parameter).
function readLinkUpsertColumnValue(calls: unknown[][], column: string): string | undefined {
  const sql = calls
    .map(([text]) => String(text))
    .find((text) => text.includes('INSERT INTO directory_account_links'))
  if (!sql) return undefined
  const match = /INSERT INTO directory_account_links\s*\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*?)\)\s*ON CONFLICT/.exec(sql)
  if (!match) return undefined
  const columns = match[1].split(',').map((part) => part.trim())
  const values = match[2].split(',').map((part) => part.trim())
  if (columns.length !== values.length) return undefined
  const index = columns.indexOf(column)
  return index >= 0 ? values[index] : undefined
}

function readLinkUpsertSql(calls: unknown[][]): string {
  return calls.map(([text]) => String(text)).find((text) => text.includes('INSERT INTO directory_account_links')) ?? ''
}

describe('bindDirectoryAccount', () => {
  function installTransactionMock(
    clientQuery: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>,
    accountOverrides: Record<string, unknown> = {},
    missingAccountIds: ReadonlySet<string> = new Set(),
  ): void {
    const aliasOwners = new Map<string, string>()
    pgMocks.transaction.mockImplementation(async (handler) => handler({
      query: async (sql: string, params?: unknown[]) => {
        const uninstalled = strictLoginUninstalledRows(String(sql))
        if (uninstalled !== undefined) return { rows: uninstalled }
        if (/INSERT INTO user_login_aliases/i.test(String(sql))) {
          aliasOwners.set(String(params?.[2] ?? ''), String(params?.[0] ?? ''))
          return { rows: [] as Array<Record<string, unknown>> }
        }
        if (/SELECT user_id FROM user_login_aliases/i.test(String(sql))) {
          const ownerId = aliasOwners.get(String(params?.[0] ?? ''))
          return { rows: (ownerId ? [{ user_id: ownerId }] : []) as Array<Record<string, unknown>> }
        }
        if (/FROM directory_accounts account\s+JOIN directory_integrations integration/.test(String(sql))) {
          const accountId = String(params?.[0] ?? 'account-1')
          if (missingAccountIds.has(accountId)) return { rows: [] }
          return {
            rows: [{
              id: accountId,
              integration_id: CONNECTION_ID,
              provider: 'dingtalk',
              corp_id: 'dingcorp',
              external_user_id: '0447654442691174',
              union_id: 'union-1',
              open_id: 'open-1',
              external_key: 'union-1',
              name: '林岚',
              email: null,
              mobile: '13900001234',
              is_active: true,
              integration_provider: 'dingtalk',
              integration_corp_id: 'dingcorp',
              ...accountOverrides,
            }],
          }
        }
        if (/FROM users[\s\S]*FOR UPDATE/.test(String(sql))) {
          const userId = String(params?.[0] ?? 'user-1')
          return {
            rows: [{
              id: userId,
              name: userId === 'user-1' ? 'Alpha' : 'Previous User',
              email: userId === 'user-1' ? 'alpha@example.com' : `${userId}@example.com`,
              username: null,
              mobile: null,
              activation_status: 'activated',
              is_active: true,
              access_generation: 0,
            }],
          }
        }
        if (/UPDATE users[\s\S]*access_generation/.test(String(sql))) {
          return { rows: [{ access_generation: 1 }] }
        }
        return clientQuery(sql, params)
      },
    }))
  }

  beforeEach(() => {
    pgMocks.query.mockReset()
    pgMocks.transaction.mockReset()
    holderReadAhead.userId = 'user-1'
    holderReadAhead.calls.length = 0
    inviteLedgerMocks.recordInvite.mockReset()
    inviteLedgerMocks.recordInvite.mockResolvedValue(null)
    inviteTokenMocks.issueInviteToken.mockReset()
    inviteTokenMocks.issueInviteToken.mockReturnValue('invite-token-fixed')
  })

  it('writes an auth-compatible DingTalk identity and linked directory mapping', async () => {
    // W4-PRE-1b: applyDirectoryAccountBindInTransaction now ALSO resolves the account's org
    // (`SELECT org_id FROM directory_integrations`), captures any PRIOR holder of this account
    // (`SELECT local_user_id FROM directory_account_links ... link_status = 'linked'`), and
    // upserts `user_orgs` at the end — a SQL-text-inspecting closure (matching the
    // "allows union-only pre-binding" test's existing precedent below) is robust to the added
    // call count/order; a positional `mockResolvedValueOnce` chain is not.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      if (/SELECT local_user_id\s+FROM directory_account_links/.test(String(sql))) {
        return { rows: [] } // no prior holder — this is a fresh bind
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery)
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-1',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          account_name: '林岚',
          account_email: null,
          account_mobile: '13900001234',
          account_is_active: true,
          account_updated_at: '2026-04-11T08:00:00.000Z',
          link_status: 'linked',
          match_strategy: 'manual_admin',
          reviewed_by: 'admin-1',
          review_note: null,
          link_updated_at: '2026-04-11T08:00:00.000Z',
          local_user_id: 'user-1',
          local_user_email: 'alpha@example.com',
          local_user_name: 'Alpha',
          department_paths: ['DingTalk CN'],
        }],
      })

    const result = await bindDirectoryAccount('account-1', {
      localUserRef: 'alpha@example.com',
      adminUserId: 'admin-1',
      enableDingTalkGrant: true,
    })

    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_external_identities'),
      expect.arrayContaining([
        'dingtalk',
        'dingcorp:open-1',
        'union-1',
        'open-1',
        'dingcorp',
        'user-1',
      ]),
    )
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_external_auth_grants'),
      ['dingtalk', 'user-1', 'admin-1'],
    )
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO directory_account_links'),
      ['account-1', 'user-1', 'admin-1'],
    )
    // A manual bind clears the review note (insert and upsert), so a later non-linked state does
    // not look like an admin unbind to the review queue's bulk selection.
    expect(readLinkUpsertColumnValue(clientQuery.mock.calls, 'link_status')).toBe("'linked'")
    expect(readLinkUpsertColumnValue(clientQuery.mock.calls, 'review_note')).toBe('NULL')
    expect(readLinkUpsertSql(clientQuery.mock.calls)).toMatch(/review_note = EXCLUDED\.review_note/)
    // W4-PRE-1b item A: same-transaction membership upsert for the newly-bound holder.
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_orgs'),
      ['user-1', 'default'],
    )
    expect(result).toMatchObject({
      account: {
        id: 'account-1',
        linkStatus: 'linked',
        matchStrategy: 'manual_admin',
        localUser: {
          id: 'user-1',
          email: 'alpha@example.com',
        },
      },
      previousLocalUser: null,
    })
  })

  it('rejects pre-binding when DingTalk identifiers are missing', async () => {
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: null,
          open_id: null,
          external_key: '0447654442691174',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
        }],
      })

    await expect(bindDirectoryAccount('account-1', {
      localUserRef: 'alpha@example.com',
      adminUserId: 'admin-1',
      enableDingTalkGrant: true,
    })).rejects.toThrow('cannot be pre-bound')

    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  it('rejects enabling DingTalk grant when a corp-scoped directory account is missing openId', async () => {
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: null,
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
        }],
      })

    await expect(bindDirectoryAccount('account-1', {
      localUserRef: 'alpha@example.com',
      adminUserId: 'admin-1',
      enableDingTalkGrant: true,
    })).rejects.toThrow('missing DingTalk openId')

    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  it('allows union-only pre-binding when DingTalk grant is disabled', async () => {
    // W4-PRE-1: createDirectoryAdmittedUserInTransaction now resolves the admission org via
    // `SELECT org_id FROM directory_integrations WHERE id = $1` (§3.3) before writing user_orgs.
    // Tests that never reach admission (bind/unbind) never hit this branch, so this is a
    // superset of the previous always-empty-rows default, not a behavior change for them.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery, { open_id: null })
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: null,
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-1',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: null,
          external_key: 'union-1',
          account_name: '林岚',
          account_email: null,
          account_mobile: '13900001234',
          account_is_active: true,
          account_updated_at: '2026-04-11T08:00:00.000Z',
          link_status: 'linked',
          match_strategy: 'manual_admin',
          reviewed_by: 'admin-1',
          review_note: null,
          link_updated_at: '2026-04-11T08:00:00.000Z',
          local_user_id: 'user-1',
          local_user_email: 'alpha@example.com',
          local_user_name: 'Alpha',
          department_paths: ['DingTalk CN'],
        }],
      })

    const result = await bindDirectoryAccount('account-1', {
      localUserRef: 'alpha@example.com',
      adminUserId: 'admin-1',
      enableDingTalkGrant: false,
    })

    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_external_identities'),
      expect.arrayContaining([
        'dingtalk',
        'union-1',
        'union-1',
        null,
        'dingcorp',
        'user-1',
      ]),
    )
    expect(clientQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_external_auth_grants'),
      expect.anything(),
    )
    expect(result.account.localUser?.id).toBe('user-1')
  })

  it('fails closed when a mobile binding reference matches multiple local users', async () => {
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'user-1',
            email: null,
            username: 'liqing',
            mobile: '13900001234',
            name: '李青',
            role: 'user',
            is_active: true,
          },
          {
            id: 'user-2',
            email: null,
            username: 'linlan',
            mobile: '139 0000 1234',
            name: '林岚',
            role: 'user',
            is_active: true,
          },
        ],
      })

    await expect(bindDirectoryAccount('account-1', {
      localUserRef: '139 0000 1234',
      adminUserId: 'admin-1',
      enableDingTalkGrant: true,
    })).rejects.toThrow('Local user reference is ambiguous')

    expect(pgMocks.query).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('LIMIT 2'),
      ['139 0000 1234', '139 0000 1234', '13900001234'],
    )
    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  it('fails closed when a binding reference matches different users across account fields', async () => {
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'user-1',
            email: 'shared@example.com',
            username: 'liqing',
            mobile: '13900001234',
            name: '李青',
            role: 'user',
            is_active: true,
          },
          {
            id: 'user-2',
            email: null,
            username: 'shared@example.com',
            mobile: '13900004567',
            name: '林岚',
            role: 'user',
            is_active: true,
          },
        ],
      })

    await expect(bindDirectoryAccount('account-1', {
      localUserRef: 'shared@example.com',
      adminUserId: 'admin-1',
      enableDingTalkGrant: true,
    })).rejects.toThrow('Local user reference is ambiguous')

    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  it('prefers an exact local user id over cross-field identifier ambiguity', async () => {
    // W4-PRE-1: createDirectoryAdmittedUserInTransaction now resolves the admission org via
    // `SELECT org_id FROM directory_integrations WHERE id = $1` (§3.3) before writing user_orgs.
    // Tests that never reach admission (bind/unbind) never hit this branch, so this is a
    // superset of the previous always-empty-rows default, not a behavior change for them.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery)
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'user-1',
            email: 'alpha@example.com',
            username: 'alpha',
            mobile: '13900001234',
            name: 'Alpha',
            role: 'user',
            is_active: true,
          },
          {
            id: 'user-2',
            email: 'user-1',
            username: 'user-1',
            mobile: '13900004567',
            name: 'Shadow',
            role: 'user',
            is_active: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-1',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          account_name: '林岚',
          account_email: null,
          account_mobile: '13900001234',
          account_is_active: true,
          account_updated_at: '2026-04-11T08:00:00.000Z',
          link_status: 'linked',
          match_strategy: 'manual_admin',
          reviewed_by: 'admin-1',
          review_note: null,
          link_updated_at: '2026-04-11T08:00:00.000Z',
          local_user_id: 'user-1',
          local_user_email: 'alpha@example.com',
          local_user_name: 'Alpha',
          department_paths: ['DingTalk CN'],
        }],
      })

    const result = await bindDirectoryAccount('account-1', {
      localUserRef: 'user-1',
      adminUserId: 'admin-1',
      enableDingTalkGrant: true,
    })

    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO directory_account_links'),
      ['account-1', 'user-1', 'admin-1'],
    )
    expect(result.account.localUser?.id).toBe('user-1')
  })

  it('creates a local user and binds it to a directory account in one server-side admission flow', async () => {
    // W4-PRE-1: createDirectoryAdmittedUserInTransaction now resolves the admission org via
    // `SELECT org_id FROM directory_integrations WHERE id = $1` (§3.3) before writing user_orgs.
    // Tests that never reach admission (bind/unbind) never hit this branch, so this is a
    // superset of the previous always-empty-rows default, not a behavior change for them.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery)
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-admit-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          name: '李青',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-admit-1',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          account_name: '李青',
          account_email: null,
          account_mobile: '13900001234',
          account_is_active: true,
          account_updated_at: '2026-04-11T08:00:00.000Z',
          link_status: 'linked',
          match_strategy: 'manual_admin',
          reviewed_by: 'admin-1',
          review_note: null,
          link_updated_at: '2026-04-11T08:00:00.000Z',
          local_user_id: 'user-created',
          local_user_email: 'liqing@example.com',
          local_user_name: '李青',
          department_paths: ['DingTalk CN'],
        }],
      })

    const result = await admitDirectoryAccountUser('account-admit-1', {
      adminUserId: 'admin-1',
      name: '李青',
      email: 'liqing@example.com',
      mobile: '13900001234',
      enableDingTalkGrant: true,
    })

    const createUserCall = clientQuery.mock.calls.find((entry) => String(entry[0]).includes('INSERT INTO users'))
    const createdUserId = Array.isArray(createUserCall?.[1]) ? String(createUserCall?.[1]?.[0] || '') : ''
    expect(createdUserId.length).toBeGreaterThan(0)
    expect(createUserCall?.[1]).toEqual(expect.arrayContaining([
      'liqing@example.com',
      '李青',
      '13900001234',
      JSON.stringify([]),
    ]))
    expect(String(createUserCall?.[0])).toContain("'user'")
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_external_auth_grants'),
      ['dingtalk', createdUserId, 'admin-1'],
    )
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO directory_account_links'),
      ['account-admit-1', createdUserId, 'admin-1'],
    )
    expect(inviteLedgerMocks.recordInvite).toHaveBeenCalledWith(expect.objectContaining({
      userId: createdUserId,
      email: 'liqing@example.com',
      inviteToken: 'invite-token-fixed',
    }))
    expect(result).toMatchObject({
      account: {
        id: 'account-admit-1',
        localUser: {
          email: 'liqing@example.com',
          name: '李青',
        },
      },
      user: {
        id: createdUserId,
        email: 'liqing@example.com',
        name: '李青',
        mobile: '13900001234',
      },
      inviteToken: 'invite-token-fixed',
    })
  })

  it('admits a no-email local user with username/mobile and skips invite issuance', async () => {
    // W4-PRE-1: createDirectoryAdmittedUserInTransaction now resolves the admission org via
    // `SELECT org_id FROM directory_integrations WHERE id = $1` (§3.3) before writing user_orgs.
    // Tests that never reach admission (bind/unbind) never hit this branch, so this is a
    // superset of the previous always-empty-rows default, not a behavior change for them.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery)
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-admit-2',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691188',
          union_id: 'union-2',
          open_id: 'open-2',
          external_key: 'union-2',
          name: '林岚',
          email: null,
          mobile: '13900004567',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_username: null,
          local_user_name: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-admit-2',
          external_user_id: '0447654442691188',
          union_id: 'union-2',
          open_id: 'open-2',
          external_key: 'union-2',
          account_name: '林岚',
          account_email: null,
          account_mobile: '13900004567',
          account_is_active: true,
          account_updated_at: '2026-04-11T08:00:00.000Z',
          link_status: 'linked',
          match_strategy: 'manual_admin',
          reviewed_by: 'admin-1',
          review_note: null,
          link_updated_at: '2026-04-11T08:00:00.000Z',
          local_user_id: 'user-created-2',
          local_user_email: null,
          local_user_username: 'linlan',
          local_user_name: '林岚',
          department_paths: ['DingTalk CN'],
        }],
      })

    const result = await admitDirectoryAccountUser('account-admit-2', {
      adminUserId: 'admin-1',
      name: '林岚',
      username: 'linlan',
      mobile: '13900004567',
      enableDingTalkGrant: true,
    })

    const createUserCall = clientQuery.mock.calls.find((entry) => String(entry[0]).includes('INSERT INTO users'))
    const createdUserId = Array.isArray(createUserCall?.[1]) ? String(createUserCall?.[1]?.[0] || '') : ''
    expect(createUserCall?.[1]).toEqual(expect.arrayContaining([
      null,
      'linlan',
      '林岚',
      '13900004567',
      JSON.stringify([]),
    ]))
    expect(result).toMatchObject({
      user: {
        id: createdUserId,
        email: null,
        username: 'linlan',
        mobile: '13900004567',
      },
      inviteToken: null,
    })
    expect(inviteLedgerMocks.recordInvite).not.toHaveBeenCalled()
    expect(inviteTokenMocks.issueInviteToken).not.toHaveBeenCalled()
  })

  it('admits a no-email union-only DingTalk account when grant is disabled', async () => {
    // W4-PRE-1: createDirectoryAdmittedUserInTransaction now resolves the admission org via
    // `SELECT org_id FROM directory_integrations WHERE id = $1` (§3.3) before writing user_orgs.
    // Tests that never reach admission (bind/unbind) never hit this branch, so this is a
    // superset of the previous always-empty-rows default, not a behavior change for them.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery, { open_id: null })
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-admit-union-only',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691100',
          union_id: 'union-only',
          open_id: null,
          external_key: 'union-only',
          name: 'ddzz',
          email: null,
          mobile: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_username: null,
          local_user_name: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-admit-union-only',
          external_user_id: '0447654442691100',
          union_id: 'union-only',
          open_id: null,
          external_key: 'union-only',
          account_name: 'ddzz',
          account_email: null,
          account_mobile: null,
          account_is_active: true,
          account_updated_at: '2026-04-11T08:00:00.000Z',
          link_status: 'linked',
          match_strategy: 'manual_admin',
          reviewed_by: 'admin-1',
          review_note: null,
          link_updated_at: '2026-04-11T08:00:00.000Z',
          local_user_id: 'user-created-union-only',
          local_user_email: null,
          local_user_username: 'ddzz142',
          local_user_name: 'ddzz',
          department_paths: ['DingTalk CN'],
        }],
      })

    const result = await admitDirectoryAccountUser('account-admit-union-only', {
      adminUserId: 'admin-1',
      name: 'ddzz',
      username: 'ddzz142',
      enableDingTalkGrant: false,
    })

    const createUserCall = clientQuery.mock.calls.find((entry) => String(entry[0]).includes('INSERT INTO users'))
    // W4-PRE-1b's own new prior-holder capture query ALSO starts with `SELECT local_user_id`
    // (`... FROM directory_account_links ...`) and runs BEFORE this one — disambiguate by the
    // table this ORIGINAL identity-conflict query actually reads.
    const conflictIdentityCall = clientQuery.mock.calls.find((entry) => String(entry[0]).includes('FROM user_external_identities'))
    const conflictLinkCall = clientQuery.mock.calls.find((entry) => String(entry[0]).includes('JOIN directory_accounts'))
    const linkCall = clientQuery.mock.calls.find((entry) => String(entry[0]).includes('INSERT INTO directory_account_links'))
    const membershipUpsertCall = clientQuery.mock.calls.find((entry) => String(entry[0]).includes('INSERT INTO user_orgs'))

    expect(createUserCall?.[1]).toEqual(expect.arrayContaining([
      null,
      'ddzz142',
      'ddzz',
      null,
      JSON.stringify([]),
    ]))
    expect(String(conflictIdentityCall?.[0])).toContain('$3::text IS NOT NULL')
    expect(String(conflictIdentityCall?.[0])).toContain('provider_union_id = $3::text')
    expect(String(conflictIdentityCall?.[0])).toContain('$6::text IS NOT NULL')
    expect(String(conflictIdentityCall?.[0])).toContain('external_key = $7::text')
    expect(String(conflictLinkCall?.[0])).toContain('l.directory_account_id <> $3::uuid')
    expect(String(linkCall?.[0])).toContain('VALUES ($1::uuid, $2::text')
    expect(clientQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_external_auth_grants'),
      expect.anything(),
    )
    // W4-PRE-1b item A: the new user created here is bound in the SAME transaction — membership
    // upsert must still fire even though the DingTalk auth grant itself is disabled. The userId
    // is a fresh crypto.randomUUID() generated INSIDE the function (not mock-controllable), so
    // compare against the freshly-created user's own returned id, matching whatever createUserCall
    // actually inserted.
    expect(membershipUpsertCall?.[1]).toEqual([createUserCall?.[1]?.[0], 'default'])
    expect(result).toMatchObject({
      user: {
        email: null,
        username: 'ddzz142',
        mobile: null,
      },
      inviteToken: null,
    })
  })

  it('rejects manual admission with DingTalk grant when the directory account is missing openId', async () => {
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-admit-3',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691199',
          union_id: 'union-3',
          open_id: null,
          external_key: 'union-3',
          name: '王松松',
          email: null,
          mobile: '13900007890',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_username: null,
          local_user_name: null,
        }],
      })

    await expect(admitDirectoryAccountUser('account-admit-3', {
      adminUserId: 'admin-1',
      name: '王松松',
      username: 'wss142',
      mobile: '13900007890',
      enableDingTalkGrant: true,
    })).rejects.toThrow('missing DingTalk openId')

    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  // #6259: the manual admission writer uses the SHARED login-name rule and throws its typed error,
  // so the admit-user route can answer 400 INVALID_USERNAME by type. The English message is the
  // same sentence POST /api/admin/users returns.
  it('rejects a non-ASCII manual-admission login name with the shared LoginNameRuleError before any read', async () => {
    const rejection = admitDirectoryAccountUser('account-admit-zh', {
      adminUserId: 'admin-1',
      name: '测试员',
      username: '测试员',
      mobile: '13900000000',
      enableDingTalkGrant: true,
    })

    await expect(rejection).rejects.toBeInstanceOf(LoginNameRuleError)
    await expect(rejection).rejects.toMatchObject({
      message: LOGIN_NAME_RULE_MESSAGE,
      code: 'INVALID_USERNAME',
      rule: 'login_name_ascii',
    })
    expect(pgMocks.query).not.toHaveBeenCalled()
    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  it('does not reject a mixed-case login name by the rule (rule unchanged: the writer lowercases first)', async () => {
    // 'LiQing' is lowercased to 'liqing' before the rule runs — it must NOT be rejected by the
    // login-name rule; the call proceeds to the account read (which this fixture leaves empty).
    pgMocks.query.mockResolvedValue({ rows: [] })

    await expect(admitDirectoryAccountUser('account-admit-case', {
      adminUserId: 'admin-1',
      name: '李青',
      username: 'LiQing',
      enableDingTalkGrant: false,
    })).rejects.toThrow('Directory account not found')
  })

  it('rejects a requested password that fails policy with a typed PasswordPolicyError (message unchanged)', async () => {
    const rejection = admitDirectoryAccountUser('account-admit-weak', {
      adminUserId: 'admin-1',
      name: '李青',
      username: 'liqing',
      password: 'weak',
      enableDingTalkGrant: true,
    })

    await expect(rejection).rejects.toBeInstanceOf(PasswordPolicyError)
    await expect(rejection).rejects.toMatchObject({
      // First failed rule, exactly what the untyped Error carried before #6259.
      message: 'Password must be at least 8 characters long',
      code: 'PASSWORD_POLICY_FAILED',
      reasons: ['too_short', 'no_uppercase', 'no_digit'],
      errors: [
        'Password must be at least 8 characters long',
        'Password must contain at least one uppercase letter',
        'Password must contain at least one number',
      ],
    })
    expect(pgMocks.query).not.toHaveBeenCalled()
    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  it('rechecks the login name with the shared rule inside the admission write (sync / batch path)', async () => {
    const clientQuery = vi.fn(async () => ({ rows: [] as Array<Record<string, unknown>> }))

    const rejection = __directorySyncInternalsForTests.createDirectoryAdmittedUserInTransaction(
      { query: clientQuery },
      {
        account: {
          id: 'account-seam',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: 'external-seam',
          union_id: 'union-seam',
          open_id: 'open-seam',
          external_key: 'union-seam',
          name: '林岚',
          email: null,
          mobile: null,
          is_active: true,
        } as never,
        adminUserId: 'admin-1',
        name: '林岚',
        email: null,
        username: '林岚',
        mobile: null,
        passwordHash: 'hashed',
        mustChangePassword: true,
        enableDingTalkGrant: false,
      },
    )

    await expect(rejection).rejects.toBeInstanceOf(LoginNameRuleError)
    await expect(rejection).rejects.toThrow(LOGIN_NAME_RULE_MESSAGE)
    expect(clientQuery).not.toHaveBeenCalled()
  })

  it('rechecks account active state at the bind write point', async () => {
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT local_user_id\s+FROM directory_account_links/.test(String(sql))) {
        return { rows: [] }
      }
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery, { is_active: false })
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: 'external-1',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          name: 'Account',
          email: null,
          mobile: null,
          is_active: true,
        }],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          username: null,
          mobile: null,
          name: 'Alpha',
          role: 'user',
          is_active: true,
        }],
      })

    await expect(bindDirectoryAccount('account-1', {
      localUserRef: 'user-1',
      adminUserId: 'admin-1',
      enableDingTalkGrant: false,
    })).rejects.toThrow('inactive and cannot be bound')

    expect(clientQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO directory_account_links'),
      expect.anything(),
    )
  })

  it('fails closed when the unbind holder changes between snapshot and locked re-read', async () => {
    let linkReadCount = 0
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT l\.local_user_id,[\s\S]*FROM directory_account_links l/.test(String(sql))) {
        linkReadCount += 1
        return {
          rows: [{
            local_user_id: linkReadCount === 1 ? 'user-1' : 'user-2',
            local_user_email: null,
            local_user_username: null,
            local_user_name: null,
          }],
        }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery)

    await expect(unbindDirectoryAccount('account-1', {
      adminUserId: 'admin-1',
    })).rejects.toThrow('binding changed; retry')

    expect(clientQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO directory_account_links'),
      expect.anything(),
    )
  })

  it('a bind declares the target and the prior holder read ahead; an unbind declares the holder read ahead; each before any row lock', async () => {
    // Every statement the transaction issues, the row locks the harness answers itself included.
    const recordTransaction = (): Array<{ sql: string; params: unknown }> => {
      const issued: Array<{ sql: string; params: unknown }> = []
      const harness = pgMocks.transaction.getMockImplementation() as (handler: (client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) => Promise<unknown>
      pgMocks.transaction.mockImplementation(async (handler: (client: unknown) => Promise<unknown>) => harness((client) => handler({
        ...client,
        query: (sql: string, params?: unknown[]) => {
          issued.push({ sql: String(sql), params })
          return client.query(sql, params)
        },
      })))
      return issued
    }
    const declaredBy = (issued: Array<{ sql: string; params: unknown }>) => {
      const firstRowLock = issued.findIndex(({ sql }) => /FOR UPDATE|FOR SHARE/.test(sql))
      const keys = issued.map((one, at) => ({ ...one, at })).filter(({ sql }) => /pg_advisory_xact_lock/.test(sql))
      return { keys: keys.map(({ sql, params }) => ({ sql, params })), rowLocked: firstRowLock >= 0, allBeforeRowLock: keys.every(({ at }) => at < firstRowLock) }
    }
    const account = {
      id: 'account-1', integration_id: CONNECTION_ID, provider: 'dingtalk', corp_id: 'dingcorp', external_user_id: 'external-1',
      union_id: 'union-1', open_id: 'open-1', external_key: 'union-1', name: 'Account', email: null, mobile: null, is_active: true,
    }

    // Bind: the account is held by user-9 when it is read ahead; the target is user-1.
    const bindQuery = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] as Array<Record<string, unknown>> }))
    installTransactionMock(bindQuery)
    const bindIssued = recordTransaction()
    pgMocks.query
      .mockResolvedValueOnce({ rows: [account] })
      .mockResolvedValueOnce({ rows: [{ local_user_id: 'user-9', local_user_email: null, local_user_name: null }] })
      .mockResolvedValueOnce({ rows: [{ id: 'user-1', email: 'alpha@example.com', username: null, mobile: null, name: 'Alpha', role: 'user', is_active: true }] })
    await bindDirectoryAccount('account-1', { localUserRef: 'user-1', adminUserId: 'admin-1', enableDingTalkGrant: false }).catch(() => undefined)
    const bound = declaredBy(bindIssued)
    expect(bound.keys).toEqual(expectedExclusiveDeclaration(['user-1', 'user-9']))
    expect(bound.rowLocked).toBe(true)
    expect(bound.allBeforeRowLock).toBe(true)

    // Unbind: the holder read ahead is user-1, and so is the holder inside the transaction.
    holderReadAhead.userId = 'user-1'
    const unbindQuery = vi.fn(async (sql: string, _params?: unknown[]) => (
      /SELECT l\.local_user_id,[\s\S]*FROM directory_account_links l/.test(String(sql))
        ? { rows: [{ local_user_id: 'user-1', local_user_email: null, local_user_username: null, local_user_name: null }] as Array<Record<string, unknown>> }
        : { rows: [] as Array<Record<string, unknown>> }
    ))
    installTransactionMock(unbindQuery)
    const unbindIssued = recordTransaction()
    await unbindDirectoryAccount('account-1', { adminUserId: 'admin-1' }).catch(() => undefined)
    const unbound = declaredBy(unbindIssued)
    expect(unbound.keys).toEqual(expectedExclusiveDeclaration(['user-1']))
    expect(unbound.rowLocked).toBe(true)
    expect(unbound.allBeforeRowLock).toBe(true)
  })

  it('an unbind whose holder inside the transaction is not the one read ahead stops before any row lock', async () => {
    // Read ahead: nobody, or somebody else. Inside the transaction the binding is held by user-1.
    for (const ahead of [null, 'user-9']) {
      holderReadAhead.userId = ahead
      const clientQuery = vi.fn(async (sql: string) => {
        if (/SELECT l\.local_user_id,[\s\S]*FROM directory_account_links l/.test(String(sql))) {
          return { rows: [{ local_user_id: 'user-1', local_user_email: null, local_user_username: null, local_user_name: null }] }
        }
        return { rows: [] }
      })
      installTransactionMock(clientQuery)

      await expect(unbindDirectoryAccount('account-1', { adminUserId: 'admin-1' })).rejects.toThrow('binding changed; retry')

      const issued = clientQuery.mock.calls.map(([sql]) => String(sql))
      expect(issued.filter((sql) => /FOR UPDATE|FOR SHARE/.test(sql))).toEqual([])
      expect(issued.filter((sql) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toEqual([])
    }
    expect(holderReadAhead.calls).toEqual([['account-1'], ['account-1']])
  })

  it('removes the bound identity, optionally disables grant, and resets the link on unbind', async () => {
    // W4-PRE-1b item B: unbindDirectoryAccount now ALSO resolves the account's org and
    // deactivates the previously-linked user's user_orgs row (org-scoped sibling check) in the
    // SAME transaction — SQL-text-inspecting closure, matching this file's own established
    // precedent for the analogous bind-side change above.
    //
    // #4526 review fix: the previously-linked-user read moved INSIDE the transaction (`FOR
    // UPDATE OF l` locks the `directory_account_links` row — closes a stale-read race; see the
    // function's doc comment) — it is now served by `clientQuery`, not the outer `pgMocks.query`.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      if (/SELECT l\.local_user_id,[\s\S]*FROM directory_account_links l/.test(String(sql))) {
        return { rows: [{ local_user_id: 'user-1', local_user_email: 'alpha@example.com', local_user_name: 'Alpha' }] }
      }
      if (String(sql).includes('FROM user_external_identities') && String(sql).includes('FOR UPDATE')) {
        return { rows: [{ id: '11111111-1111-4111-8111-111111111111', corp_id: 'dingcorp' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery)
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-1',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          account_name: '林岚',
          account_email: null,
          account_mobile: '13900001234',
          account_is_active: true,
          account_updated_at: '2026-04-11T08:01:00.000Z',
          link_status: 'unmatched',
          match_strategy: 'manual_unbound',
          reviewed_by: null,
          review_note: null,
          link_updated_at: '2026-04-11T08:01:00.000Z',
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
          department_paths: ['DingTalk CN'],
        }],
      })

    const result = await unbindDirectoryAccount('account-1', {
      adminUserId: 'admin-1',
      disableDingTalkGrant: true,
    })

    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_external_auth_grants'),
      ['dingtalk', 'user-1', 'admin-1'],
    )
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('FROM user_external_identities'),
      ['dingtalk', 'user-1', 'dingcorp:open-1', 'union-1', 'open-1', 'union-1'],
    )
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM user_external_identities'),
      [['11111111-1111-4111-8111-111111111111']],
    )
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO directory_account_links'),
      ['account-1', 'admin-1'],
    )
    // The admin unbind writes this exact review note (insert and upsert); the web review queue
    // keeps a copy of the value to skip such rows in bulk selection, so a change here must be
    // mirrored there.
    expect(readLinkUpsertColumnValue(clientQuery.mock.calls, 'link_status')).toBe("'unmatched'")
    expect(readLinkUpsertColumnValue(clientQuery.mock.calls, 'review_note')).toBe("'unbound by admin'")
    expect(readLinkUpsertSql(clientQuery.mock.calls)).toMatch(/review_note = EXCLUDED\.review_note/)
    // W4-PRE-1b item B: same-transaction org-scoped deactivation of the just-unbound user.
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE user_orgs'),
      ['user-1', 'default', []],
    )
    expect(result).toMatchObject({
      account: {
        id: 'account-1',
        linkStatus: 'unmatched',
        matchStrategy: 'manual_unbound',
        localUser: null,
      },
      previousLocalUser: {
        id: 'user-1',
        email: 'alpha@example.com',
      },
    })
  })

  it('can disable the DingTalk grant while unbinding', async () => {
    // W4-PRE-1b item B: see the analogous comment on the previous test. #4526 review fix: see
    // the analogous `FOR UPDATE OF l` note on the previous test too.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      if (/SELECT l\.local_user_id,[\s\S]*FROM directory_account_links l/.test(String(sql))) {
        return { rows: [{ local_user_id: 'user-1', local_user_email: 'alpha@example.com', local_user_name: 'Alpha' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery)
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-1',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          account_name: '林岚',
          account_email: null,
          account_mobile: '13900001234',
          account_is_active: true,
          account_updated_at: '2026-04-11T08:01:00.000Z',
          link_status: 'unmatched',
          match_strategy: 'manual_unbound',
          reviewed_by: null,
          review_note: null,
          link_updated_at: '2026-04-11T08:01:00.000Z',
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
          department_paths: ['DingTalk CN'],
        }],
      })

    await unbindDirectoryAccount('account-1', {
      adminUserId: 'admin-1',
      disableDingTalkGrant: true,
    })

    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_external_auth_grants'),
      ['dingtalk', 'user-1', 'admin-1'],
    )
  })

  // DT-HARDEN-04: each account commits in its own transaction. A fail-fast loop threw on
  // the first bad item, so the caller never learned which items had already COMMITTED —
  // and the route, auditing only after the whole batch returned, dropped their audit trail.
  it('isolates a failing item so already-committed items are still returned (batch unbind)', async () => {
    // W4-PRE-1: createDirectoryAdmittedUserInTransaction now resolves the admission org via
    // `SELECT org_id FROM directory_integrations WHERE id = $1` (§3.3) before writing user_orgs.
    // Tests that never reach admission (bind/unbind) never hit this branch, so this is a
    // superset of the previous always-empty-rows default, not a behavior change for them.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      // #4526 review fix: the previously-linked-user read moved INSIDE the transaction
      // (`FOR UPDATE OF l`) — served here now, not via the outer `pgMocks.query`.
      if (/SELECT l\.local_user_id,[\s\S]*FROM directory_account_links l/.test(String(sql))) {
        return { rows: [{ local_user_id: 'user-1', local_user_email: 'alpha@example.com', local_user_name: 'Alpha' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery, {}, new Set(['account-2']))
    pgMocks.query
      // account-1 unbinds and reloads its summary
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-1',
          external_user_id: 'ext-1',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          account_name: '林岚',
          account_email: null,
          account_mobile: null,
          account_is_active: true,
          account_updated_at: '2026-07-08T00:00:00.000Z',
          link_status: 'unmatched',
          match_strategy: 'manual_unbound',
          reviewed_by: null,
          review_note: null,
          link_updated_at: '2026-07-08T00:00:00.000Z',
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
          department_paths: [],
        }],
      })

    const outcome = await batchUnbindDirectoryAccounts(['account-1', 'account-2'], {
      adminUserId: 'admin-1',
    })

    // The load-bearing invariant: the committed item survives the later failure.
    expect(outcome.succeeded).toHaveLength(1)
    expect(outcome.succeeded[0].account.id).toBe('account-1')
    expect(outcome.failed).toEqual([
      { accountId: 'account-2', error: expect.stringMatching(/not found/i) },
    ])
    // #6163 S6: the thrown value rides beside `failed`, index-aligned and still TYPED, so the route can
    // answer a batch that commits nothing by the error's type.
    expect(outcome.failedErrors).toHaveLength(1)
    expect(outcome.failedErrors[0]).toBeInstanceOf(DirectoryNotFoundError)
    expect((outcome.failedErrors[0] as Error).message).toBe(outcome.failed[0].error)
    // account-1 committed; account-2 opened its authoritative lookup transaction and failed
    // before any mutation.
    expect(pgMocks.transaction).toHaveBeenCalledTimes(2)
  })

  it('batch-admits no-email directory accounts with generated usernames and grant disabled by default', async () => {
    // W4-PRE-1: createDirectoryAdmittedUserInTransaction now resolves the admission org via
    // `SELECT org_id FROM directory_integrations WHERE id = $1` (§3.3) before writing user_orgs.
    // Tests that never reach admission (bind/unbind) never hit this branch, so this is a
    // superset of the previous always-empty-rows default, not a behavior change for them.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery)
    pgMocks.query
      // batch service preloads account-1 to derive name/username
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-bulk-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: null,
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      // P2-1 eligibility gate: no existing directory_account_links row for account-bulk-1
      .mockResolvedValueOnce({ rows: [] })
      // P2-1 eligibility gate: no active user matches account-bulk-1's mobile
      .mockResolvedValueOnce({ rows: [] })
      // admitDirectoryAccountUser reloads account-1 + previous link
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-bulk-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: null,
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({ rows: [{ local_user_id: null, local_user_email: null, local_user_username: null, local_user_name: null }] })
      // summary reload
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-bulk-1',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: null,
          external_key: 'union-1',
          account_name: '林岚',
          account_email: null,
          account_mobile: '13900001234',
          account_is_active: true,
          account_updated_at: '2026-07-08T00:00:00.000Z',
          link_status: 'linked',
          match_strategy: 'manual_admin',
          reviewed_by: 'admin-1',
          review_note: null,
          link_updated_at: '2026-07-08T00:00:00.000Z',
          local_user_id: 'user-created',
          local_user_email: null,
          local_user_username: 'dt_0447654442691174_accountb',
          local_user_name: '林岚',
          department_paths: ['DingTalk CN'],
        }],
      })
      // account-2 does not exist → second item fails without affecting account-1
      .mockResolvedValueOnce({ rows: [] })

    const outcome = await batchAdmitDirectoryAccountUsers(['account-bulk-1', 'account-missing'], {
      adminUserId: 'admin-1',
    })

    expect(outcome.succeeded).toHaveLength(1)
    expect(outcome.failed).toEqual([
      { accountId: 'account-missing', error: expect.stringMatching(/not found/i) },
    ])
    expect(outcome.failedErrors).toHaveLength(1)
    expect(outcome.failedErrors[0]).toBeInstanceOf(DirectoryNotFoundError)
    const createUserCall = clientQuery.mock.calls.find((entry) => String(entry[0]).includes('INSERT INTO users'))
    const createdUserId = Array.isArray(createUserCall?.[1]) ? String(createUserCall?.[1]?.[0] || '') : ''
    expect(createUserCall?.[1]).toEqual(expect.arrayContaining([
      null,
      'dt_0447654442691174_accountb',
      '林岚',
      '13900001234',
      JSON.stringify([]),
    ]))
    expect(clientQuery.mock.calls.some((entry) => String(entry[0]).includes('INSERT INTO user_external_auth_grants'))).toBe(false)
    expect(outcome.succeeded[0]).toMatchObject({
      account: {
        id: 'account-bulk-1',
      },
      user: {
        id: createdUserId,
        email: null,
        username: 'dt_0447654442691174_accountb',
        mobile: '13900001234',
      },
      inviteToken: null,
    })
    expect(outcome.succeeded[0].temporaryPassword).toMatch(/^Tmp-/)
    expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
    expect(inviteLedgerMocks.recordInvite).not.toHaveBeenCalled()
  })

  // P2-1 (post-#3972 review): a direct batch-admit call bypasses the UI's "no recommendation
  // candidate" filter. The server must reject an account whose email case-insensitively
  // matches an existing active user, instead of creating a duplicate `users` row.
  it('rejects batch-admit for an account whose email case-insensitively matches an existing user', async () => {
    pgMocks.transaction.mockImplementation(async () => {
      throw new Error('transaction should not open for an ineligible account')
    })
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-case-mismatch',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691175',
          union_id: 'union-2',
          open_id: null,
          external_key: 'union-2',
          name: 'Alice',
          email: 'alice@x.com',
          mobile: null,
        }],
      })
      // P2-1 eligibility gate: no existing directory_account_links row
      .mockResolvedValueOnce({ rows: [] })
      // P2-1 eligibility gate: an active user already matches this email case-insensitively
      .mockResolvedValueOnce({ rows: [{ id: 'user-existing' }] })

    const outcome = await batchAdmitDirectoryAccountUsers(['account-case-mismatch'], {
      adminUserId: 'admin-1',
    })

    expect(outcome.succeeded).toEqual([])
    expect(outcome.failed).toEqual([
      { accountId: 'account-case-mismatch', error: expect.stringMatching(/already exists/i) },
    ])
    expect(outcome.failedErrors).toHaveLength(1)
    expect(outcome.failedErrors[0]).toBeInstanceOf(DirectoryConflictError)
    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  // P2-1: an account already linked to a local user must not be silently re-admitted into a
  // brand new user (which would orphan the existing link).
  it('rejects batch-admit for an account already linked to a local user', async () => {
    pgMocks.transaction.mockImplementation(async () => {
      throw new Error('transaction should not open for an ineligible account')
    })
    pgMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-already-linked',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691176',
          union_id: 'union-3',
          open_id: null,
          external_key: 'union-3',
          name: 'Bob',
          email: null,
          mobile: null,
        }],
      })
      // P2-1 eligibility gate: this account is already linked
      .mockResolvedValueOnce({ rows: [{ link_status: 'linked', local_user_id: 'user-existing' }] })

    const outcome = await batchAdmitDirectoryAccountUsers(['account-already-linked'], {
      adminUserId: 'admin-1',
    })

    expect(outcome.succeeded).toEqual([])
    expect(outcome.failed).toEqual([
      { accountId: 'account-already-linked', error: expect.stringMatching(/already linked/i) },
    ])
    expect(outcome.failedErrors).toHaveLength(1)
    expect(outcome.failedErrors[0]).toBeInstanceOf(DirectoryConflictError)
    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })

  // DT-HARDEN-04: symmetric to the batch-unbind isolation test above. A fail-fast bind
  // loop would abort the whole batch on the first bad item, so a valid bind earlier in
  // the batch would never be reported (or even attempted, once the batch is reordered).
  it('isolates a failing item so already-committed items are still returned (batch bind)', async () => {
    // W4-PRE-1: createDirectoryAdmittedUserInTransaction now resolves the admission org via
    // `SELECT org_id FROM directory_integrations WHERE id = $1` (§3.3) before writing user_orgs.
    // Tests that never reach admission (bind/unbind) never hit this branch, so this is a
    // superset of the previous always-empty-rows default, not a behavior change for them.
    const clientQuery = vi.fn(async (sql: string) => {
      if (/SELECT org_id\s+FROM directory_integrations/.test(String(sql))) {
        return { rows: [{ org_id: 'default' }] }
      }
      return { rows: [] }
    })
    installTransactionMock(clientQuery)
    pgMocks.query
      // account-1: loads with no previous link, resolves the local user, binds, and reloads its summary
      .mockResolvedValueOnce({
        rows: [{
          id: 'account-1',
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          name: '林岚',
          email: null,
          mobile: '13900001234',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          local_user_id: null,
          local_user_email: null,
          local_user_name: null,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
          role: 'user',
          is_active: true,
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          integration_id: CONNECTION_ID,
          provider: 'dingtalk',
          corp_id: 'dingcorp',
          directory_account_id: 'account-1',
          external_user_id: '0447654442691174',
          union_id: 'union-1',
          open_id: 'open-1',
          external_key: 'union-1',
          account_name: '林岚',
          account_email: null,
          account_mobile: '13900001234',
          account_is_active: true,
          account_updated_at: '2026-07-08T00:00:00.000Z',
          link_status: 'linked',
          match_strategy: 'manual_admin',
          reviewed_by: 'admin-1',
          review_note: null,
          link_updated_at: '2026-07-08T00:00:00.000Z',
          local_user_id: 'user-1',
          local_user_email: 'alpha@example.com',
          local_user_name: 'Alpha',
          department_paths: ['DingTalk CN'],
        }],
      })
      // account-2 does not exist → bindDirectoryAccount throws before ever opening a transaction
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })

    const outcome = await batchBindDirectoryAccounts([
      { accountId: 'account-1', localUserRef: 'alpha@example.com', enableDingTalkGrant: true },
      { accountId: 'account-2', localUserRef: 'beta@example.com', enableDingTalkGrant: true },
    ], { adminUserId: 'admin-1' })

    // The load-bearing invariant: the committed bind survives the later failure.
    expect(outcome.succeeded).toHaveLength(1)
    expect(outcome.succeeded[0].account.id).toBe('account-1')
    expect(outcome.failed).toEqual([
      { accountId: 'account-2', error: expect.stringMatching(/not found/i) },
    ])
    expect(outcome.failedErrors).toHaveLength(1)
    expect(outcome.failedErrors[0]).toBeInstanceOf(DirectoryNotFoundError)
    expect((outcome.failedErrors[0] as Error).message).toBe(outcome.failed[0].error)
    // account-1 really did commit (its transaction ran); account-2 never opened one.
    expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
  })

  // #6163 S6: the caller's unusable input is thrown TYPED (message unchanged), before any database
  // read, so the admin route answers 400 by the error's type instead of a regex over its text.
  it('throws input errors as DirectoryValidationError, message unchanged, before touching the database', async () => {
    const rejection = async (promise: Promise<unknown>): Promise<unknown> => promise.then(() => null, (error: unknown) => error)
    const cases: Array<[Promise<unknown>, string]> = [
      [batchBindDirectoryAccounts([], { adminUserId: 'admin-1' }), 'bindings are required'],
      [batchUnbindDirectoryAccounts([], { adminUserId: 'admin-1' }), 'accountIds are required'],
      [batchAdmitDirectoryAccountUsers([], { adminUserId: 'admin-1' }), 'accountIds are required'],
      [bindDirectoryAccount('', { localUserRef: 'user-1', adminUserId: 'admin-1' }), 'directoryAccountId is required'],
      [unbindDirectoryAccount('', { adminUserId: 'admin-1' }), 'directoryAccountId is required'],
      [admitDirectoryAccountUser('account-1', { adminUserId: 'admin-1', name: 'X', email: 'x@example.com' }), 'Name must be between 2 and 100 characters'],
    ]
    for (const [promise, message] of cases) {
      const error = await rejection(promise)
      expect(error).toBeInstanceOf(DirectoryValidationError)
      expect((error as Error).message).toBe(message)
    }
    expect(pgMocks.query).not.toHaveBeenCalled()
    expect(pgMocks.transaction).not.toHaveBeenCalled()
  })
})
