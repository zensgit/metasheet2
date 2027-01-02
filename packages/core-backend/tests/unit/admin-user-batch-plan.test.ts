import { describe, expect, it } from 'vitest'
import {
  ADMIN_USER_BATCH_LIMIT,
  HARD_DELETE_CONFIRM_TEXT,
  planCreateBatch,
  planDeleteBatch,
  planStatusBatch,
  planUpdateBatch,
  type KnownBatchUser,
} from '../../src/admin/user-batch-plan'

const lin: KnownBatchUser = {
  id: 'user-lin',
  email: 'linlan@example.com',
  name: '林岚',
  role: 'user',
  department: '装配车间',
  isActive: true,
}

describe('admin user batch plan', () => {
  it('rejects an empty batch and a batch over the limit', () => {
    expect(planCreateBatch({ body: { items: [] }, existingEmails: new Set(), knownRoleIds: new Set() }).ok).toBe(false)
    const tooMany = planCreateBatch({
      body: { items: Array.from({ length: ADMIN_USER_BATCH_LIMIT + 1 }, () => ({ email: 'a@example.com', name: '测试用户' })) },
      existingEmails: new Set(),
      knownRoleIds: new Set(['user']),
    })
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) expect(tooMany.code).toBe('BATCH_LIMIT_EXCEEDED')
  })

  it('flags bad emails, in-batch duplicates, existing emails, and unknown roles', () => {
    const plan = planCreateBatch({
      body: {
        items: [
          { email: 'not-an-email', name: '测试用户' },
          { email: 'linlan@example.com', name: '林岚' },
          { email: 'linlan@example.com', name: '林岚' },
          { email: 'new@example.com', name: '新同事', roleId: 'missing-role' },
          { email: 'ok@example.com', name: '可用', roleId: 'user', department: '计划部' },
        ],
      },
      existingEmails: new Set(['linlan@example.com']),
      knownRoleIds: new Set(['user']),
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.rows.map((row) => row.email)).toEqual(['ok@example.com'])
    expect(plan.failures.map((row) => row.code)).toEqual([
      'INVALID_EMAIL',
      'EMAIL_ALREADY_EXISTS',
      'DUPLICATE_EMAIL_IN_BATCH',
      'ROLE_NOT_FOUND',
    ])
  })

  it('derives a name from the email local part when paste mode omits one', () => {
    const plan = planCreateBatch({
      body: { items: [{ email: 'guest.user@example.com', roleId: 'user' }] },
      existingEmails: new Set(),
      knownRoleIds: new Set(['user']),
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.rows[0]?.name).toBe('guest.user')
  })

  it('plans an update diff by user id or email and refuses a mismatch', () => {
    const other: KnownBatchUser = { ...lin, id: 'user-other', email: 'other@example.com', name: '其他人' }
    const usersById = new Map([[lin.id, lin], [other.id, other]])
    const usersByEmail = new Map([[lin.email!, lin], [other.email!, other]])
    const plan = planUpdateBatch({
      body: {
        items: [
          { userId: lin.id, department: '质量部' },
          { email: 'linlan@example.com', isActive: false },
          { userId: lin.id, email: 'other@example.com', department: '仓储' },
          { department: '仓储' },
        ],
      },
      usersById,
      usersByEmail,
      knownRoleIds: new Set(['user']),
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.rows).toHaveLength(2)
    expect(plan.rows[0]?.changes).toEqual([{ field: 'department', before: '装配车间', after: '质量部' }])
    expect(plan.rows[1]?.changes[0]?.field).toBe('isActive')
    expect(plan.failures.map((row) => row.code)).toEqual(['AMBIGUOUS_MATCH', 'MATCH_KEY_REQUIRED'])
  })

  it('plans an explicit role replacement even when users.role already matches', () => {
    const plan = planUpdateBatch({
      body: { items: [{ userId: lin.id, roleId: 'user' }] },
      usersById: new Map([[lin.id, lin]]),
      usersByEmail: new Map([[lin.email!, lin]]),
      knownRoleIds: new Set(['user']),
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.failures).toEqual([])
    expect(plan.rows).toEqual([
      expect.objectContaining({ userId: lin.id, roleId: 'user', changes: [] }),
    ])
  })

  it('requires both userId and email to resolve to the same person', () => {
    const plan = planUpdateBatch({
      body: {
        items: [
          { userId: lin.id, email: 'missing@example.com', department: '仓储' },
          { userId: 'missing-user', email: lin.email, department: '仓储' },
          { userId: 'missing-user', email: 'missing@example.com', department: '仓储' },
        ],
      },
      usersById: new Map([[lin.id, lin]]),
      usersByEmail: new Map([[lin.email!, lin]]),
      knownRoleIds: new Set(['user']),
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.rows).toEqual([])
    expect(plan.failures.map((row) => row.code)).toEqual([
      'AMBIGUOUS_MATCH',
      'AMBIGUOUS_MATCH',
      'USER_NOT_FOUND',
    ])
  })

  it('an item that asks for the status of an account it may not change finds nobody, in the words about an id nobody has', () => {
    const plan = (item: object, known: KnownBatchUser[]) => planUpdateBatch({
      body: { items: [item] },
      usersById: new Map(known.map((user) => [user.id, user])),
      usersByEmail: new Map(known.map((user) => [String(user.email), user])),
      knownRoleIds: new Set(['user']),
      statusRefused: new Set([lin.id]),
    })
    for (const named of [{ userId: lin.id }, { email: lin.email }, { userId: lin.id, email: lin.email }]) {
      for (const isActive of [false, true]) {
        const item = { ...named, isActive, name: '改名', roleId: 'user' }
        expect(plan(item, [lin])).toEqual(plan(item, []))
        expect(plan(item, [lin])).toMatchObject({ rows: [], failures: [{ ok: false, code: 'USER_NOT_FOUND' }] })
      }
      expect(plan({ ...named, name: '改名' }, [lin])).toMatchObject({ rows: [{ userId: lin.id, name: '改名' }], failures: [] })
    }
  })

  it('refuses disabling the actor and unknown users', () => {
    const plan = planStatusBatch({
      userIds: ['admin-1', 'missing'],
      isActive: false,
      actorId: 'admin-1',
      knownIds: new Set(['admin-1']),
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.rows).toHaveLength(0)
    expect(plan.failures.map((row) => row.code)).toEqual(['SELF_DISABLE_FORBIDDEN', 'USER_NOT_FOUND'])
  })

  it('requires the typed phrase and plans a recycle move instead of deleting the row', () => {
    const admin: KnownBatchUser = {
      id: 'admin-1',
      email: 'admin@example.com',
      name: '管理员',
      role: 'admin',
      department: null,
      isActive: true,
      isPlatformAdmin: true,
    }
    const users = new Map<string, KnownBatchUser>([[lin.id, lin], [admin.id, admin]])
    const missing = planDeleteBatch({
      userIds: ['user-lin'],
      mode: 'hard',
      confirmText: '删除',
      actorId: 'admin-1',
      knownIds: new Set(['user-lin']),
      knownUsers: users,
      livePlatformAdminCount: 1,
    })
    expect(missing.ok).toBe(false)
    if (missing.ok || !('code' in missing)) return
    expect(missing.code).toBe('CONFIRM_TEXT_MISMATCH')

    const planned = planDeleteBatch({
      userIds: [lin.id, admin.id, 'missing'],
      mode: 'hard',
      confirmText: HARD_DELETE_CONFIRM_TEXT,
      actorId: 'admin-1',
      knownIds: new Set([lin.id, admin.id]),
      knownUsers: users,
      livePlatformAdminCount: 1,
    })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect(planned.rows.map((row) => row.userId)).toEqual([lin.id])
    expect(planned.failures.map((row) => row.code)).toEqual(['SELF_DELETE_FORBIDDEN', 'USER_NOT_FOUND'])

    const disable = planDeleteBatch({
      userIds: ['user-lin'],
      mode: 'disable',
      confirmText: '停用',
      actorId: 'admin-1',
      knownIds: new Set(['user-lin']),
    })
    expect(disable.ok).toBe(true)
    if (!disable.ok) return
    expect(disable.rows.map((row) => row.userId)).toEqual(['user-lin'])
  })

  describe('items that end with the session watermark written', () => {
    const user = (isActive: boolean, extra: Partial<KnownBatchUser> = {}): KnownBatchUser => ({ id: 'user-lin', email: 'linlan@example.com', name: '林岚', role: 'user', department: null, isActive, ...extra })
    const update = (known: KnownBatchUser, item: Record<string, unknown>) => {
      const plan = planUpdateBatch({ body: { items: [{ userId: known.id, ...item }] }, usersById: new Map([[known.id, known]]), usersByEmail: new Map(), knownRoleIds: new Set(['user']) })
      if (!plan.ok) throw new Error('plan refused')
      return plan
    }

    it('an update that disables an account asks for its watermark', () => {
      const plan = update(user(true), { isActive: false })
      expect(plan.rows).toEqual([expect.objectContaining({ userId: 'user-lin', isActive: false, revokeSessions: true })])
      expect(plan.failures).toEqual([])
    })

    it('an update that asks for a disabled account that is already disabled is not dropped: it asks for the watermark alone', () => {
      const plan = update(user(false), { isActive: false })
      expect(plan.rows).toEqual([{ index: 0, userId: 'user-lin', email: 'linlan@example.com', revokeSessions: true, changes: [] }])
      expect(plan.failures).toEqual([])
    })

    it('an update that does not ask for a disabled account asks for no watermark', () => {
      expect(update(user(false), { isActive: true }).rows).toEqual([expect.not.objectContaining({ revokeSessions: true })])
      expect(update(user(true), { name: '林岚二' }).rows).toEqual([expect.not.objectContaining({ revokeSessions: true })])
      // Nothing asked for and nothing changed: the item is answered without being applied.
      const unchanged = update(user(true), { isActive: true })
      expect(unchanged.rows).toEqual([])
      expect(unchanged.failures).toEqual([expect.objectContaining({ ok: true, code: 'UNCHANGED' })])
    })

    it('a move to the recycle bin of an account that is already there goes on to be applied', () => {
      const known = user(false, { deletedAt: '2026-10-01T00:00:00.000Z' })
      const plan = planDeleteBatch({ userIds: [known.id], mode: 'hard', confirmText: HARD_DELETE_CONFIRM_TEXT, actorId: 'admin-1', knownIds: new Set([known.id]), knownUsers: new Map([[known.id, known]]), livePlatformAdminCount: 2 })
      expect(plan).toEqual({ ok: true, rows: [{ index: 0, userId: 'user-lin' }], failures: [] })
    })

    it('a move of a purged account is still refused by the plan', () => {
      const known = user(false, { deletedAt: '2026-10-01T00:00:00.000Z', purgedAt: '2026-10-02T00:00:00.000Z' })
      const plan = planDeleteBatch({ userIds: [known.id], mode: 'hard', confirmText: HARD_DELETE_CONFIRM_TEXT, actorId: 'admin-1', knownIds: new Set([known.id]), knownUsers: new Map([[known.id, known]]), livePlatformAdminCount: 2 })
      expect(plan).toMatchObject({ ok: true, rows: [], failures: [{ ok: false, code: 'ALREADY_PURGED' }] })
    })
  })

  it('refuses a new invite for an email that is still in the recycle bin', () => {
    const plan = planCreateBatch({
      body: { items: [{ email: 'linlan@example.com', name: '林岚' }] },
      existingEmails: new Set(),
      recycleEmails: new Set(['linlan@example.com']),
      knownRoleIds: new Set(),
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.rows).toHaveLength(0)
    expect(plan.failures[0]?.code).toBe('USER_IN_RECYCLE_BIN')
  })

  it('rejects enabling a pending user and still plans a profile-only update', () => {
    const pending: KnownBatchUser = {
      ...lin,
      id: 'user-pending',
      email: 'pending@example.com',
      name: '待激活',
      isActive: false,
      activationStatus: 'pending_activation',
      hasAdminAuthority: false,
    }
    const ready: KnownBatchUser = {
      ...lin,
      id: 'user-ready',
      email: 'ready@example.com',
      name: '已激活',
      isActive: false,
      activationStatus: 'activated',
      hasAdminAuthority: false,
    }
    const usersById = new Map([[pending.id, pending], [ready.id, ready]])
    const usersByEmail = new Map([[pending.email!, pending], [ready.email!, ready]])
    const update = planUpdateBatch({
      body: {
        items: [
          { userId: pending.id, isActive: true },
          { userId: pending.id, department: '质量部' },
          { userId: ready.id, isActive: true },
        ],
      },
      usersById,
      usersByEmail,
      knownRoleIds: new Set(['user']),
    })
    expect(update.ok).toBe(true)
    if (!update.ok) return
    expect(update.failures.map((row) => row.code)).toEqual(['PENDING_ACTIVATE_BYPASS_FORBIDDEN'])
    expect(update.rows.map((row) => row.userId)).toEqual([pending.id, ready.id])
    expect(update.rows[0]?.isActive).toBeUndefined()
    expect(update.rows[0]?.changes).toEqual([{ field: 'department', before: '装配车间', after: '质量部' }])
    expect(update.rows[1]?.isActive).toBe(true)

    const status = planStatusBatch({
      userIds: [pending.id, ready.id],
      isActive: true,
      actorId: 'admin-1',
      knownIds: new Set([pending.id, ready.id]),
      knownUsers: usersById,
    })
    expect(status.ok).toBe(true)
    if (!status.ok) return
    expect(status.failures.map((row) => row.code)).toEqual(['PENDING_ACTIVATE_BYPASS_FORBIDDEN'])
    expect(status.rows.map((row) => row.userId)).toEqual([ready.id])
  })

  it('counts only activated active admins in a mixed hard-delete preview and keeps the last valid admin', () => {
    const pendingAdmin: KnownBatchUser = {
      id: 'pending-admin',
      email: 'pending-admin@example.com',
      name: '待激活管理员',
      role: 'admin',
      department: null,
      isActive: true,
      activationStatus: 'pending_activation',
      hasAdminAuthority: true,
    }
    const disabledAdmin: KnownBatchUser = {
      id: 'disabled-admin',
      email: 'disabled-admin@example.com',
      name: '停用管理员',
      role: 'admin',
      department: null,
      isActive: false,
      activationStatus: 'activated',
      hasAdminAuthority: true,
    }
    const flagOnly: KnownBatchUser = {
      id: 'flag-only',
      email: 'flag-only@example.com',
      name: '仅标志',
      role: 'user',
      department: null,
      isActive: true,
      activationStatus: 'activated',
      hasAdminAuthority: false,
      isPlatformAdmin: true,
    }
    const validA: KnownBatchUser = {
      id: 'valid-a',
      email: 'valid-a@example.com',
      name: '管理员甲',
      role: 'admin',
      department: null,
      isActive: true,
      activationStatus: 'activated',
      hasAdminAuthority: true,
    }
    const validB: KnownBatchUser = {
      id: 'valid-b',
      email: 'valid-b@example.com',
      name: '管理员乙',
      role: 'user',
      department: null,
      isActive: true,
      activationStatus: 'activated',
      hasAdminAuthority: true,
    }
    const ordinary: KnownBatchUser = {
      ...lin,
      activationStatus: 'activated',
      hasAdminAuthority: false,
    }
    const users = new Map<string, KnownBatchUser>([
      [pendingAdmin.id, pendingAdmin],
      [disabledAdmin.id, disabledAdmin],
      [flagOnly.id, flagOnly],
      [validA.id, validA],
      [validB.id, validB],
      [ordinary.id, ordinary],
    ])
    const plan = planDeleteBatch({
      userIds: [pendingAdmin.id, disabledAdmin.id, flagOnly.id, validA.id, validB.id, ordinary.id],
      mode: 'hard',
      confirmText: HARD_DELETE_CONFIRM_TEXT,
      actorId: 'admin-actor',
      knownIds: new Set(users.keys()),
      knownUsers: users,
      livePlatformAdminCount: 2,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.rows.map((row) => row.userId)).toEqual([
      pendingAdmin.id,
      disabledAdmin.id,
      flagOnly.id,
      validA.id,
      ordinary.id,
    ])
    expect(plan.failures).toEqual([
      expect.objectContaining({ userId: validB.id, code: 'LAST_PLATFORM_ADMIN', ok: false }),
    ])
  })
})
