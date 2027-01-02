/**
 * Pure planning for admin user batch create / update / disable / delete.
 * Routes apply the rows; this module does not touch the database.
 *
 * mode=hard moves accounts into the recycle bin (soft delete). It does not remove the
 * row: attendance, audit, and directory history keep the user id. Later purge anonymizes it.
 */

import { assertPendingUserCannotBeActivatedViaGenericStatusApi, PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE } from '../auth/user-activation'

export const ADMIN_USER_BATCH_LIMIT = 100
export const DISABLE_CONFIRM_TEXT = '停用'
/** Chinese confirmation. English UI sends HARD_DELETE_CONFIRM_TEXT_EN. Both move to the recycle bin. */
export const HARD_DELETE_CONFIRM_TEXT = '移入回收站'
export const HARD_DELETE_CONFIRM_TEXT_EN = 'Move to recycle bin'
export const HARD_DELETE_CONFIRM_TEXTS = [HARD_DELETE_CONFIRM_TEXT, HARD_DELETE_CONFIRM_TEXT_EN] as const

export function acceptsRecycleMoveConfirm(value: unknown): boolean {
  return typeof value === 'string' && (HARD_DELETE_CONFIRM_TEXTS as readonly string[]).includes(value)
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export type BatchItemResult = {
  index: number
  ok: boolean
  email: string | null
  userId: string | null
  code: string | null
  message: string
  temporaryPassword?: string
  changes?: Array<{ field: string; before: string | null; after: string | null }>
  /** True when the item may be submitted again as it is. */
  retryable?: boolean
  /** What the item already changed when it is not a success. Absent when nothing was written. */
  applied?: Record<string, boolean>
}

export type PlannedCreateRow = {
  index: number
  email: string
  name: string
  roleId: string | null
  department: string | null
}

export type KnownBatchUser = {
  id: string
  email: string | null
  name: string | null
  role: string | null
  department: string | null
  isActive: boolean
  activationStatus?: string | null
  deletedAt?: string | null
  purgedAt?: string | null
  /** Legacy `users.role = admin` or an RBAC `user_roles` admin membership. The is_admin flag is not authority. */
  hasAdminAuthority?: boolean
  isPlatformAdmin?: boolean
}

export type PlannedUpdate = {
  index: number
  userId: string
  email: string | null
  name?: string
  department?: string | null
  roleId?: string
  isActive?: boolean
  /** The item asks for a disabled account: its session watermark is written, changed or not. */
  revokeSessions?: true
  changes: Array<{ field: string; before: string | null; after: string | null }>
}

type PlanOk<T> = { ok: true; rows: T[]; failures: BatchItemResult[] }
type PlanErr = { ok: false; status: number; code: string; message: string }

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/[<>'"&;]/g, '').slice(0, max)
}

function cleanEmail(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim().toLowerCase().slice(0, 255)
}

function cleanRoleId(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, 64)
}

function pendingActivationRefusal(status: unknown, nextIsActive: boolean): { code: string; message: string } | null {
  try {
    assertPendingUserCannotBeActivatedViaGenericStatusApi(status, nextIsActive)
    return null
  } catch (error) {
    if ((error as { code?: string }).code !== PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE) throw error
    return { code: PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE, message: (error as Error).message }
  }
}

/**
 * Preview budget only. A spare admin is activated, active, not recycled, and not raw-disabled,
 * with legacy role admin or an RBAC admin membership. The is_admin flag alone does not count.
 * The recycle move still decides with isLastSignInPlatformAdmin under its transaction lock.
 */
function countsAsBackupEligibleAdmin(user: KnownBatchUser | undefined): boolean {
  if (!user?.isActive) return false
  if (user.deletedAt || user.purgedAt) return false
  if (user.activationStatus !== 'activated') return false
  if (user.role === 'disabled') return false
  return user.role === 'admin' || user.hasAdminAuthority === true
}

export function nameFromEmail(email: string): string {
  const local = email.split('@')[0] || ''
  const cleaned = local.replace(/[<>'"&;]/g, '').slice(0, 100)
  return cleaned.length >= 2 ? cleaned : ''
}

function readItems(input: unknown): { items: unknown[] } | PlanErr {
  const body = asRecord(input) ?? {}
  const items = body.items
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, status: 400, code: 'BATCH_EMPTY', message: '请至少提交一行' }
  }
  if (items.length > ADMIN_USER_BATCH_LIMIT) {
    return {
      ok: false,
      status: 400,
      code: 'BATCH_LIMIT_EXCEEDED',
      message: `一次最多 ${ADMIN_USER_BATCH_LIMIT} 行`,
    }
  }
  return { items }
}

export function planCreateBatch(input: {
  body: unknown
  existingEmails: ReadonlySet<string>
  knownRoleIds: ReadonlySet<string>
  recycleEmails?: ReadonlySet<string>
}): PlanOk<PlannedCreateRow> | PlanErr {
  const read = readItems(input.body)
  if (!('items' in read)) return read

  const seen = new Set<string>()
  const rows: PlannedCreateRow[] = []
  const failures: BatchItemResult[] = []

  read.items.forEach((raw, index) => {
    const record = asRecord(raw) ?? {}
    const email = cleanEmail(record.email)
    const explicitName = cleanText(record.name, 100)
    const name = explicitName || nameFromEmail(email)
    const roleId = cleanRoleId(record.roleId)
    const department = cleanText(record.department, 100) || null

    const fail = (code: string, message: string) => {
      failures.push({ index, ok: false, email: email || null, userId: null, code, message })
    }

    if (!email || !EMAIL_PATTERN.test(email)) {
      fail('INVALID_EMAIL', '邮箱格式不正确')
      return
    }
    if (seen.has(email)) {
      fail('DUPLICATE_EMAIL_IN_BATCH', '本批中邮箱重复')
      return
    }
    seen.add(email)
    if (input.recycleEmails?.has(email)) {
      fail('USER_IN_RECYCLE_BIN', '该邮箱在回收站中，请先恢复或等待清除后再邀请')
      return
    }
    if (input.existingEmails.has(email)) {
      fail('EMAIL_ALREADY_EXISTS', '邮箱已存在')
      return
    }
    if (name.length < 2 || name.length > 100) {
      fail('INVALID_NAME', '姓名需为 2–100 个字符；粘贴邮箱时会用邮箱名作为姓名')
      return
    }
    if (roleId && !input.knownRoleIds.has(roleId)) {
      fail('ROLE_NOT_FOUND', '角色不存在')
      return
    }
    rows.push({ index, email, name, roleId: roleId || null, department })
  })

  return { ok: true, rows, failures }
}

export function planUpdateBatch(input: {
  body: unknown
  usersById: ReadonlyMap<string, KnownBatchUser>
  usersByEmail: ReadonlyMap<string, KnownBatchUser>
  knownRoleIds: ReadonlySet<string>
  /** Accounts the request may not switch off or on: an item that asks for that finds nobody by them. */
  statusRefused?: ReadonlySet<string>
}): PlanOk<PlannedUpdate> | PlanErr {
  const read = readItems(input.body)
  if (!('items' in read)) return read

  const rows: PlannedUpdate[] = []
  const failures: BatchItemResult[] = []

  read.items.forEach((raw, index) => {
    const record = asRecord(raw) ?? {}
    const userId = typeof record.userId === 'string' ? record.userId.trim() : ''
    const email = cleanEmail(record.email)
    const hasDepartment = Object.prototype.hasOwnProperty.call(record, 'department') && record.department !== undefined
    const hasRole = Object.prototype.hasOwnProperty.call(record, 'roleId') && cleanRoleId(record.roleId) !== ''
    const hasActive = typeof record.isActive === 'boolean'
    const hasName = typeof record.name === 'string' && cleanText(record.name, 100) !== ''

    const fail = (code: string, message: string, id: string | null = null) => {
      failures.push({ index, ok: false, email: email || null, userId: id, code, message })
    }

    if (!userId && !email) {
      fail('MATCH_KEY_REQUIRED', '需要用户 ID 或邮箱才能匹配')
      return
    }

    const named = (user: KnownBatchUser | undefined) => (user && hasActive && input.statusRefused?.has(user.id) ? undefined : user)
    const byId = userId ? named(input.usersById.get(userId)) : undefined
    const byEmail = email ? named(input.usersByEmail.get(email)) : undefined
    if (userId && email) {
      if (!(byId && byEmail && byId.id === byEmail.id)) {
        if (!byId && !byEmail) {
          fail('USER_NOT_FOUND', '找不到该用户', userId)
        } else {
          fail('AMBIGUOUS_MATCH', '用户 ID 与邮箱不是同一个人', byId?.id ?? userId)
        }
        return
      }
    } else if (userId && !byId) {
      fail('USER_NOT_FOUND', '找不到该用户', userId)
      return
    } else if (email && !byEmail) {
      fail('USER_NOT_FOUND', '找不到该邮箱对应的用户')
      return
    }
    const user = byId || byEmail
    if (!user) {
      fail('USER_NOT_FOUND', '找不到该用户')
      return
    }
    if (user.purgedAt) {
      fail('ALREADY_PURGED', '该账号已清除', user.id)
      return
    }
    if (user.deletedAt) {
      fail('USER_IN_RECYCLE_BIN', '该用户在回收站中，请先恢复', user.id)
      return
    }
    if (hasActive && record.isActive === true) {
      const activationRefusal = pendingActivationRefusal(user.activationStatus, true)
      if (activationRefusal) {
        fail(activationRefusal.code, activationRefusal.message, user.id)
        return
      }
    }

    const roleId = cleanRoleId(record.roleId)
    if (hasRole && !input.knownRoleIds.has(roleId)) {
      fail('ROLE_NOT_FOUND', '角色不存在', user.id)
      return
    }

    const changes: PlannedUpdate['changes'] = []
    const planned: PlannedUpdate = { index, userId: user.id, email: user.email, changes }

    if (hasDepartment) {
      const next = cleanText(record.department, 100) || null
      if ((user.department || null) !== next) {
        planned.department = next
        changes.push({ field: 'department', before: user.department, after: next })
      }
    }
    if (hasName) {
      const nextName = cleanText(record.name, 100)
      if (nextName.length < 2) {
        fail('INVALID_NAME', '姓名需为 2–100 个字符', user.id)
        return
      }
      if ((user.name || '') !== nextName) {
        planned.name = nextName
        changes.push({ field: 'name', before: user.name, after: nextName })
      }
    }
    if (hasRole) {
      planned.roleId = roleId
      if (user.role !== roleId) {
        changes.push({ field: 'roleId', before: user.role, after: roleId })
      }
    }
    if (hasActive && user.isActive !== record.isActive) {
      planned.isActive = record.isActive as boolean
      changes.push({
        field: 'isActive',
        before: user.isActive ? 'true' : 'false',
        after: (record.isActive as boolean) ? 'true' : 'false',
      })
    }

    // A request to disable ends with the session watermark written also when the account is already
    // disabled: submitting the item again completes a watermark that was not written the first time.
    if (hasActive && record.isActive === false) planned.revokeSessions = true

    if (changes.length === 0 && planned.roleId === undefined && !planned.revokeSessions) {
      failures.push({
        index,
        ok: true,
        email: user.email,
        userId: user.id,
        code: 'UNCHANGED',
        message: '没有变化',
        changes: [],
      })
      return
    }
    rows.push(planned)
  })

  return { ok: true, rows, failures }
}

export function planStatusBatch(input: {
  userIds: unknown
  isActive: unknown
  actorId: string
  knownIds: ReadonlySet<string>
  knownUsers?: ReadonlyMap<string, KnownBatchUser>
}): PlanOk<{ index: number; userId: string }> | PlanErr {
  if (typeof input.isActive !== 'boolean') {
    return { ok: false, status: 400, code: 'STATUS_REQUIRED', message: '需要 isActive 布尔值' }
  }
  if (!Array.isArray(input.userIds) || input.userIds.length === 0) {
    return { ok: false, status: 400, code: 'BATCH_EMPTY', message: '请至少选择一名用户' }
  }
  const ids = input.userIds
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean)
  if (ids.length === 0) {
    return { ok: false, status: 400, code: 'BATCH_EMPTY', message: '请至少选择一名用户' }
  }
  if (ids.length > ADMIN_USER_BATCH_LIMIT) {
    return {
      ok: false,
      status: 400,
      code: 'BATCH_LIMIT_EXCEEDED',
      message: `一次最多 ${ADMIN_USER_BATCH_LIMIT} 人`,
    }
  }

  const rows: Array<{ index: number; userId: string }> = []
  const failures: BatchItemResult[] = []
  ids.forEach((userId, index) => {
    const known = input.knownUsers?.get(userId)
    if (!input.knownIds.has(userId) && !known) {
      failures.push({
        index,
        ok: false,
        email: null,
        userId,
        code: 'USER_NOT_FOUND',
        message: '找不到该用户',
      })
      return
    }
    if (known?.purgedAt) {
      failures.push({
        index,
        ok: false,
        email: known.email,
        userId,
        code: 'ALREADY_PURGED',
        message: '该账号已清除',
      })
      return
    }
    if (known?.deletedAt) {
      failures.push({
        index,
        ok: false,
        email: known.email,
        userId,
        code: 'USER_IN_RECYCLE_BIN',
        message: '该用户在回收站中，请先恢复',
      })
      return
    }
    if (input.isActive === false && userId === input.actorId) {
      failures.push({
        index,
        ok: false,
        email: null,
        userId,
        code: 'SELF_DISABLE_FORBIDDEN',
        message: '不能停用自己的账号',
      })
      return
    }
    const activationRefusal = pendingActivationRefusal(known?.activationStatus, input.isActive === true)
    if (activationRefusal) {
      failures.push({ index, ok: false, email: known?.email ?? null, userId, ...activationRefusal })
      return
    }
    rows.push({ index, userId })
  })
  return { ok: true, rows, failures }
}

export function planDeleteBatch(input: {
  userIds: unknown
  mode: unknown
  confirmText: unknown
  actorId: string
  knownIds: ReadonlySet<string>
  knownUsers?: ReadonlyMap<string, KnownBatchUser>
  livePlatformAdminCount?: number
}): PlanOk<{ index: number; userId: string }> | PlanErr {
  const mode = input.mode === 'hard' ? 'hard' : input.mode === 'disable' ? 'disable' : ''
  if (!mode) {
    return { ok: false, status: 400, code: 'DELETE_MODE_REQUIRED', message: 'mode 只能是 disable 或 hard' }
  }
  if (mode === 'hard') {
    if (!acceptsRecycleMoveConfirm(input.confirmText)) {
      return { ok: false, status: 400, code: 'CONFIRM_TEXT_MISMATCH', message: `请输入「${HARD_DELETE_CONFIRM_TEXT}」以确认` }
    }
  } else if (input.confirmText !== DISABLE_CONFIRM_TEXT) {
    return { ok: false, status: 400, code: 'CONFIRM_TEXT_MISMATCH', message: `请输入「${DISABLE_CONFIRM_TEXT}」以确认` }
  }
  if (mode === 'hard') return planRecycleMove(input)
  return planStatusBatch({
    userIds: input.userIds,
    isActive: false,
    actorId: input.actorId,
    knownIds: input.knownIds,
    knownUsers: input.knownUsers,
  })
}

function planRecycleMove(input: {
  userIds: unknown
  actorId: string
  knownIds: ReadonlySet<string>
  knownUsers?: ReadonlyMap<string, KnownBatchUser>
  livePlatformAdminCount?: number
}): PlanOk<{ index: number; userId: string }> | PlanErr {
  if (!Array.isArray(input.userIds) || input.userIds.length === 0) {
    return { ok: false, status: 400, code: 'BATCH_EMPTY', message: '请至少选择一名用户' }
  }
  const ids = input.userIds
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean)
  if (ids.length === 0) {
    return { ok: false, status: 400, code: 'BATCH_EMPTY', message: '请至少选择一名用户' }
  }
  if (ids.length > ADMIN_USER_BATCH_LIMIT) {
    return {
      ok: false,
      status: 400,
      code: 'BATCH_LIMIT_EXCEEDED',
      message: `一次最多 ${ADMIN_USER_BATCH_LIMIT} 人`,
    }
  }

  let adminsRemaining = input.livePlatformAdminCount ?? Number.POSITIVE_INFINITY
  const rows: Array<{ index: number; userId: string }> = []
  const failures: BatchItemResult[] = []
  ids.forEach((userId, index) => {
    const known = input.knownUsers?.get(userId)
    const fail = (code: string, message: string, ok = false) => {
      failures.push({
        index,
        ok,
        email: known?.email ?? null,
        userId,
        code,
        message,
      })
    }
    if (userId === input.actorId) {
      fail('SELF_DELETE_FORBIDDEN', '不能把自己的账号移入回收站')
      return
    }
    if (!input.knownIds.has(userId) && !known) {
      fail('USER_NOT_FOUND', '找不到该用户')
      return
    }
    if (known?.purgedAt) {
      fail('ALREADY_PURGED', '该账号已清除，无法再移入回收站')
      return
    }
    if (known?.deletedAt) {
      // Moving an account that is already there changes nothing and writes its session watermark:
      // the item goes on, so that a watermark that was not written the first time is completed.
      rows.push({ index, userId })
      return
    }
    if (countsAsBackupEligibleAdmin(known)) {
      if (adminsRemaining <= 1) {
        fail('LAST_PLATFORM_ADMIN', '至少保留一名可登录的平台管理员')
        return
      }
      adminsRemaining -= 1
    }
    rows.push({ index, userId })
  })
  return { ok: true, rows, failures }
}
