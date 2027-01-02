import type { Request, Response, Router } from 'express'
import * as bcrypt from 'bcryptjs'
import * as crypto from 'crypto'
import { auditLog } from '../audit/audit'
import { sessionRevocationFailedItem, sessionRevocationFailureMeta, revokeUserSessions, sessionWatermarkOutcome } from '../auth/session-revocation'
import { assertPendingUserCannotBeActivatedViaGenericStatusApi, PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE } from '../auth/user-activation'
import {
  countLivePlatformAdmins,
  isLastSignInPlatformAdmin,
  lockPlatformAdminInvariant,
  moveUsersToRecycleBin,
  resolveUserRecycleRetentionDays,
} from '../admin/user-recycle'
import {
  ADMIN_USER_BATCH_LIMIT,
  planCreateBatch,
  planDeleteBatch,
  planStatusBatch,
  planUpdateBatch,
  type BatchItemResult,
  type KnownBatchUser,
  type PlannedCreateRow,
  type PlannedUpdate,
} from '../admin/user-batch-plan'
import { createAdminBatchUserCommand } from '../admin/admin-user-batch-birth-command'
import { transaction, USER_ACCESS_OUTCOME_UNKNOWN_CODE, USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, UserAccessOutcomeUnknownError } from '../auth/user-access-transaction'
import { query } from '../db/pg'
import {
  declareUsersForAccessGraphWrite,
  lockUsersForAccessGraphWrite,
  supersedeDeprovisionEvidenceForAccessGraphWrite,
} from '../directory/access-graph-mutex'
import { authenticate } from '../middleware/auth'
import { requireActingOrg } from '../org/acting-org'
import { assertOwnAccounts, GrantTargetOutsideOrgError, keepOwnAccounts, ownAccountSql } from '../org/grant-target'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { orgRoleCondition } from '../org/role-home-org'
import { isUserAccessBusyError, USER_ACCESS_BUSY_HTTP_CODE, USER_ACCESS_WRITE_DEADLINE_MS } from '../auth/user-access-lock'
import { hasLegacyAdminClaim } from '../rbac/platform-admin'
import {
  disableNamespaceAdmissionsWithoutRoles,
  listRoleNamespaces,
  lockNamespaceAdmissionWrites,
} from '../rbac/namespace-admission'
import { assignUserRoles, unassignUserRoles } from '../rbac/role-assignment'
import { invalidateUserPerms, isAdmin as isRbacAdmin } from '../rbac/service'
import { jsonError, jsonOk } from '../util/response'

const PLATFORM_ADMIN_ROLE_ID = 'admin'

function getRequestUserId(req: Request): string {
  const raw = req.user as Record<string, unknown> | undefined
  const userId = raw?.id ?? raw?.userId ?? raw?.sub
  return typeof userId === 'string' ? userId.trim() : ''
}

async function ensureBatchAdmin(req: Request, res: Response): Promise<string | null> {
  const userId = getRequestUserId(req)
  if (!userId) {
    jsonError(res, 401, 'UNAUTHENTICATED', 'Authentication required')
    return null
  }
  const allowed = hasLegacyAdminClaim(req) || await isRbacAdmin(userId)
  if (!allowed) {
    jsonError(res, 403, 'FORBIDDEN', 'Admin access required')
    return null
  }
  return userId
}

function summarize(results: BatchItemResult[]) {
  const successCount = results.filter((item) => item.ok).length
  const failureCount = results.length - successCount
  return { successCount, failureCount, results }
}

function generateTemporaryPassword(): string {
  return `Tmp-${crypto.randomBytes(8).toString('base64url')}9A`
}

function getBcryptSaltRounds(): number {
  const parsed = Number(process.env.BCRYPT_SALT_ROUNDS || 10)
  return Number.isFinite(parsed) && parsed >= 8 ? parsed : 10
}

async function loadKnownUsers(ids: string[], emails: string[]): Promise<KnownBatchUser[]> {
  if (ids.length === 0 && emails.length === 0) return []
  const result = await query<{
    id: string
    email: string | null
    name: string | null
    role: string | null
    department: string | null
    is_active: boolean
    activation_status: string | null
    deleted_at: string | null
    purged_at: string | null
    has_admin_authority: boolean
  }>(
    `SELECT id, email, name, role, department, is_active, activation_status, deleted_at, purged_at,
            (
              role = 'admin'
              OR EXISTS (
                SELECT 1 FROM user_roles ur WHERE ur.user_id = users.id AND ur.role_id = 'admin'
              )
            ) AS has_admin_authority
     FROM users
     WHERE id = ANY($1::text[])
        OR lower(email) = ANY($2::text[])`,
    [ids, emails],
  )
  return result.rows.map((row) => ({
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    department: row.department,
    isActive: row.is_active,
    activationStatus: row.activation_status,
    deletedAt: row.deleted_at ? String(row.deleted_at) : null,
    purgedAt: row.purged_at ? String(row.purged_at) : null,
    hasAdminAuthority: row.has_admin_authority === true,
  }))
}

/** In strict mode the accounts another organization looks after are as unknown as an id or an address nobody has. */
async function loadOwnUsers(orgId: string | undefined, ids: string[], emails: string[] = []): Promise<KnownBatchUser[]> {
  const known = await loadKnownUsers(ids, emails)
  const own = new Set(await keepOwnAccounts(query, orgId, known.map((user) => user.id)))
  return known.filter((user) => own.has(user.id))
}

/** In strict mode a role that another organization made is as unknown as one that does not exist. */
async function loadRoleIds(orgId: string | undefined, roleIds: string[]): Promise<Set<string>> {
  if (roleIds.length === 0) return new Set()
  const params: unknown[] = [roleIds]
  const ofOrg = orgRoleCondition({ actingOrgId: orgId, isAdminRole: true }, 'id', params)
  const result = await query<{ id: string }>(
    `SELECT id FROM roles WHERE id = ANY($1::text[])${ofOrg}`,
    params,
  )
  return new Set(result.rows.map((row) => row.id))
}

async function auditItem(
  actorId: string,
  action: string,
  userId: string,
  meta: Record<string, unknown>,
): Promise<void> {
  await auditLog({
    actorId,
    actorType: 'user',
    action,
    resourceType: 'user',
    resourceId: userId,
    meta: { adminUserId: actorId, ...meta },
  })
}

export async function handleAdminUserBatchCreate(req: Request, res: Response, adminUserId: string): Promise<void> {
  const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
  if (orgId === null) return
  try {
    const rawItems = Array.isArray(req.body?.items) ? req.body.items as unknown[] : []
    if (rawItems.length > ADMIN_USER_BATCH_LIMIT) {
      return jsonError(res, 400, 'BATCH_LIMIT_EXCEEDED', `一次最多 ${ADMIN_USER_BATCH_LIMIT} 行`)
    }
    const emails = rawItems
      .map((item) => (item && typeof item === 'object' ? String((item as { email?: unknown }).email || '') : ''))
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)
    const roleIds = rawItems
      .map((item) => (item && typeof item === 'object' ? String((item as { roleId?: unknown }).roleId || '') : ''))
      .map((roleId) => roleId.trim())
      .filter(Boolean)

    // An address is taken wherever the account is. That it waits in the recycle bin is said of the own people only: nobody
    // else can be restored here, and it would tell whom another organization has just deleted.
    const ownInBin = orgId === undefined ? '' : ` AND ${ownAccountSql('users', '$2::text')}`
    const [existing, knownRoleIds] = await Promise.all([
      emails.length
        ? query<{ email: string; in_recycle: boolean }>(
          `SELECT lower(email) AS email, (deleted_at IS NOT NULL AND purged_at IS NULL${ownInBin}) AS in_recycle FROM users WHERE lower(email) = ANY($1::text[])`,
          orgId === undefined ? [emails] : [emails, orgId],
        )
        : Promise.resolve({ rows: [] as Array<{ email: string; in_recycle: boolean }> }),
      loadRoleIds(orgId, roleIds),
    ])
    const plan = planCreateBatch({
      body: req.body,
      existingEmails: new Set(existing.rows.filter((row) => !row.in_recycle).map((row) => row.email)),
      recycleEmails: new Set(existing.rows.filter((row) => row.in_recycle).map((row) => row.email)),
      knownRoleIds,
    })
    if (plan.ok === false) return jsonError(res, plan.status, plan.code, plan.message)

    const created: BatchItemResult[] = []
    for (const row of plan.rows) {
      created.push(await createOne(adminUserId, row, orgId))
    }
    const results = [...plan.failures, ...created].sort((left, right) => left.index - right.index)
    await auditLog({
      actorId: adminUserId,
      actorType: 'user',
      action: 'create',
      resourceType: 'user-batch',
      resourceId: 'create',
      meta: {
        adminUserId,
        limit: ADMIN_USER_BATCH_LIMIT,
        successCount: results.filter((item) => item.ok).length,
        failureCount: results.filter((item) => !item.ok).length,
      },
    })
    res.setHeader('Cache-Control', 'no-store')
    return jsonOk(res, summarize(results))
  } catch {
    return jsonError(res, 500, 'BATCH_CREATE_FAILED', '批量创建失败')
  }
}

export async function handleAdminUserBatchUpdate(req: Request, res: Response, adminUserId: string): Promise<void> {
  const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
  if (orgId === null) return
  try {
    const rawItems = Array.isArray(req.body?.items) ? req.body.items as Array<Record<string, unknown>> : []
    if (rawItems.length > ADMIN_USER_BATCH_LIMIT) {
      return jsonError(res, 400, 'BATCH_LIMIT_EXCEEDED', `一次最多 ${ADMIN_USER_BATCH_LIMIT} 行`)
    }
    const ids = rawItems.map((item) => (typeof item?.userId === 'string' ? item.userId.trim() : '')).filter(Boolean)
    const emails = rawItems.map((item) => (typeof item?.email === 'string' ? item.email.trim().toLowerCase() : '')).filter(Boolean)
    const roleIds = rawItems.map((item) => (typeof item?.roleId === 'string' ? item.roleId.trim() : '')).filter(Boolean)
    const known = await loadOwnUsers(orgId, ids, emails)
    const usersById = new Map(known.map((user) => [user.id, user]))
    const usersByEmail = new Map(known.filter((user) => user.email).map((user) => [String(user.email).toLowerCase(), user]))
    const plan = planUpdateBatch({
      body: req.body,
      usersById,
      usersByEmail,
      knownRoleIds: await loadRoleIds(orgId, roleIds),
    })
    if (plan.ok === false) return jsonError(res, plan.status, plan.code, plan.message)

    const dryRun = req.body?.dryRun === true
    const applied: BatchItemResult[] = []
    for (const row of plan.rows) {
      if (dryRun) {
        // A row planned only for its session watermark changes nothing: it previews as unchanged.
        const watermarkOnly = row.revokeSessions === true && row.changes.length === 0 && row.roleId === undefined
        applied.push(watermarkOnly
          ? { index: row.index, ok: true, email: row.email, userId: row.userId, code: 'UNCHANGED', message: '没有变化', changes: [] }
          : {
            index: row.index,
            ok: true,
            email: row.email,
            userId: row.userId,
            code: 'DRY_RUN',
            message: '预览，尚未写入',
            changes: row.changes,
          })
        continue
      }
      applied.push(await applyUpdate(adminUserId, row, orgId) ?? unknownItem(rawItems[row.index], row.index))
    }
    const results = [...plan.failures, ...applied].sort((left, right) => left.index - right.index)
    if (!dryRun) {
      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'update',
        resourceType: 'user-batch',
        resourceId: 'update',
        meta: {
          adminUserId,
          successCount: results.filter((item) => item.ok).length,
          failureCount: results.filter((item) => !item.ok).length,
        },
      })
    }
    return jsonOk(res, { ...summarize(results), dryRun })
  } catch {
    return jsonError(res, 500, 'BATCH_UPDATE_FAILED', '批量更新失败')
  }
}

export async function handleAdminUserBatchDisable(req: Request, res: Response, adminUserId: string): Promise<void> {
  const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
  if (orgId === null) return
  try {
    const payload = await applyStatus(adminUserId, req.body?.userIds, req.body?.isActive, orgId)
    if ('error' in payload) return jsonError(res, payload.error.status, payload.error.code, payload.error.message)
    return jsonOk(res, payload)
  } catch {
    return jsonError(res, 500, 'BATCH_STATUS_FAILED', '批量停用失败')
  }
}

export async function handleAdminUserBatchDelete(req: Request, res: Response, adminUserId: string): Promise<void> {
  const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
  if (orgId === null) return
  try {
    const ids = Array.isArray(req.body?.userIds)
      ? req.body.userIds.filter((value: unknown): value is string => typeof value === 'string')
      : []
    const known = await loadOwnUsers(orgId, ids.map((id) => id.trim()).filter(Boolean))
    const knownUsers = new Map(known.map((user) => [user.id, user]))
    const livePlatformAdminCount = req.body?.mode === 'hard' ? await countLivePlatformAdmins() : undefined
    const plan = planDeleteBatch({
      userIds: req.body?.userIds,
      mode: req.body?.mode,
      confirmText: req.body?.confirmText,
      actorId: adminUserId,
      knownIds: new Set(known.map((user) => user.id)),
      knownUsers,
      livePlatformAdminCount,
    })
    if (plan.ok === false) return jsonError(res, plan.status, plan.code, plan.message)

    const mode = req.body?.mode === 'hard' ? 'recycle' : 'disable'
    const applied: BatchItemResult[] = mode === 'recycle'
      ? await moveUsersToRecycleBin({
        actorId: adminUserId,
        rows: plan.rows,
        retentionDays: resolveUserRecycleRetentionDays(),
        actingOrgId: orgId,
      })
      : []
    if (mode === 'disable') {
      for (const row of plan.rows) {
        applied.push(await setActive(adminUserId, row.userId, false, row.index, orgId))
      }
    }
    const results = [...plan.failures, ...applied].sort((left, right) => left.index - right.index)
    await auditLog({
      actorId: adminUserId,
      actorType: 'user',
      action: 'delete',
      resourceType: 'user-batch',
      resourceId: mode,
      meta: {
        adminUserId,
        mode,
        retentionDays: mode === 'recycle' ? resolveUserRecycleRetentionDays() : undefined,
        successCount: results.filter((item) => item.ok).length,
        failureCount: results.filter((item) => !item.ok).length,
      },
    })
    return jsonOk(res, { ...summarize(results), mode })
  } catch {
    return jsonError(res, 500, 'BATCH_DELETE_FAILED', '批量删除失败')
  }
}

export function registerAdminUserBatchRoutes(router: Router): void {
  router.post('/api/admin/users/batch/create', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensureBatchAdmin(req, res)
    if (!adminUserId) return
    await handleAdminUserBatchCreate(req, res, adminUserId)
  })
  router.post('/api/admin/users/batch/update', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensureBatchAdmin(req, res)
    if (!adminUserId) return
    await handleAdminUserBatchUpdate(req, res, adminUserId)
  })
  router.post('/api/admin/users/batch/disable', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensureBatchAdmin(req, res)
    if (!adminUserId) return
    await handleAdminUserBatchDisable(req, res, adminUserId)
  })
  router.post('/api/admin/users/batch/delete', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensureBatchAdmin(req, res)
    if (!adminUserId) return
    await handleAdminUserBatchDelete(req, res, adminUserId)
  })
}

/** In strict mode the account is made in the organization of the session: at home there, a member, and with a role of it. */
async function createOne(adminUserId: string, row: PlannedCreateRow, orgId: string | undefined): Promise<BatchItemResult> {
  const userId = crypto.randomUUID()
  const temporaryPassword = generateTemporaryPassword()
  const index = row.index
  const email = row.email
  const name = row.name
  const department = row.department
  const roleId = row.roleId
  try {
    const passwordHash = await bcrypt.hash(temporaryPassword, getBcryptSaltRounds())
    await createAdminBatchUserCommand({
      actorId: adminUserId,
      userId,
      email,
      name,
      department,
      passwordHash,
      roleId,
      orgId,
    })
    invalidateUserPerms(userId)
    await auditItem(adminUserId, 'create', userId, {
      email,
      roleId,
      department,
    })
    return {
      index,
      ok: true,
      email,
      userId,
      code: null,
      message: '已创建',
      temporaryPassword,
    }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code || 'CREATE_FAILED') : 'CREATE_FAILED'
    return {
      index,
      ok: false,
      email,
      userId: null,
      code,
      // The role of another organization is answered in the words the plan has for one that does not exist.
      message: orgId && code === 'ROLE_NOT_FOUND' ? '角色不存在' : '创建失败',
    }
  }
}

/** What an item is answered that names nobody, by the plan itself so that the two cannot differ. */
function unknownItem(raw: unknown, index: number): BatchItemResult {
  const plan = planUpdateBatch({ body: { items: [raw] }, usersById: new Map(), usersByEmail: new Map(), knownRoleIds: new Set() })
  if (plan.ok === false) throw new Error(plan.code)
  return { ...plan.failures[0], index }
}

/** Null: the item names an account that turned out to be another organization's, and nothing is written. */
async function applyUpdate(adminUserId: string, row: PlannedUpdate, orgId: string | undefined): Promise<BatchItemResult | null> {
  try {
    if (row.isActive === false && row.userId === adminUserId) {
      return {
        index: row.index,
        ok: false,
        email: row.email,
        userId: row.userId,
        code: 'SELF_DISABLE_FORBIDDEN',
        message: '不能停用自己的账号',
        changes: row.changes,
      }
    }
    const mayDropSignInAdmin = (row.roleId !== undefined && row.roleId !== PLATFORM_ADMIN_ROLE_ID) || row.isActive === false
    // Each item of a batch has its own budget, started when the item starts.
    const deadlineAt = Date.now() + USER_ACCESS_WRITE_DEADLINE_MS
    if (row.revokeSessions && row.changes.length === 0 && row.roleId === undefined) {
      // The account is already disabled and nothing else is asked for: only the watermark is written.
      const watermark = await sessionWatermarkOutcome(() => revokeUserSessions(row.userId, { updatedBy: adminUserId, reason: 'user-disabled', deadlineAt, actingOrgId: orgId }))
      if (!watermark.written) {
        await auditItem(adminUserId, 'update', row.userId, { changes: row.changes, ...sessionRevocationFailureMeta(watermark.outcomeUnknown) })
        return { index: row.index, email: row.email, userId: row.userId, ...sessionRevocationFailedItem({ isActive: false }, watermark.outcomeUnknown), changes: row.changes }
      }
      return { index: row.index, ok: true, email: row.email, userId: row.userId, code: 'UNCHANGED', message: '没有变化', changes: [] }
    }
    await transaction(async (client) => {
      await declareUsersForAccessGraphWrite(client, [row.userId], { deadlineAt })
      if (mayDropSignInAdmin) await lockPlatformAdminInvariant(client)
      if (row.roleId) {
        const held = await client.query('SELECT id FROM roles WHERE id = $1 FOR SHARE', [row.roleId])
        if (!held.rows.length) throw Object.assign(new Error('角色不存在'), { code: 'ROLE_NOT_FOUND' })
      }
      await lockNamespaceAdmissionWrites(client, row.userId)
      const lockedUser = (await lockUsersForAccessGraphWrite(client, [row.userId])).get(row.userId)
      // The plan left out whoever is another organization's; asked again, since the home may have moved during the wait.
      await assertOwnAccounts(client.query, orgId, [row.userId])
      if (!lockedUser) throw Object.assign(new Error('找不到该用户'), { code: 'USER_NOT_FOUND' })
      if (lockedUser.deletedAt || lockedUser.purgedAt) {
        throw Object.assign(new Error('该用户在回收站中'), { code: 'USER_IN_RECYCLE_BIN' })
      }
      assertPendingUserCannotBeActivatedViaGenericStatusApi(lockedUser.activationStatus, row.isActive === true)
      if (mayDropSignInAdmin && await isLastSignInPlatformAdmin(client, row.userId)) {
        throw Object.assign(new Error('至少保留一名可登录的平台管理员'), { code: 'LAST_PLATFORM_ADMIN' })
      }
      if (row.name !== undefined || row.department !== undefined) {
        await client.query(
        `UPDATE users
         SET name = COALESCE($2, name),
             department = CASE WHEN $3::boolean THEN $4 ELSE department END,
             updated_at = NOW()
         WHERE id = $1`,
        [row.userId, row.name ?? null, row.department !== undefined, row.department ?? null],
        )
      }
      if (row.roleId) {
        const roleId = row.roleId
        const current = await client.query(
          'SELECT role_id FROM user_roles WHERE user_id = $1',
          [row.userId],
        )
        const previousRoleIds = current.rows
          .map((membership) => (typeof membership.role_id === 'string' ? membership.role_id.trim() : ''))
          .filter((previousRoleId) => previousRoleId && previousRoleId !== roleId)
        await assignUserRoles({
          userIds: [row.userId],
          roleId,
          assignmentSource: 'manual',
          scope: { kind: 'platform-admin' },
          executor: client,
        })
        for (const previousRoleId of previousRoleIds) {
          await unassignUserRoles({
            userIds: [row.userId],
            roleId: previousRoleId,
            scope: { kind: 'platform-admin' },
            executor: client,
          })
          await disableNamespaceAdmissionsWithoutRoles({
            userId: row.userId,
            namespaces: await listRoleNamespaces(previousRoleId, client.query),
            actorId: adminUserId,
            source: 'role_unassigned',
            revokedRoleId: previousRoleId,
          }, client.query)
        }
        const displayRole = roleId === PLATFORM_ADMIN_ROLE_ID ? 'admin' : roleId
        await client.query(
          `UPDATE users
           SET role = $2, is_admin = $3, updated_at = NOW()
           WHERE id = $1`,
          [row.userId, displayRole, displayRole === 'admin'],
        )
      }
      if (typeof row.isActive === 'boolean' && lockedUser.isActive !== row.isActive) {
        await client.query('UPDATE users SET is_active = $2, updated_at = NOW() WHERE id = $1', [row.userId, row.isActive])
        await supersedeDeprovisionEvidenceForAccessGraphWrite(client, { userIds: [row.userId], actorId: adminUserId, reason: 'superseded by administrator user-status update' })
      }
    })
    if (row.roleId) invalidateUserPerms(row.userId)
    if (row.revokeSessions) {
      const watermark = await sessionWatermarkOutcome(() => revokeUserSessions(row.userId, { updatedBy: adminUserId, reason: 'user-disabled', deadlineAt }))
      if (!watermark.written) {
        // The changes of the item are committed. It is not a success until the watermark is written.
        await auditItem(adminUserId, 'update', row.userId, { changes: row.changes, ...sessionRevocationFailureMeta(watermark.outcomeUnknown) })
        return { index: row.index, email: row.email, userId: row.userId, ...sessionRevocationFailedItem({ isActive: false }, watermark.outcomeUnknown), changes: row.changes }
      }
    }
    await auditItem(adminUserId, 'update', row.userId, { changes: row.changes })
    return {
      index: row.index,
      ok: true,
      email: row.email,
      userId: row.userId,
      code: null,
      message: '已更新',
      changes: row.changes,
    }
  } catch (error) {
    if (error instanceof GrantTargetOutsideOrgError) return null
    if (isUserAccessBusyError(error)) return { index: row.index, ok: false, email: row.email, userId: row.userId, ...userAccessBusyItem(), changes: row.changes }
    if (error instanceof UserAccessOutcomeUnknownError) {
      if (row.roleId) invalidateUserPerms(row.userId)
      return { index: row.index, email: row.email, userId: row.userId, ...userAccessOutcomeUnknownItem() }
    }
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code || 'UPDATE_FAILED') : 'UPDATE_FAILED'
    const message = code === 'LAST_PLATFORM_ADMIN'
      ? '至少保留一名可登录的平台管理员'
      : code === 'ROLE_NOT_FOUND'
        ? '角色不存在'
        : code === PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE && error instanceof Error
          ? error.message
          : '更新失败'
    return {
      index: row.index,
      ok: false,
      email: row.email,
      userId: row.userId,
      code,
      message,
      changes: row.changes,
    }
  }
}

async function applyStatus(
  adminUserId: string,
  userIds: unknown,
  isActive: unknown,
  orgId: string | undefined,
): Promise<{ successCount: number; failureCount: number; results: BatchItemResult[] } | { error: { status: number; code: string; message: string } }> {
  const ids = Array.isArray(userIds) ? userIds.filter((value): value is string => typeof value === 'string') : []
  const known = await loadOwnUsers(orgId, ids.map((id) => id.trim()).filter(Boolean))
  const plan = planStatusBatch({
    userIds,
    isActive,
    actorId: adminUserId,
    knownIds: new Set(known.map((user) => user.id)),
    knownUsers: new Map(known.map((user) => [user.id, user])),
  })
  if (plan.ok === false) return { error: { status: plan.status, code: plan.code, message: plan.message } }
  const applied: BatchItemResult[] = []
  for (const row of plan.rows) {
    applied.push(await setActive(adminUserId, row.userId, isActive === true, row.index, orgId))
  }
  const results = [...plan.failures, ...applied].sort((left, right) => left.index - right.index)
  await auditLog({
    actorId: adminUserId,
    actorType: 'user',
    action: 'update',
    resourceType: 'user-batch',
    resourceId: isActive === true ? 'enable' : 'disable',
    meta: {
      adminUserId,
      isActive: isActive === true,
      successCount: results.filter((item) => item.ok).length,
      failureCount: results.filter((item) => !item.ok).length,
    },
  })
  return summarize(results)
}

/** The item waited too long for the account before anything was written: the same item may be submitted again. */
function userAccessBusyItem(): Pick<BatchItemResult, 'code' | 'message' | 'retryable'> {
  return { code: USER_ACCESS_BUSY_HTTP_CODE, message: '账号正忙，请稍后重试', retryable: true }
}

function userAccessOutcomeUnknownItem() {
  return { ok: false, code: USER_ACCESS_OUTCOME_UNKNOWN_CODE, message: USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, retryable: false }
}

async function setActive(adminUserId: string, userId: string, isActive: boolean, index: number, orgId: string | undefined): Promise<BatchItemResult> {
  const deadlineAt = Date.now() + USER_ACCESS_WRITE_DEADLINE_MS
  const updated = await transaction(async (client) => {
    await declareUsersForAccessGraphWrite(client, [userId], { deadlineAt })
    if (!isActive) await lockPlatformAdminInvariant(client)
    const lockedUsers = await lockUsersForAccessGraphWrite(client, [userId])
    // The plan left out whoever is another organization's; asked again, since the home may have moved during the wait.
    await assertOwnAccounts(client.query, orgId, [userId])
    const lockedUser = lockedUsers.get(userId)
    if (!lockedUser) return null
    if (lockedUser.deletedAt || lockedUser.purgedAt) return { email: null, recycled: true as const }
    try {
      assertPendingUserCannotBeActivatedViaGenericStatusApi(lockedUser.activationStatus, isActive)
    } catch (error) {
      if ((error as { code?: string }).code !== PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE) throw error
      return { email: lockedUser.email, pendingActivation: (error as Error).message }
    }
    if (!isActive && await isLastSignInPlatformAdmin(client, userId)) {
      return { email: lockedUser.email, lastAdmin: true as const }
    }
    if (lockedUser.isActive !== isActive) {
      await client.query(
        `UPDATE users
         SET is_active = $2, updated_at = NOW()
         WHERE id = $1`,
        [userId, isActive],
      )
      await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
        userIds: [userId],
        actorId: adminUserId,
        reason: 'superseded by administrator user-status update',
      })
    }
    return { email: lockedUser.email }
  }).catch((error: unknown) => {
    if (error instanceof GrantTargetOutsideOrgError) return null
    if (isUserAccessBusyError(error)) return { busy: true as const }
    if (error instanceof UserAccessOutcomeUnknownError) return { outcomeUnknown: true as const }
    throw error
  })
  if (!updated) {
    return { index, ok: false, email: null, userId, code: 'USER_NOT_FOUND', message: '找不到该用户' }
  }
  if ('busy' in updated) {
    return { index, ok: false, email: null, userId, ...userAccessBusyItem() }
  }
  if ('outcomeUnknown' in updated) {
    return { index, email: null, userId, ...userAccessOutcomeUnknownItem() }
  }
  if ('recycled' in updated) {
    return { index, ok: false, email: null, userId, code: 'USER_IN_RECYCLE_BIN', message: '该用户在回收站中，请先恢复' }
  }
  if ('pendingActivation' in updated) {
    return { index, ok: false, email: updated.email, userId, code: PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE, message: updated.pendingActivation }
  }
  if ('lastAdmin' in updated) {
    return { index, ok: false, email: updated.email, userId, code: 'LAST_PLATFORM_ADMIN', message: '至少保留一名可登录的平台管理员' }
  }
  if (!isActive) {
    const watermark = await sessionWatermarkOutcome(() => revokeUserSessions(userId, { updatedBy: adminUserId, reason: 'user-disabled', deadlineAt }))
    if (!watermark.written) {
      // The account is disabled. The item is not a success until the watermark is written.
      await auditItem(adminUserId, 'update', userId, { after: { is_active: isActive }, ...sessionRevocationFailureMeta(watermark.outcomeUnknown) })
      return { index, email: updated.email, userId, ...sessionRevocationFailedItem({ isActive: false }, watermark.outcomeUnknown) }
    }
  }
  await auditItem(adminUserId, 'update', userId, { after: { is_active: isActive } })
  return {
    index,
    ok: true,
    email: updated.email,
    userId,
    code: null,
    message: isActive ? '已启用' : '已停用',
  }
}
