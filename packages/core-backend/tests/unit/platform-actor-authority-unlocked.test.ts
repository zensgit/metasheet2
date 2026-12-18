/**
 * The authority of a platform operator is asked in two ways: under the row lock of the account,
 * and without any lock, for a refusal that has to come before the caller is held against a limit
 * or made to wait. Both end in one decision. These cases give both the same facts, for every
 * combination of account state, legacy role and membership of the administrator role, and expect
 * the same answer.
 */
import { describe, expect, it } from 'vitest'
import {
  assertPlatformActorAuthority,
  PlatformActorAuthorityLost,
  platformActorAuthorityHolds,
  readsAsPlatformActorAuthority,
} from '../../src/admin/platform-actor-authority'
import { lockUsersForAccessGraphWrite, type AccessGraphTransactionClient } from '../../src/directory/access-graph-mutex'
import { SUBJECT_AUTHORIZATION_VERSIONS_BUMP_SQL } from '../../src/multitable/authz-version-protocol'

const ACTOR = 'actor-1'

type Account = {
  activation_status: string | null
  is_active: boolean
  role: string | null
  deleted_at: string | null
  purged_at: string | null
}

const STATES: ReadonlyArray<readonly [string, Omit<Account, 'role'> | null]> = [
  ['usable', { activation_status: 'activated', is_active: true, deleted_at: null, purged_at: null }],
  ['inactive', { activation_status: 'activated', is_active: false, deleted_at: null, purged_at: null }],
  ['not activated', { activation_status: 'pending', is_active: true, deleted_at: null, purged_at: null }],
  ['in the recycle bin', { activation_status: 'activated', is_active: true, deleted_at: '2026-11-01T00:00:00.000Z', purged_at: null }],
  ['purged', { activation_status: 'activated', is_active: true, deleted_at: null, purged_at: '2026-11-01T00:00:00.000Z' }],
  ['absent', null],
]
const ROLES = ['user', 'admin', 'disabled', null] as const
const VERSION_ROW = SUBJECT_AUTHORIZATION_VERSIONS_BUMP_SQL.replace(/\s+/g, ' ').trim()
const MODES = [{ requireLiveRbacAdmin: true }, undefined] as const

/** One account and its memberships, answered to both ways of asking. Every statement is recorded. */
function facts(account: Account | null, holdsAdminRole: boolean) {
  const statements: string[] = []
  /** The parameters of every version-row statement, in order. */
  const versionRows: unknown[][] = []
  const membership = holdsAdminRole ? [{ role_id: 'admin' }] : []
  const client: AccessGraphTransactionClient = {
    query: async (statement: string, params?: unknown[]) => {
      const sql = statement.replace(/\s+/g, ' ').trim()
      statements.push(sql)
      // The subject version row of the account, which the row helper takes before the users row.
      // Answered for this one statement and this one account only; anything else still throws.
      if (sql === VERSION_ROW) {
        versionRows.push(params ?? [])
        expect(params).toEqual([[ACTOR]])
        return { rows: [] }
      }
      if (sql.includes('FROM users WHERE id = $1::text FOR UPDATE')) {
        return { rows: account ? [{ id: ACTOR, name: null, email: null, username: null, mobile: null, access_generation: 0, ...account }] : [] }
      }
      if (/^SELECT activation_status, COALESCE\(is_active, TRUE\) AS is_active, role,/.test(sql)) {
        return { rows: account ? [{ ...account }] : [] }
      }
      if (sql === "SELECT role_id FROM user_roles WHERE user_id = $1 AND role_id = 'admin' FOR SHARE") return { rows: membership }
      if (sql === "SELECT role_id FROM user_roles WHERE user_id = $1 AND role_id = 'admin'") return { rows: membership }
      if (sql === 'SELECT role_id FROM user_roles WHERE user_id = $1 ORDER BY role_id ASC') return { rows: [{ role_id: 'attendance_employee' }, ...membership] }
      throw new Error(`unexpected statement: ${sql}`)
    },
  }
  return { client, statements, versionRows }
}

async function underTheRowLock(account: Account | null, holdsAdminRole: boolean, options: typeof MODES[number]): Promise<boolean> {
  const { client, statements, versionRows } = facts(account, holdsAdminRole)
  const locked = await lockUsersForAccessGraphWrite(client, [ACTOR])
  // The row helper issued exactly two statements: the version row of the account, once and first,
  // and then the users row.
  expect(versionRows).toEqual([[[ACTOR]]])
  expect(statements).toHaveLength(2)
  expect(statements[0]).toBe(VERSION_ROW)
  expect(statements[1]).toContain('FROM users WHERE id = $1::text FOR UPDATE')
  try {
    await assertPlatformActorAuthority(client, locked.get(ACTOR), options)
    return true
  } catch (error) {
    if (error instanceof PlatformActorAuthorityLost) return false
    throw error
  }
}

describe('the authority of a platform operator, asked under the row lock and without a lock', () => {
  const combinations = STATES.flatMap(([state, account]) => ROLES.flatMap((role) => [true, false].flatMap((holdsAdminRole) =>
    MODES.map((options) => ({ state, account: account ? { ...account, role } : null, role, holdsAdminRole, options })))))

  it('gives the same answer for every combination of account state, legacy role and administrator membership', async () => {
    const answers: boolean[] = []
    for (const one of combinations) {
      const locked = await underTheRowLock(one.account, one.holdsAdminRole, one.options)
      const withoutLock = facts(one.account, one.holdsAdminRole)
      const unlocked = await readsAsPlatformActorAuthority(withoutLock.client, ACTOR, one.options)
      // Asked without a lock, no version row is taken and no row is locked.
      expect(withoutLock.versionRows).toEqual([])
      expect(withoutLock.statements.filter((sql) => /FOR UPDATE|FOR SHARE/.test(sql))).toEqual([])
      expect({ ...one, account: undefined, unlocked }).toEqual({ ...one, account: undefined, unlocked: locked })
      answers.push(locked)
    }
    // Not a comparison of two constants: both answers occur.
    expect(combinations).toHaveLength(96)
    expect(answers.filter(Boolean).length).toBeGreaterThan(0)
    expect(answers.filter((answer) => !answer).length).toBeGreaterThan(answers.filter(Boolean).length)
  })

  it('the answers themselves: only a usable account acts, and what makes it an operator depends on the question', async () => {
    const usable = STATES[0][1]!
    const ask = (role: Account['role'], holdsAdminRole: boolean, options: typeof MODES[number]) =>
      readsAsPlatformActorAuthority(facts({ ...usable, role }, holdsAdminRole).client, ACTOR, options)
    // The permission-management question: a live membership of the administrator role, and not a disabled account.
    expect(await ask('user', true, { requireLiveRbacAdmin: true })).toBe(true)
    expect(await ask('admin', false, { requireLiveRbacAdmin: true })).toBe(false)
    expect(await ask('disabled', true, { requireLiveRbacAdmin: true })).toBe(false)
    expect(await ask(null, true, { requireLiveRbacAdmin: true })).toBe(true)
    // The default question: the legacy role or the membership.
    expect(await ask('admin', false, undefined)).toBe(true)
    expect(await ask('user', true, undefined)).toBe(true)
    expect(await ask('user', false, undefined)).toBe(false)
    // An account that cannot act is refused whatever it holds.
    for (const [, account] of STATES.slice(1)) {
      for (const options of MODES) {
        expect(await readsAsPlatformActorAuthority(facts(account ? { ...account, role: 'admin' } : null, true).client, ACTOR, options)).toBe(false)
      }
    }
    expect(await readsAsPlatformActorAuthority(facts({ ...usable, role: 'admin' }, true).client, '', undefined)).toBe(false)
    expect(await readsAsPlatformActorAuthority(facts({ ...usable, role: 'admin' }, true).client, undefined, undefined)).toBe(false)
  })

  it('the read without a lock takes no lock, and reads no membership for an account that cannot act', async () => {
    const usable = STATES[0][1]!
    const asked = facts({ ...usable, role: 'user' }, true)
    await readsAsPlatformActorAuthority(asked.client, ACTOR, { requireLiveRbacAdmin: true })
    expect(asked.statements).toHaveLength(2)
    expect(asked.statements.some((sql) => /FOR (?:UPDATE|SHARE|NO KEY UPDATE|KEY SHARE)\b/i.test(sql))).toBe(false)

    const refused = facts({ ...usable, is_active: false, role: 'user' }, true)
    expect(await readsAsPlatformActorAuthority(refused.client, ACTOR, { requireLiveRbacAdmin: true })).toBe(false)
    expect(refused.statements).toHaveLength(1)
    const disabled = facts({ ...usable, role: 'disabled' }, true)
    expect(await readsAsPlatformActorAuthority(disabled.client, ACTOR, { requireLiveRbacAdmin: true })).toBe(false)
    expect(disabled.statements).toHaveLength(1)
  })

  it('the check under the row lock reads no membership for an account that cannot act either, and keeps its statements', async () => {
    const usable = STATES[0][1]!
    const row = { id: ACTOR, name: null, email: null, username: null, mobile: null, accessGeneration: 0, isActive: true, activationStatus: 'activated', deletedAt: null, purgedAt: null }
    const live = facts({ ...usable, role: 'user' }, true)
    await assertPlatformActorAuthority(live.client, { ...row, role: 'user' }, { requireLiveRbacAdmin: true })
    expect(live.statements).toEqual(["SELECT role_id FROM user_roles WHERE user_id = $1 AND role_id = 'admin' FOR SHARE"])
    const byDefault = facts({ ...usable, role: 'user' }, true)
    await assertPlatformActorAuthority(byDefault.client, { ...row, role: 'user' }, undefined)
    expect(byDefault.statements).toEqual(['SELECT role_id FROM user_roles WHERE user_id = $1 ORDER BY role_id ASC'])
    for (const actor of [{ ...row, role: 'disabled' }, { ...row, role: 'user', isActive: false }, undefined]) {
      const none = facts({ ...usable, role: 'user' }, true)
      await expect(assertPlatformActorAuthority(none.client, actor, { requireLiveRbacAdmin: true })).rejects.toBeInstanceOf(PlatformActorAuthorityLost)
      expect(none.statements).toEqual([])
    }
  })

  it('the decision is one function of the account and the membership', () => {
    const usable = { role: 'user', isActive: true, activationStatus: 'activated', deletedAt: null, purgedAt: null }
    expect(platformActorAuthorityHolds(usable, true, { requireLiveRbacAdmin: true })).toBe(true)
    expect(platformActorAuthorityHolds(usable, false, { requireLiveRbacAdmin: true })).toBe(false)
    expect(platformActorAuthorityHolds({ ...usable, role: 'disabled' }, true, { requireLiveRbacAdmin: true })).toBe(false)
    expect(platformActorAuthorityHolds({ ...usable, role: 'admin' }, false)).toBe(true)
    expect(platformActorAuthorityHolds(undefined, true)).toBe(false)
  })
})
