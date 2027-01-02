/**
 * 认证路由
 * 提供登录、注册、token刷新等认证服务
 */

import type { Request, Response, NextFunction } from 'express';
import { Router } from 'express'
import { resolveClientAddress } from '../auth/client-address'
import { readDirectoryWebLogin, webLoginStatus } from '../auth/directory-web-login'
import { randomUUID } from 'node:crypto'
import * as bcrypt from 'bcryptjs'
import jwt, { type SignOptions } from 'jsonwebtoken'
import { authService, type User } from '../auth/AuthService'
import { readAccountLocale, saveAccountLocale } from '../auth/account-locale'
import { isSessionRenewalBusyError } from '../auth/user-access-lock'
import { buildOnboardingPacket, getAccessPreset } from '../auth/access-presets'
import {
  evaluateCommercialLicenseRuntime,
  isCommercialEditionEntitledInRuntime,
} from '../security/commercial-license-runtime'
import {
  buildAuthUrl,
  DingTalkLoginPolicyError,
  exchangeCodeForDingTalkProfile,
  readDingTalkLoginContext,
  exchangeCodeForUser,
  exchangeEnterpriseAuthCodeForUser,
  refuseUnlinkedDingTalkUser,
  getDingTalkRuntimeStatus,
  generateState,
  isDingTalkConfigured,
  validateState,
} from '../auth/dingtalk-oauth'
import {
  applyInviteAcceptanceWrites,
  INVITE_LEDGER_CONSUME_FAILED,
  INVITE_TARGET_UPDATE_MISMATCH,
  inviteAcceptWriteErrorCode,
} from '../auth/invite-accept-writes'
import { INVITE_NOT_PENDING, isInviteTokenPending } from '../auth/invite-ledger'
import { verifyInviteToken } from '../auth/invite-tokens'
import { isAuthLoginAliasCutoverEnabled } from '../auth/login-alias-service'
import { normalizeLoginIdentifier } from '../auth/login-identifier'
import { validatePassword } from '../auth/password-policy'
import { classifyRecoveryConflict, sendIfRecoveryConflict } from '../db/recovery-conflict'
import { transaction, USER_ACCESS_OUTCOME_UNKNOWN_CODE, USER_ACCESS_OUTCOME_UNKNOWN_HTTP_STATUS, USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, UserAccessOutcomeUnknownError } from '../auth/user-access-transaction'
import { query } from '../db/pg'
import { declareUsersForAccessGraphWrite } from '../directory/access-graph-mutex'
import { requestWriteDeadlineAt } from '../auth/user-access-deadline'
import { isUserAccessBusyError, USER_ACCESS_BUSY_HTTP_CODE, USER_ACCESS_BUSY_HTTP_STATUS, USER_ACCESS_BUSY_MESSAGE } from '../auth/user-access-lock'
import {
  closedPasswordOrigin,
  type ClosedExternalOrigin,
} from '../auth/strict-credential-chain'
import {
  checkEmptyDingTalkScope,
  checkOrdinaryDingTalkSource,
  DingTalkSourceError,
  refuseDingTalkSource,
  resolveDingTalkLoginSource,
  type DingTalkLoginSource,
} from '../auth/dingtalk-login-source'
import {
  bindStrictDingTalkEntryLocal,
  classifyVerifiedSessionPayload,
  StrictDingTalkEntryError,
  type StrictDingTalkLocalBinding,
  type StrictSessionPrincipal,
} from '../auth/strict-dingtalk-entry'
import type { AuthorizationInputTransactionRunner } from '../rbac/authorization-input-lock'
import { escapeLikePattern, visibleUserPredicate } from '../admin/user-visibility'
import { activatePendingUser, type RegisteredActivationSession } from '../auth/user-activate'
import { createUserSession, getUserSession, listUserSessions, revokeUserSession, touchUserSession } from '../auth/session-registry'
import { passwordChangeSessionIssuedAt, revokeUserSessions, type RevocationWatermark, writePasswordChangeWatermarkOnTransaction } from '../auth/session-revocation'
import { readAuthenticatedSessionContext } from '../auth/security-action-proof'
import {
  AdminGrantActorInputError,
  changeRequiredPasswordWithProvenance,
  classifyAdminGrantActorInputSchema,
} from '../auth/admin-grant-local-credential'
import { FEATURE_FLAGS } from '../config/flags'
import { isElearningEnabled, isElearningGradeSharingEnabled } from '../elearning/feature-flags'
import { isTasksEnabled } from '../tasks/feature-flag'
import { Logger } from '../core/logger'
import { isApprovalAttachmentsEnabled } from './approval-attachments'
import { isApprovalCanvasV2Enabled } from '../services/approval-canvas-flag'
import { isApprovalCcUnreadBadgeEnabled, isApprovalMineOutcomeBadgeEnabled } from '../services/approval-notify-badge-flags'
import { isFwbWritebackEnabled } from '../multitable/approval-fwb-activation'
import { isIntegrationAutomationRunActionEnabled } from '../multitable/automation-run-integration-job'
import { isAutomationStepOutputsEnabled, isBranchStepsEnabled, isCallConnectionActionEnabled, isCallConnectionScheduleEnabled, isRowFillEnabled, isRowWriteBackEnabled, isStepOnErrorEnabled } from '../multitable/automation-call-connection'
import { isStepConditionsEnabled } from '../multitable/automation-step-condition-values'
import { isIntegrationAutomationRunEventEnabled } from '../core/integration-run-events'
import { isAttendanceGroupEffectivePolicyPanelEnabledForOrgV1 } from '../attendance/w6-group-effective-policy-panel-flag'
import { extractTenantFromHeaders } from '../db/sharding/tenant-context'
import { isDingTalkContainerLoginEnabled } from '../auth/dingtalk-container-login-flag'
import { isRequestStrict } from '../org/multi-org-mode'
import { orgRosterCondition } from '../org/org-directory-search'
import { isAtHomeInOrg } from '../org/org-membership'
import { parseUserActivationStatus } from '../auth/user-activation'
import { isAdmin as isRbacAdmin, listUserPermissions } from '../rbac/service'
import { auditLog } from '../audit/audit'
import { secretManager } from '../security/SecretManager'
import { isPlmEnabled, resolveEffectiveProductMode } from '../config/product-mode'
import { getBcryptSaltRounds, resolveRuntimeJwtSecret } from '../security/auth-runtime-config'
import { DingTalkBusinessError, DingTalkRequestError } from '../integrations/dingtalk/client'
import { classifyDirectoryFailureText } from '../directory/directory-failure-text'
import { namedOrgId } from '../org/org-membership-at-home'

const logger = new Logger('AuthRouter')

function strictDingTalkSessionRunner(): AuthorizationInputTransactionRunner {
  return (handler) => transaction(async (client) => {
    const held = client as {
      query: (sql: string, params?: unknown[]) => Promise<import('pg').QueryResult>
      __rawClient?: import('pg').PoolClient
    }
    return handler({
      query: (sql, params) => held.query(sql, params),
      __rawClient: held.__rawClient,
    })
  })
}

function strictDingTalkAuthUser(user: StrictSessionPrincipal): User {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    permissions: user.permissions,
    tenantId: user.tenantId,
    is_active: user.is_active,
    must_change_password: user.must_change_password,
    activation_status: user.activation_status,
    local_password_set: user.local_password_set,
    created_at: user.created_at,
    updated_at: user.updated_at,
    strictSessionOrgId: user.strictSessionOrgId,
  }
}

function sendStrictDingTalkEntryError(res: Response, error: StrictDingTalkEntryError): Response {
  return res.status(error.httpStatus).json({
    success: false,
    error: error.message,
    code: error.code,
  })
}

export type LocalStrictDingTalkAuthRouterInput = {
  readonly fetchFn: typeof fetch
  readonly env: Readonly<Record<string, string | undefined>>
}

export function buildFeaturePayload(req: Request, authUser: User) {
  const permissions = Array.isArray(authUser.permissions) ? authUser.permissions : []
  const license = evaluateCommercialLicenseRuntime()
  const attendanceEntitled = isCommercialEditionEntitledInRuntime('attendance', license)
  const workflowEntitled = isCommercialEditionEntitledInRuntime('workflow', license)
  const plmEntitled = isCommercialEditionEntitledInRuntime('k3_plm', license)
  const elearningEntitled = isCommercialEditionEntitledInRuntime('elearning', license)

  const attendance = attendanceEntitled && (authUser.role === 'admin' || permissions.some((permission) => permission.startsWith('attendance:')))
  const attendanceAdmin = attendanceEntitled && (authUser.role === 'admin' || permissions.includes('attendance:admin'))
  const attendanceImport = attendanceEntitled && (attendanceAdmin || permissions.includes('attendance:write'))
  const workflow = workflowEntitled && FEATURE_FLAGS.workflowEnabled
  const plm = plmEntitled && isPlmEnabled(process.env.PRODUCT_MODE, process.env.ENABLE_PLM)
  const mode = resolveEffectiveProductMode(process.env.PRODUCT_MODE, process.env.ENABLE_PLM)

  return {
    multiOrgStrict: isRequestStrict(req) || undefined,
    attendance,
    workflow,
    attendanceAdmin,
    attendanceImport,
    plm,
    // B3-07 (#4195): surfaces the APPROVAL_ATTACHMENTS_ENABLED master flag (D5, default OFF) to the
    // web client so the fill view swaps the B2-28 placeholder for the real uploader ONLY flag-ON.
    approvalAttachments: isApprovalAttachmentsEnabled(),
    // Canvas V2 is the default authoring surface. It is never inferred from admin role, product
    // mode, or plugin state; an explicit false env value selects the operator rollback renderer.
    approvalCanvasV2: isApprovalCanvasV2Enabled(),
    // FWB production authoring (write_approval_form_values). Surfaces APPROVAL_FWB_WRITEBACK_ENABLED
    // (default OFF) so the automation rule editor can offer the mapping UI only when execution is
    // actually enabled. Never inferred from admin/role/mode.
    approvalFwbWriteback: isFwbWritebackEnabled(),
    // 抄送我的 unread badge (test report 2026-10-08): APPROVAL_CC_UNREAD_BADGE_ENABLED, default OFF,
    // exact 'true'. The SAME predicate gates GET /api/approvals/cc-unread-count, so the web asks for
    // the count only when the server answers it. Never inferred from role/mode.
    approvalCcUnreadBadge: isApprovalCcUnreadBadgeEnabled(),
    // 我发起的 new-outcome badge (test report 2026-10-08): APPROVAL_MINE_OUTCOME_BADGE_ENABLED, default
    // OFF, exact 'true'; the SAME predicate gates GET /api/approvals/mine-outcomes/unseen-count.
    approvalMineOutcomeBadge: isApprovalMineOutcomeBadgeEnabled(),
    // W6-3 (#4556) OD-W6-7=(a): the group effective-policy panel's default-OFF, two-layer gate
    // (master env switch AND per-org exact allowlist — see w6-group-effective-policy-panel-flag.ts).
    // Never inferred from role/mode/plugin state.
    attendanceApprovalCenter: attendanceEntitled && process.env.ATTENDANCE_APPROVAL_CENTER_ENABLED === 'true',
    attendanceGroupEffectivePolicyPanel: attendanceEntitled && isAttendanceGroupEffectivePolicyPanelEnabledForOrgV1(authUser.tenantId),
    // E-learning V0.1 named pilot: master flag only. Never inferred from admin
    // role, product mode, or plugin state.
    elearning: elearningEntitled && isElearningEnabled(),
    elearningGradeSharing: (elearningEntitled && isElearningGradeSharingEnabled()) ? true : undefined,
    // Tasks: true only when TASKS_ENABLED is exactly 'true', i.e. exactly when tasksRouter() mounts
    // /api/tasks. The web hides the 任务 entry, its badge and the /tasks route otherwise, so a
    // server without the flag issues no /api/tasks request at all. Never inferred from role.
    tasks: isTasksEnabled(),
    // R-69 1b-iii: surfaces I3's INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED (default OFF, exact 'true') so the
    // automation rule editor offers run_integration_job only when a save could succeed (ADR PR 1b-iii: not
    // rendered while the switch is off). The SAME predicate gates the save (403 RUN_ACTION_DISABLED) and every
    // trigger. Not a new flag. Never inferred from role/mode/plugin state.
    integrationAutomationRunAction: isIntegrationAutomationRunActionEnabled(),
    // R-69 1c: surfaces INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED (default OFF, exact 'true') so the rule editor
    // offers the integration.run_finished trigger (and its alert template) only while summaries can actually be
    // published and received. The SAME predicate gates publish, receipt and dispatch. Not a new flag. Never
    // inferred from role/mode/plugin state.
    integrationAutomationRunEvent: isIntegrationAutomationRunEventEnabled(),
    // iPaaS S3-a1: the two switches the call_connection save gate reads (403 CALL_CONNECTION_DISABLED /
    // STEP_OUTPUTS_DISABLED), so the editor offers only what a save would accept.
    integrationAutomationCallConnection: isCallConnectionActionEnabled(),
    automationStepOutputs: isAutomationStepOutputsEnabled(),
    // Off: such a rule can only be saved switched off and previewed (403 CALL_CONNECTION_SCHEDULE_DISABLED).
    integrationAutomationCallConnectionSchedule: isCallConnectionScheduleEnabled(),
    // Off: 403 ROW_WRITEBACK_DISABLED for a rule that names fields to write back to, and no write is offered.
    integrationAutomationRowWriteBack: isRowWriteBackEnabled(),
    integrationAutomationRowFill: isRowFillEnabled(),
    // Off: 403 STEP_ON_ERROR_DISABLED for a rule whose read or convert step says onError 'continue'.
    integrationAutomationStepOnError: isStepOnErrorEnabled(),
    // Off: 403 STEP_CONDITIONS_DISABLED for a rule whose branch asks about a step's result.
    integrationAutomationStepConditions: isStepConditionsEnabled(),
    // Off: 403 BRANCH_STEPS_DISABLED for a rule that reads or converts inside a condition branch.
    integrationAutomationBranchSteps: isBranchStepsEnabled(),
    mode,
  }
}

// Handle parser errors before the general error handler can log or return the input fragment.
export function accountLocaleBodyError(error: unknown, req: Request, res: Response, next: NextFunction) {
  const status = (error as { status?: number })?.status
  if (req.path !== '/' || (status !== 400 && status !== 413 && status !== 415)) return next(error)
  res.set('Cache-Control', 'no-store')
  if (process.env.ACCOUNT_LOCALE_ENABLED !== 'true') return res.status(404).json({ success: false, code: 'NOT_FOUND' })
  return res.status(status).json({ success: false, code: 'INVALID_ACCOUNT_LOCALE' })
}

function buildAuthRouter(localStrict?: StrictDingTalkLocalBinding): Router {
const authRouter = Router()

// ============================================
// Dev Token (non-production only)
// ============================================

authRouter.get('/dev-token', async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).json({ success: false, error: 'Not found' })
  }

  const userId = typeof req.query.userId === 'string' && req.query.userId.trim() ? req.query.userId.trim() : 'dev-user'
  const tenantId =
    namedOrgId(req.query.tenantId)
    || resolveRequestTenantId(req)
  const rolesParam = typeof req.query.roles === 'string' ? req.query.roles : 'admin'
  const permsParam = typeof req.query.perms === 'string'
    ? req.query.perms
    : '*:*'
  const expiresIn = (typeof req.query.expiresIn === 'string' && req.query.expiresIn.trim()
    ? req.query.expiresIn.trim()
    : '2h') as SignOptions['expiresIn']

  const roles = rolesParam.split(',').map((v) => v.trim()).filter(Boolean)
  const perms = permsParam.split(',').map((v) => v.trim()).filter(Boolean)

  const secret = resolveRuntimeJwtSecret(secretManager.get('JWT_SECRET', { required: false }))

  const payload = {
    id: userId,
    roles: roles.length > 0 ? roles : ['admin'],
    perms,
    ...(tenantId ? { tenantId } : {}),
    sid: randomUUID(),
  }

  const token = jwt.sign(payload, secret, { algorithm: 'HS256', expiresIn })

  const decoded = jwt.decode(token) as { exp?: number } | null
  const expiresAt =
    typeof decoded?.exp === 'number'
      ? new Date(decoded.exp * 1000).toISOString()
      : new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

  await createUserSession(userId, {
    sessionId: payload.sid,
    expiresAt,
    ipAddress: getClientIP(req),
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
  })

  return res.json({ token, payload })
})

// ============================================
// Rate Limiting for Auth Endpoints
// ============================================
interface RateLimitEntry {
  count: number
  resetTime: number
  blocked: boolean
  blockExpires?: number
}

const rateLimitStore = new Map<string, RateLimitEntry>()

// Configuration
const DEFAULT_AUTH_RATE_LIMIT_CONFIG = {
  windowMs: 15 * 60 * 1000,          // 15 minutes
  maxLoginAttempts: 5,               // Max failed attempts
  blockDurationMs: 30 * 60 * 1000,   // 30 minutes block
  maxRegisterPerIp: 3,               // Max registrations per IP per window
} as const

interface AuthRateLimitConfig {
  windowMs: number
  maxLoginAttempts: number
  blockDurationMs: number
  maxRegisterPerIp: number
}

function parsePositiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback
  const parsed = Number(raw.trim())
  if (!Number.isInteger(parsed) || parsed < 1) {
    logger.warn(`Ignoring invalid ${name}; expected a positive integer`)
    return fallback
  }
  return parsed
}

function getAuthRateLimitConfig(): AuthRateLimitConfig {
  return {
    windowMs: parsePositiveIntegerEnv('AUTH_RATE_LIMIT_WINDOW_MS', DEFAULT_AUTH_RATE_LIMIT_CONFIG.windowMs),
    maxLoginAttempts: parsePositiveIntegerEnv('AUTH_LOGIN_MAX_ATTEMPTS', DEFAULT_AUTH_RATE_LIMIT_CONFIG.maxLoginAttempts),
    blockDurationMs: parsePositiveIntegerEnv('AUTH_LOGIN_BLOCK_DURATION_MS', DEFAULT_AUTH_RATE_LIMIT_CONFIG.blockDurationMs),
    maxRegisterPerIp: parsePositiveIntegerEnv('AUTH_REGISTER_MAX_PER_IP', DEFAULT_AUTH_RATE_LIMIT_CONFIG.maxRegisterPerIp),
  }
}

function getClientIP(req: Request): string {
  return resolveClientAddress(req)
}

function strictDingTalkRequestFields(req: Request): { ipAddress: string; userAgent: string | null } {
  return {
    ipAddress: getClientIP(req),
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
  }
}

// MO-S1: a strict server's mode, added to a call only when strict, so compatibility calls keep their shape. Every
// route that verifies, issues, renews, lists or switches a session passes it, so one server answers one way.
function strictMode(req: Request): [multiOrgStrict?: boolean] {
  return isRequestStrict(req) ? [true] : []
}

function strictOption(req: Request): { multiOrgStrict?: boolean } {
  return isRequestStrict(req) ? { multiOrgStrict: true } : {}
}

/** The same for the strict DingTalk session calls, which take it under another name. */
function activeOrgOption(req: Request): { requireActiveOrg?: boolean } {
  return isRequestStrict(req) ? { requireActiveOrg: true } : {}
}

function strictOptions(req: Request): [options?: { multiOrgStrict: boolean }] {
  return isRequestStrict(req) ? [{ multiOrgStrict: true }] : []
}

/** The organization a session signed for this request may carry. */
function resolveRequestSessionTenant(
  req: Request, userId: string, client?: Parameters<typeof authService.resolveSessionTenantId>[2],
): Promise<string | undefined> {
  const requested = resolveRequestTenantId(req)
  if (isRequestStrict(req)) return authService.resolveSessionTenantId(userId, requested, client, true)
  return client ? authService.resolveSessionTenantId(userId, requested, client) : authService.resolveSessionTenantId(userId, requested)
}

function resolveRequestTenantId(req: Request): string | undefined {
  const headers = req.headers as Record<string, unknown> | undefined
  const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : undefined
  const query = req.query && typeof req.query === 'object' ? req.query as Record<string, unknown> : undefined
  // MO-A3a: an organization id is taken as given; trimming could name another organization.
  const resolveString = namedOrgId

  return (
    extractTenantFromHeaders(headers)
    || resolveString(headers?.['x-workspace-id'])
    || resolveString(body?.tenantId)
    || resolveString(body?.workspaceId)
    || resolveString(query?.tenantId)
    || resolveString(query?.workspaceId)
  )
}

function checkRateLimit(
  key: string,
  maxAttempts: number,
  config: Pick<AuthRateLimitConfig, 'windowMs' | 'blockDurationMs'>,
): { allowed: boolean; retryAfter?: number } {
  const now = Date.now()
  const entry = rateLimitStore.get(key)

  // Check if blocked
  if (entry?.blocked && entry.blockExpires && entry.blockExpires > now) {
    return { allowed: false, retryAfter: Math.ceil((entry.blockExpires - now) / 1000) }
  }

  // A fully refunded window must not shorten the next attempt's window.
  if (!entry || entry.count === 0 || entry.resetTime < now) {
    rateLimitStore.set(key, {
      count: 1,
      resetTime: now + config.windowMs,
      blocked: false
    })
    return { allowed: true }
  }

  // Increment and check
  entry.count++
  if (entry.count > maxAttempts) {
    entry.blocked = true
    entry.blockExpires = now + config.blockDurationMs
    logger.warn(`Blocking ${key} for ${config.blockDurationMs / 1000}s after ${entry.count} attempts`)
    return { allowed: false, retryAfter: Math.ceil(config.blockDurationMs / 1000) }
  }

  return { allowed: true }
}

function resetRateLimit(key: string): void {
  rateLimitStore.delete(key)
}

// Spellings that find the same account count together: the lookup drops spaces, with aliases on also dashes and +86.
function loginLimitKey(ip: string, identifier: string): string {
  const spelling = (isAuthLoginAliasCutoverEnabled() && normalizeLoginIdentifier(identifier)) || identifier.replace(/\s+/g, '')
  return `login:${ip}:${spelling.toLowerCase()}`
}

// Rate limit middleware for login
const loginRateLimiter = (req: Request, res: Response, next: NextFunction) => {
  const ip = getClientIP(req)
  const identifier = sanitizeLoginIdentifier(
    typeof req.body?.identifier === 'string'
      ? req.body.identifier
      : typeof req.body?.email === 'string'
        ? req.body.email
        : '',
  )
  const key = loginLimitKey(ip, identifier)

  const config = getAuthRateLimitConfig()
  const result = checkRateLimit(key, config.maxLoginAttempts, config)
  if (!result.allowed) {
    logger.warn(`Rate limit exceeded for login: ${ip} / ${identifier}`)
    return res.status(429).json({
      success: false,
      error: 'Too many login attempts. Please try again later.',
      retryAfter: result.retryAfter
    })
  }
  next()
}

// Anyone who can reach the server could otherwise create an account and be signed in at once.
// Accounts are normally made by an administrator, an invitation or directory sync.
const requireSelfRegistrationEnabled = (_req: Request, res: Response, next: NextFunction) => {
  if (process.env.AUTH_SELF_REGISTRATION_ENABLED === 'true') return next()
  return res.status(403).json({
    success: false,
    error: 'Self-registration is disabled. Ask an administrator for an account.',
    code: 'SELF_REGISTRATION_DISABLED',
  })
}

// Rate limit middleware for registration
const registerRateLimiter = (req: Request, res: Response, next: NextFunction) => {
  const ip = getClientIP(req)
  const key = `register:${ip}`

  const config = getAuthRateLimitConfig()
  const result = checkRateLimit(key, config.maxRegisterPerIp, config)
  if (!result.allowed) {
    logger.warn(`Rate limit exceeded for registration: ${ip}`)
    return res.status(429).json({
      success: false,
      error: 'Too many registration attempts. Please try again later.',
      retryAfter: result.retryAfter
    })
  }
  next()
}

// ============================================
// Input Sanitization
// ============================================
function sanitizeEmail(email: string): string {
  return email.trim().toLowerCase().slice(0, 255)
}

function sanitizeLoginIdentifier(identifier: string): string {
  return identifier.trim().slice(0, 255)
}

function sanitizeName(name: string): string {
  // Remove potentially dangerous characters, keep letters, numbers, spaces
  return name.trim().replace(/[<>'"&;]/g, '').slice(0, 100)
}

function normalizeDingTalkRedirectPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  if (!normalized || !normalized.startsWith('/') || normalized.startsWith('//')) return null
  if (normalized === '/' || normalized.startsWith('/login') || normalized.startsWith('/dingtalk')) return null
  return normalized
}

function isTruthyQueryFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return false
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

type DingTalkAccessSnapshot = {
  available: boolean
  userId: string
  provider: 'dingtalk'
  requireGrant: boolean
  autoLinkEmail: boolean
  autoProvision: boolean
  server: ReturnType<typeof getDingTalkRuntimeStatus>
  directory: {
    linked: boolean
    linkedCount: number
  }
  grant: {
    exists: boolean
    enabled: boolean
    grantedBy: string | null
    createdAt: string | null
    updatedAt: string | null
  }
  identity: {
    exists: boolean
    corpId: string | null
    lastLoginAt: string | null
    createdAt: string | null
    updatedAt: string | null
  }
}

function sendAuthUnavailable(res: Response) {
  return res.status(503).json({ success: false, error: 'Authentication is temporarily unavailable.', code: 'AUTH_UNAVAILABLE' })
}

async function requireAuthenticatedUser(
  req: Request, res: Response, options: { reportRecoveryConflict?: boolean } = {},
): Promise<{ token: string; user: User } | null> {
  const authHeader = req.headers.authorization
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null

  if (!token) {
    res.status(401).json({
      success: false,
      error: 'No token provided',
    })
    return null
  }

  let user: User | null
  try {
    user = await authService.verifyToken(token, { ...strictOption(req), throwOnReadFailure: true })
  } catch (error) {
    if (options.reportRecoveryConflict && sendIfRecoveryConflict(res, error)) return null
    sendAuthUnavailable(res)
    return null
  }
  if (!user) {
    res.status(401).json({
      success: false,
      error: 'Invalid token',
    })
    return null
  }

  return { token, user }
}

async function fetchCurrentUserDingTalkAccessSnapshot(userId: string): Promise<DingTalkAccessSnapshot> {
  const [grantResult, identityResult, linkedDirectoryResult] = await Promise.all([
    query<{ enabled: boolean; granted_by: string | null; created_at: string | null; updated_at: string | null }>(
      `SELECT enabled, granted_by, created_at, updated_at
       FROM user_external_auth_grants
       WHERE provider = $1 AND local_user_id = $2
       LIMIT 1`,
      ['dingtalk', userId],
    ),
    query<{ corp_id: string | null; last_login_at: string | null; created_at: string | null; updated_at: string | null }>(
      `SELECT corp_id, last_login_at, created_at, updated_at
       FROM user_external_identities
       WHERE provider = $1 AND local_user_id = $2
       ORDER BY updated_at DESC
       LIMIT 1`,
      ['dingtalk', userId],
    ),
    query<{ linked_count: number | string }>(
      `SELECT COUNT(*)::int AS linked_count
       FROM directory_account_links l
       JOIN directory_accounts a ON a.id = l.directory_account_id
       WHERE l.local_user_id = $1
         AND l.link_status = 'linked'
         AND a.provider = $2`,
      [userId, 'dingtalk'],
    ),
  ])

  const runtime = webLoginStatus(getDingTalkRuntimeStatus(), await readDirectoryWebLogin())
  const grant = grantResult.rows[0] ?? null
  const identity = identityResult.rows[0] ?? null
  const linkedCount = Number(linkedDirectoryResult.rows[0]?.linked_count || 0)

  return {
    available: runtime.available,
    userId,
    provider: 'dingtalk',
    requireGrant: runtime.requireGrant,
    autoLinkEmail: runtime.autoLinkEmail,
    autoProvision: runtime.autoProvision,
    server: runtime,
    directory: {
      linked: linkedCount > 0,
      linkedCount,
    },
    grant: {
      exists: grant !== null,
      enabled: grant?.enabled === true,
      grantedBy: grant?.granted_by ?? null,
      createdAt: grant?.created_at ?? null,
      updatedAt: grant?.updated_at ?? null,
    },
    identity: {
      exists: identity !== null,
      corpId: identity?.corp_id ?? null,
      lastLoginAt: identity?.last_login_at ?? null,
      createdAt: identity?.created_at ?? null,
      updatedAt: identity?.updated_at ?? null,
    },
  }
}

async function loadAuthPermissions(userId: string): Promise<string[]> {
  try {
    return await listUserPermissions(userId)
  } catch (error) {
    logger.warn('Failed to load RBAC permissions for auth user', error instanceof Error ? error : undefined)
  }

  try {
    const result = await query<{ permissions: string[] | null }>(
      'SELECT permissions FROM users WHERE id = $1 LIMIT 1',
      [userId],
    )
    const permissions = result.rows[0]?.permissions
    return Array.isArray(permissions) ? permissions.map((permission) => String(permission)) : []
  } catch (error) {
    logger.warn('Failed to load legacy permissions for auth user', error instanceof Error ? error : undefined)
    return []
  }
}

async function isActivePlatformAdmin(userId: string): Promise<boolean> {
  const result = await query<{
    is_active: boolean
    activation_status: string | null
  }>(
    `SELECT is_active, activation_status
       FROM users
      WHERE id = $1
      LIMIT 1`,
    [userId],
  )
  const row = result.rows[0]
  const activationStatus = parseUserActivationStatus(row?.activation_status)
  return Boolean(
    row?.is_active === true
    && activationStatus.ok
    && activationStatus.status === 'activated'
    && await isRbacAdmin(userId),
  )
}

class DingTalkActivationIntentError extends Error {
  readonly statusCode: number
  readonly code: string
  readonly retryable: boolean

  constructor(statusCode: number, code: string, message: string, retryable = false) {
    super(message)
    this.name = 'DingTalkActivationIntentError'
    this.statusCode = statusCode
    this.code = code
    this.retryable = retryable
  }
}

type DingTalkActivationSource = {
  directoryAccountId: string
}

async function resolveDingTalkActivationSource(input: {
  corpId: string
  openId?: string
  unionId?: string
}): Promise<DingTalkActivationSource> {
  const corpId = input.corpId.trim()
  const openId = String(input.openId || '').trim()
  const unionId = String(input.unionId || '').trim()
  if (!corpId || (!openId && !unionId)) {
    throw new DingTalkActivationIntentError(
      409,
      'activate_source_ineligible',
      'DingTalk activation source is not eligible',
    )
  }

  const result = await query<{
    directory_account_id: string
  }>(
    `SELECT account.id AS directory_account_id
       FROM directory_accounts account
       JOIN directory_integrations integration
         ON integration.id = account.integration_id
      WHERE account.provider = 'dingtalk'
        AND integration.provider = 'dingtalk'
        AND account.is_active = TRUE
        AND integration.status = 'active'
        AND account.corp_id = $1
        AND integration.corp_id = $1
        AND ($2 = '' OR account.open_id = $2)
        AND ($3 = '' OR account.union_id = $3)
      ORDER BY account.id
      LIMIT 2`,
    [corpId, openId, unionId],
  )
  if (result.rows.length !== 1) {
    throw new DingTalkActivationIntentError(
      409,
      'activate_source_ineligible',
      'DingTalk activation source is not eligible',
    )
  }
  return {
    directoryAccountId: result.rows[0].directory_account_id,
  }
}

async function loadActivatedAuthUser(userId: string): Promise<User> {
  const result = await query<{
    id: string
    email: string | null
    name: string | null
    role: string | null
    is_active: boolean
    activation_status: string | null
  }>(
    `SELECT id, email, name, role, is_active, activation_status
       FROM users
      WHERE id = $1
      LIMIT 1`,
    [userId],
  )
  const row = result.rows[0]
  const activationStatus = parseUserActivationStatus(row?.activation_status)
  if (
    !row
    || row.is_active !== true
    || !activationStatus.ok
    || activationStatus.status !== 'activated'
  ) {
    throw new DingTalkActivationIntentError(
      409,
      'activate_commit_incomplete',
      'DingTalk activation did not complete',
    )
  }
  return {
    id: row.id,
    email: row.email ?? '',
    name: row.name ?? row.email ?? row.id,
    role: row.role ?? 'user',
    permissions: await loadAuthPermissions(row.id),
    created_at: new Date(),
    updated_at: new Date(),
  }
}

function mapDingTalkActivationFailure(error: unknown, strict: boolean): DingTalkActivationIntentError {
  if (error instanceof DingTalkActivationIntentError) return error
  // A wait for the account that ran out before the activation wrote anything: the sign-in is
  // started again. The authorization code of this attempt is spent either way.
  if (isUserAccessBusyError(error)) {
    return new DingTalkActivationIntentError(409, 'user_access_busy', 'The account is busy; start the sign-in again.', true)
  }
  const code = error instanceof Error
    ? String((error as Error & { code?: unknown }).code || '')
    : ''
  // Strict mode: somebody at home in another organization has no account here, and is told no more than that.
  if (strict && code === 'ACTIVATE_HOME_ORG_ELSEWHERE') refuseUnlinkedDingTalkUser()
  if (code === 'ACTIVATE_STRICT_CONNECTION') {
    return new DingTalkActivationIntentError(
      403,
      'activate_strict_connection',
      'SSO activation is closed for this strict directory connection',
    )
  }
  if (code === 'ACTIVATE_CONNECTION_AMBIGUOUS') {
    return new DingTalkActivationIntentError(
      503,
      'activate_connection_ambiguous',
      'Multiple directory connections include a strict login connection',
    )
  }
  if (code === 'ACTIVATE_USER_NOT_FOUND') {
    return new DingTalkActivationIntentError(404, 'activate_target_not_found', 'Activation target was not found')
  }
  if (
    code === 'ACTIVATE_NOT_PENDING'
    || code === 'ACTIVATE_RACE'
    || code === 'ACTIVATE_SOURCE_MISSING'
    || code === 'ACTIVATE_SOURCE_INACTIVE'
    || code === 'ACTIVATE_INTEGRATION_INACTIVE'
    || code === 'ACTIVATE_LINK_MISMATCH'
    || code === 'ACTIVATE_SOURCE_INELIGIBLE'
    || code === 'ACTIVATE_ALIAS_CONFLICT'
    || code === 'ACTIVATE_ALIAS_REQUIRED'
    // Unreachable today (the callback passes an explicit directoryAccountId and no orgId), but
    // the closed set must track the enum: falling through to 500 for a caller-resolvable
    // conflict is the exact drift the admin-route closure tests exist to prevent (#4833).
    || code === 'ACTIVATE_ORG_MISMATCH'
    || code === 'ACTIVATE_ORG_AMBIGUOUS'
    // Not expected from this SSO callback: the grant check runs in every mode, but here the
    // source row's openId already equals the scanning login's openId, so it passes. Tracked so
    // the closed set follows the enum instead of falling through to 500.
    || code === 'ACTIVATE_DINGTALK_OPEN_ID_REQUIRED'
  ) {
    return new DingTalkActivationIntentError(
      409,
      'activate_source_ineligible',
      'DingTalk activation source is not eligible',
    )
  }
  return new DingTalkActivationIntentError(
    500,
    'activate_failed',
    'DingTalk activation failed',
  )
}

type SessionRegistrationClient = Parameters<Parameters<typeof transaction>[0]>[0]

async function registerDingTalkSession(client: SessionRegistrationClient, userId: string, req: Request, expectedAccessGeneration?: number) {
  const sid = randomUUID()
  const clock = await client.query('SELECT floor(extract(epoch FROM clock_timestamp()))::bigint AS issued_at')
  const issuedAt = Number(clock.rows[0]?.issued_at)
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) throw sessionChanged()
  const registered = await createUserSession(userId, {
    sessionId: sid, expectedAccessGeneration, expiresAt: new Date(authService.sessionExpiresAt(issuedAt) * 1000).toISOString(),
    ipAddress: getClientIP(req), userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
  }, client)
  if (!registered) throw sessionChanged()
  return { sid, issuedAt }
}

function sessionChanged() {
  return new DingTalkLoginPolicyError('Authentication changed; please sign in again', { statusCode: 409, code: 'authentication_changed' })
}

async function noteSuccessfulLogin(userId: string) {
  try {
    await query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [userId])
  } catch (error) {
    logger.warn('Failed to update last_login_at after external auth login', error instanceof Error ? error : undefined)
  }
}

/** Strict mode: a sign-in is for the organization of its source, and who is not at home there has no account in it. */
async function requireHomeOfSource(
  client: NonNullable<Parameters<typeof authService.resolveSessionTenantId>[2]>, userId: string, orgId: string,
): Promise<void> {
  const carried = await authService.resolveSessionTenantId(userId, orgId, client, true)
  if (carried !== orgId || !await isAtHomeInOrg((sql, params) => client.query(sql, params), userId, orgId)) refuseUnlinkedDingTalkUser()
}

async function issueAuthSessionToken(
  user: User,
  req: Request,
  options: {
    expectedAccessGeneration?: number
    passwordChangeWatermark?: RevocationWatermark
    origin: ClosedExternalOrigin | null
    source?: DingTalkLoginSource
    requiresEmptyScope?: boolean
  },
): Promise<string> {
  const source = options.source
  const tenantId = source?.boundOrgId ?? await resolveRequestSessionTenant(req, user.id)
  const tokenUser = tenantId ? { ...user, tenantId } : user
  let token: string
  if (options.origin?.kind === 'password') {
    const watermark = options.passwordChangeWatermark
    if (!watermark) throw sessionChanged()
    const issuedAt = await passwordChangeSessionIssuedAt(user.id, watermark)
    if (issuedAt === null) throw sessionChanged()
    const sessionId = randomUUID()
    const registered = await createUserSession(user.id, {
      sessionId,
      expectedAccessGeneration: options.expectedAccessGeneration,
      expectedRevocation: watermark,
      expiresAt: new Date(authService.sessionExpiresAt(issuedAt) * 1000).toISOString(),
      ipAddress: getClientIP(req),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    })
    if (!registered) throw sessionChanged()
    token = authService.createToken(tokenUser, { sid: sessionId, externalAuth: false, issuedAt })
  } else {
    if (!source || (source.connectionId && options.origin && options.origin.connectionId !== source.connectionId)) refuseDingTalkSource()
    if (isRequestStrict(req) && !source.boundOrgId) refuseDingTalkSource()
    const session = await transaction(async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      // The session is issued for an account this transaction only reads: its key is taken shared,
      // before the row. A writer of the account that does not finish in time means the sign-in is
      // started again.
      try {
        await declareUsersForAccessGraphWrite(client, [], { shared: [user.id] })
      } catch (error) {
        if (isUserAccessBusyError(error)) throw sessionChanged()
        throw error
      }
      const subject = await client.query('SELECT id FROM users WHERE id = $1 FOR SHARE', [user.id])
      if (subject.rows.length !== 1) throw sessionChanged()
      await checkOrdinaryDingTalkSource(client, source)
      if (source.boundOrgId) await requireHomeOfSource(client, user.id, source.boundOrgId)
      if (source.connectionId && (options.requiresEmptyScope || !options.origin)) await checkEmptyDingTalkScope(client)
      return registerDingTalkSession(client, user.id, req, options.expectedAccessGeneration)
    })
    token = authService.createToken(tokenUser, { ...session, externalAuth: false })
  }
  await noteSuccessfulLogin(user.id)
  return token
}

async function getInviteTarget(userId: string, email: string) {
  const result = await query<{
    id: string
    email: string
    name: string | null
    is_active: boolean
    activation_status: string | null
    updated_at: string
  }>(
    `SELECT id, email, name, is_active, activation_status, updated_at
     FROM users
     WHERE id = $1 AND email = $2`,
    [userId, email],
  )
  return result.rows[0] ?? null
}

function isInviteTokenConsumed(updatedAt: string, issuedAtSeconds?: number): boolean {
  if (!issuedAtSeconds) return false
  const updatedAtMs = new Date(updatedAt).getTime()
  if (!Number.isFinite(updatedAtMs)) return false
  return updatedAtMs > (issuedAtSeconds * 1000) + 1000
}

function requiresPasswordChange(user: User | null | undefined): boolean {
  return user?.must_change_password === true
}

/**
 * 用户登录
 * Protected by configurable rate limiting: default 5 attempts per 15 minutes
 */
authRouter.post('/login', loginRateLimiter, async (req: Request, res: Response) => {
  const ip = getClientIP(req)
  let attempt: RateLimitEntry | undefined

  try {
    const legacyEmail = typeof req.body?.email === 'string' ? req.body.email : ''
    const rawIdentifier = typeof req.body?.identifier === 'string' ? req.body.identifier : legacyEmail
    const password = typeof req.body?.password === 'string' ? req.body.password : ''
    const identifier = sanitizeLoginIdentifier(rawIdentifier)

    // 验证请求参数
    if (!identifier || !password) {
      return res.status(400).json({
        success: false,
        error: 'Account identifier and password are required'
      })
    }
    // PostgreSQL refuses a text with a NUL character, and that is not an outage.
    if (identifier.includes('\0')) {
      return res.status(400).json({ success: false, error: 'Invalid account identifier' })
    }

    // Keep the charged window: a concurrent success or expiry can replace it while we wait.
    const key = loginLimitKey(ip, identifier)
    attempt = rateLimitStore.get(key)
    const result = await authService.login(identifier, password, {
      ipAddress: ip,
      userAgent: req.headers['user-agent'] || null,
      tenantId: resolveRequestTenantId(req),
      ...strictOption(req),
      throwOnDatabaseFailure: true,
    })

    if (!result) {
      logger.warn(`Failed login attempt for ${identifier} from ${ip}`)
      return res.status(401).json({
        success: false,
        error: 'Invalid account or password'
      })
    }

    // Success - reset rate limit
    resetRateLimit(key)
    logger.info(`Successful login for ${identifier} from ${ip}`)

    // 返回用户信息和token
    res.json({
      success: true,
      data: {
        user: result.user,
        token: result.token,
        passwordChangeRequired: requiresPasswordChange(result.user),
        features: buildFeaturePayload(req, result.user),
      }
    })
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'AUTH_UNAVAILABLE') {
      if (attempt && !attempt.blocked) attempt.count--
      return sendAuthUnavailable(res)
    }
    logger.error('Login error', error instanceof Error ? error : undefined)
    res.status(500).json({
      success: false,
      error: 'Internal server error'
    })
  }
})

/**
 * 用户注册
 * Off unless AUTH_SELF_REGISTRATION_ENABLED is exactly 'true'.
 * Protected by configurable rate limiting: default 3 registrations per IP per 15 minutes
 */
authRouter.post('/register', requireSelfRegistrationEnabled, registerRateLimiter, async (req: Request, res: Response) => {
  const ip = getClientIP(req)

  try {
    const { email, password, name } = req.body

    // 验证请求参数
    if (!email || !password || !name) {
      return res.status(400).json({
        success: false,
        error: 'Email, password, and name are required'
      })
    }

    // Sanitize inputs
    const cleanEmail = sanitizeEmail(email)
    const cleanName = sanitizeName(name)

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!emailRegex.test(cleanEmail)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid email format'
      })
    }

    // Strong password validation
    const passwordValidation = validatePassword(password)
    if (!passwordValidation.valid) {
      return res.status(400).json({
        success: false,
        error: 'Password does not meet requirements',
        details: passwordValidation.errors
      })
    }

    // Validate name
    if (cleanName.length < 2 || cleanName.length > 100) {
      return res.status(400).json({
        success: false,
        error: 'Name must be between 2 and 100 characters'
      })
    }

    // 尝试注册
    const user = await authService.register(cleanEmail, password, cleanName)

    if (!user) {
      // O2-A3 (gate NIT-2): this 409 is truthful BY CONSTRUCTION — AuthService.register
      // returns `null` ONLY for "identity already taken" (the getUserByEmail pre-check,
      // or its race twins: a LoginAliasClaimError on the email claim / a 23505 from the
      // users email unique index — see isDuplicateIdentityConflict in AuthService.ts).
      // Every other failure rethrows and lands in the catch below (recovery conflict →
      // 409 RECOVERY_AUTHORITY_BUSY; anything else → the generic 500), so an infra
      // failure can no longer be misreported to the operator as "email already exists".
      // Pinned by tests/unit/auth-register-null-discrimination.test.ts.
      logger.warn(`Registration attempt with existing email: ${cleanEmail} from ${ip}`)
      return res.status(409).json({
        success: false,
        error: 'User with this email already exists'
      })
    }

    // 注册成功，自动生成token
    const tenantId = await resolveRequestSessionTenant(req, user.id)
    const token = authService.createToken(tenantId ? { ...user, tenantId } : user, { externalAuth: false })
    logger.info(`Successful registration for ${cleanEmail} from ${ip}`)

    res.status(201).json({
      success: true,
      data: {
        user,
        token
      }
    })
  } catch (error) {
    // O2-S2: registration writes users/user_roles (recovery-authority tables). Both the
    // raw marker 40001 and AuthService's already-retried, named
    // UserRoleAssignmentRecoveryBusyError surface as the uniform retryable 409
    // (RECOVERY_AUTHORITY_BUSY) instead of collapsing to a generic 500. Every other
    // error keeps the exact 500 below.
    if (sendIfRecoveryConflict(res, error)) return
    logger.error('Registration error', error instanceof Error ? error : undefined)
    res.status(500).json({
      success: false,
      error: 'Internal server error'
    })
  }
})

/**
 * 邀请链接预览
 */
authRouter.get('/invite/preview', async (req: Request, res: Response) => {
  try {
    const token = typeof req.query.token === 'string' ? req.query.token.trim() : ''
    if (!token) {
      return res.status(400).json({
        success: false,
        error: 'Invite token is required',
      })
    }

    const payload = verifyInviteToken(token)
    if (!payload) {
      return res.status(400).json({
        success: false,
        error: 'Invite token is invalid or expired',
      })
    }

    // An invite token is usable only while the ledger holds it on a pending row. A revoked invite and
    // a token replaced by a later one answer here, before anything about the invited account is read.
    if (!(await isInviteTokenPending(token))) {
      return res.status(409).json({
        success: false,
        error: 'Invite is no longer valid',
        code: INVITE_NOT_PENDING,
      })
    }

    const target = await getInviteTarget(payload.userId, payload.email)
    if (!target) {
      return res.status(404).json({
        success: false,
        error: 'Invite target not found',
      })
    }

    if (isInviteTokenConsumed(target.updated_at, payload.iat)) {
      return res.status(409).json({
        success: false,
        error: 'Invite token has already been used',
      })
    }

    const preset = getAccessPreset(payload.presetId)
    return res.json({
      success: true,
      data: {
        user: {
          id: target.id,
          email: target.email,
          name: target.name,
          isActive: target.is_active,
        },
        onboarding: buildOnboardingPacket({
          email: payload.email,
          preset,
          temporaryPassword: null,
          inviteToken: token,
        }),
      },
    })
  } catch (error) {
    logger.error('Invite preview error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Internal server error',
    })
  }
})

/**
 * 接受邀请并完成首次密码设置
 */
function sendAuthWriteOutcomeUnknown(res: Response): Response {
  return res.status(USER_ACCESS_OUTCOME_UNKNOWN_HTTP_STATUS).json({
    success: false,
    error: USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE,
    code: USER_ACCESS_OUTCOME_UNKNOWN_CODE,
    details: { retryable: false },
  })
}

authRouter.post('/invite/accept', async (req: Request, res: Response) => {
  try {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : ''
    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : ''
    const requestedName = typeof req.body?.name === 'string' ? sanitizeName(req.body.name) : ''

    if (!token || !password) {
      return res.status(400).json({
        success: false,
        error: 'Invite token and password are required',
      })
    }

    const payload = verifyInviteToken(token)
    if (!payload) {
      return res.status(400).json({
        success: false,
        error: 'Invite token is invalid or expired',
      })
    }

    // Same rule as the preview: a token the ledger does not hold on a pending row gets this one
    // answer, before the password is looked at and before anything about the invited account is
    // read. The ledger consume inside the acceptance transaction below remains the authority.
    if (!(await isInviteTokenPending(token))) {
      return res.status(409).json({
        success: false,
        error: 'Invite is no longer valid',
        code: INVITE_NOT_PENDING,
      })
    }

    const passwordValidation = validatePassword(password)
    if (!passwordValidation.valid) {
      return res.status(400).json({
        success: false,
        error: 'Password does not meet requirements',
        details: passwordValidation.errors,
        // Machine-readable codes parallel to `details`, for clients that localise.
        reasons: passwordValidation.reasons,
      })
    }

    const target = await getInviteTarget(payload.userId, payload.email)
    if (!target) {
      return res.status(404).json({
        success: false,
        error: 'Invite target not found',
      })
    }

    if (isInviteTokenConsumed(target.updated_at, payload.iat)) {
      return res.status(409).json({
        success: false,
        error: 'Invite token has already been used',
      })
    }

    // T1 P1: pending users must not be activated via invite accept (T3 owns activation).
    // Fail closed with zero writes so invite is not consumed and state cannot half-commit.
    const parsedActivation = parseUserActivationStatus(target.activation_status)
    if (!parsedActivation.ok) {
      return res.status(403).json({
        success: false,
        error: 'Account activation status is invalid',
        code: 'ACCOUNT_ACTIVATION_INVALID',
      })
    }
    if (parsedActivation.status === 'pending_activation') {
      return res.status(403).json({
        success: false,
        error: 'Account is pending activation; invite acceptance is not allowed',
        code: 'ACCOUNT_PENDING_ACTIVATION',
      })
    }

    const passwordHash = await bcrypt.hash(password, getBcryptSaltRounds())
    // Ledger-first + user password in one transaction (see applyInviteAcceptanceWrites).
    const passwordChangeWatermark = await applyInviteAcceptanceWrites({
      inviteToken: token,
      userId: payload.userId,
      email: payload.email,
      passwordHash,
      requestedName,
    })

    // Issued like the session after a password change: a token of the second the watermark was
    // written in counts as revoked. The acceptance is committed, so a failure here must not reach
    // the answers below that say nothing was written.
    let result: { user: User; token: string } | null = null
    try {
      const user = await authService.checkPasswordLogin(payload.email, password)
      if (user) {
        const sessionToken = await issueAuthSessionToken(user, req, {
          expectedAccessGeneration: Number(user.access_generation ?? 0),
          passwordChangeWatermark,
          origin: closedPasswordOrigin(),
        })
        // Roles can change while we wait for the next second.
        const currentUser = await authService.verifyToken(sessionToken, ...strictOptions(req))
        if (currentUser) result = { user: currentUser, token: sessionToken }
      }
    } catch (error) {
      logger.error('Automatic login after invite acceptance failed', error instanceof Error ? error : undefined)
    }
    if (!result) {
      return res.status(500).json({
        success: false,
        error: 'Invite accepted but automatic login failed',
        code: 'INVITE_ACCEPTED_LOGIN_REQUIRED',
      })
    }

    const preset = getAccessPreset(payload.presetId)
    return res.json({
      success: true,
      data: {
        user: result.user,
        token: result.token,
        passwordChangeRequired: false,
        onboarding: buildOnboardingPacket({
          email: payload.email,
          preset,
          temporaryPassword: null,
          inviteToken: null,
        }),
        features: buildFeaturePayload(req, result.user),
      },
    })
  } catch (error) {
    if (error instanceof UserAccessOutcomeUnknownError) return sendAuthWriteOutcomeUnknown(res)
    // O2-S2: applyInviteAcceptanceWrites re-raises a marker 40001 as the named retryable
    // RecoveryConflictError → uniform retryable 409. INVITE_* semantics unchanged below.
    if (sendIfRecoveryConflict(res, error)) return
    // The wait for the account ran out before the acceptance wrote anything: the invite is not consumed.
    if (isUserAccessBusyError(error)) {
      return res.status(USER_ACCESS_BUSY_HTTP_STATUS).json({
        success: false,
        error: USER_ACCESS_BUSY_MESSAGE,
        code: USER_ACCESS_BUSY_HTTP_CODE,
        details: { retryable: true },
      })
    }
    const code = inviteAcceptWriteErrorCode(error)
    if (code === INVITE_TARGET_UPDATE_MISMATCH) {
      return res.status(409).json({
        success: false,
        error: 'Invite target could not be updated; token was not consumed',
        code: INVITE_TARGET_UPDATE_MISMATCH,
      })
    }
    if (code === INVITE_LEDGER_CONSUME_FAILED) {
      return res.status(409).json({
        success: false,
        error: 'Invite token is missing, revoked, or already consumed',
        code: INVITE_LEDGER_CONSUME_FAILED,
      })
    }
    logger.error('Invite acceptance error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Internal server error',
    })
  }
})

authRouter.post('/password/change', async (req: Request, res: Response) => {
  try {
    const authenticated = await requireAuthenticatedUser(req, res)
    if (!authenticated) return

    if (!requiresPasswordChange(authenticated.user)) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'PASSWORD_CHANGE_NOT_REQUIRED',
          message: 'Password change is not required for this session',
        },
      })
    }

    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : ''
    if (!password) {
      return res.status(400).json({
        success: false,
        error: 'Password is required',
      })
    }

    const passwordValidation = validatePassword(password)
    if (!passwordValidation.valid) {
      return res.status(400).json({
        success: false,
        error: 'Password does not meet requirements',
        details: passwordValidation.errors,
        // Machine-readable codes parallel to `details`, for clients that localise.
        reasons: passwordValidation.reasons,
      })
    }

    // One budget for the request: it covers the password hash, the password write and the session watermark.
    const passwordChangeDeadlineAt = requestWriteDeadlineAt()
    const passwordHash = await bcrypt.hash(password, getBcryptSaltRounds())
    const actorSession = readAuthenticatedSessionContext(req)
    const actorSchema = await classifyAdminGrantActorInputSchema({ query })
    if (actorSchema === 'partial') {
      return res.status(503).json({
        success: false,
        error: 'Password change is unavailable',
      })
    }
    let passwordChangeWatermark: RevocationWatermark
    if (actorSchema === 'absent') {
      passwordChangeWatermark = await transaction(async (client) => {
        await declareUsersForAccessGraphWrite(client, [authenticated.user.id], { deadlineAt: passwordChangeDeadlineAt })
        await client.query(
          `UPDATE users
           SET password_hash = $1,
               must_change_password = FALSE,
               local_password_set = TRUE,
               updated_at = NOW()
           WHERE id = $2`,
          [passwordHash, authenticated.user.id],
        )
        return writePasswordChangeWatermarkOnTransaction(client, authenticated.user.id, {
          updatedBy: authenticated.user.id,
          reason: 'password-change-required-cleared',
        })
      })
    } else {
      if (actorSession === null || actorSession.userId !== authenticated.user.id) {
        return res.status(401).json({
          success: false,
          error: 'Invalid token',
        })
      }
      const change = await changeRequiredPasswordWithProvenance({
        session: actorSession,
        passwordHash,
      })
      passwordChangeWatermark = change.watermark
    }

    const refreshedUser = {
      ...authenticated.user,
      must_change_password: false,
    }
    // Fenced like /session-org: the new session is registered only while the access generation read
    // when this request authenticated is still current. The password change above stays committed.
    const token = await issueAuthSessionToken(
      refreshedUser,
      req,
      {
        expectedAccessGeneration: Number(authenticated.user.access_generation ?? 0),
        passwordChangeWatermark,
        origin: closedPasswordOrigin(),
      },
    )

    return res.json({
      success: true,
      data: {
        user: refreshedUser,
        token,
        passwordChangeRequired: false,
        features: buildFeaturePayload(req, refreshedUser),
      },
    })
  } catch (error) {
    if (error instanceof UserAccessOutcomeUnknownError) return sendAuthWriteOutcomeUnknown(res)
    // The wait for the account ran out before the password transaction wrote anything.
    if (isUserAccessBusyError(error)) {
      return res.status(USER_ACCESS_BUSY_HTTP_STATUS).json({
        success: false,
        error: USER_ACCESS_BUSY_MESSAGE,
        code: USER_ACCESS_BUSY_HTTP_CODE,
        details: { retryable: true },
      })
    }
    if (error instanceof AdminGrantActorInputError) {
      return res.status(error.code === 'ADMIN_GRANT_CREDENTIAL_INELIGIBLE' ? 403 : 503).json({
        success: false,
        error: 'Password change is unavailable',
        code: error.code,
      })
    }
    if (error instanceof DingTalkLoginPolicyError && error.code === 'authentication_changed') {
      return res.status(error.statusCode).json({
        success: false,
        error: 'Authentication changed; please sign in again with the new password',
        code: error.code,
      })
    }
    logger.error('Password change error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Internal server error',
    })
  }
})

/**
 * Token刷新
 */
authRouter.post('/refresh-token', async (req: Request, res: Response) => {
  try {
    const { token } = req.body

    if (!token) {
      return res.status(400).json({
        success: false,
        error: 'Token is required'
      })
    }

    if (localStrict) {
      const binding = localStrict
      const strictPayload = authService.readTokenPayload(token, { ignoreExpiration: true })
      const sessionClass = classifyVerifiedSessionPayload(strictPayload)
      if (sessionClass === 'conflict' || sessionClass === 'strict') {
        if (sessionClass === 'conflict') {
          return res.status(401).json({
            success: false,
            error: 'Invalid or expired token'
          })
        }
        try {
          const refreshed = await strictDingTalkSessionRunner()(async (client) => {
            await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
            return binding.refreshStrictSession({
              caller: client,
              payload: strictPayload,
              ...activeOrgOption(req),
              ...strictDingTalkRequestFields(req),
            })
          })
          if (!refreshed) {
            return res.status(401).json({
              success: false,
              error: 'Invalid or expired token'
            })
          }
          return res.json({
            success: true,
            data: {
              token: refreshed.token
            }
          })
        } catch (error) {
          if (error instanceof StrictDingTalkEntryError) return sendStrictDingTalkEntryError(res, error)
          throw error
        }
      }
    }

    // 刷新token
    const newToken = await authService.refreshToken(token, ...strictMode(req))

    if (!newToken) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired token'
      })
    }

    res.json({
      success: true,
      data: {
        token: newToken
      }
    })
  } catch (error) {
    if (isSessionRenewalBusyError(error) || (error as { code?: unknown } | null)?.code === 'AUTH_UNAVAILABLE') {
      res.set('Retry-After', '1')
      return res.status(503).json({ success: false, error: 'Token refresh unavailable', code: 'SESSION_REFRESH_UNAVAILABLE' })
    }
    logger.error('Token refresh error', error instanceof Error ? error : undefined)
    res.status(500).json({
      success: false,
      error: 'Internal server error'
    })
  }
})

/**
 * 服务端注销当前账号所有会话
 */
authRouter.post('/logout', async (req: Request, res: Response) => {
  try {
    const authenticated = await requireAuthenticatedUser(req, res)
    if (!authenticated) return
    const { token, user } = authenticated
    const payload = authService.readTokenPayload(token)
    const sessionId = typeof payload?.sid === 'string' && payload.sid.trim().length > 0 ? payload.sid.trim() : null
    const sessionRevocation = sessionId
      ? await revokeUserSession(sessionId, {
          revokedBy: user.id,
          reason: 'self-logout',
        })
      : null
    const revocation = sessionRevocation
      ? null
      : await revokeUserSessions(user.id, {
          updatedBy: user.id,
          reason: 'self-logout',
        })

    res.json({
      success: true,
      data: {
        userId: user.id,
        sessionId,
        revokedAfter: sessionRevocation?.revokedAt || revocation?.revokedAfter || null,
        scope: sessionRevocation ? 'current-session' : 'all-sessions',
      },
    })
  } catch (error) {
    logger.error('Logout error', error instanceof Error ? error : undefined)
    return sendAuthUnavailable(res)
  }
})

// Explicit organization selection from #5145, separated from its unapproved
// default-login hint changes. Authentication/signing remain server-owned.
authRouter.get('/session-orgs', async (req: Request, res: Response) => {
  try {
    const authResult = await requireAuthenticatedUser(req, res)
    if (!authResult) return
    const { user } = authResult
    const orgs = await authService.listActiveMembershipOrgIds(user.id, ...strictMode(req))
    const currentOrgId = typeof user.tenantId === 'string' && orgs.includes(user.tenantId)
      ? user.tenantId : null
    return res.json({ success: true, data: { orgs, currentOrgId } })
  } catch {
    return res.status(503).json({ success: false, error: 'Organization list unavailable', code: 'SESSION_ORGS_UNAVAILABLE' })
  }
})

authRouter.post('/session-org', async (req: Request, res: Response) => {
  try {
    if (localStrict) {
      const binding = localStrict
      const header = req.headers.authorization
      const bearer = header?.startsWith('Bearer ') ? header.substring(7) : null
      const signed = bearer ? authService.readTokenPayload(bearer) : null
      const sessionClass = classifyVerifiedSessionPayload(signed)
      if (sessionClass === 'conflict') {
        return res.status(401).json({ success: false, error: 'Invalid token' })
      }
      if (sessionClass === 'strict') {
        const body = req.body
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).length !== 1 || typeof body.orgId !== 'string' || !body.orgId.trim()) {
          return res.status(400).json({ success: false, error: 'An explicit organization is required', code: 'SESSION_ORG_REQUIRED' })
        }
        const orgId = body.orgId.trim()
        try {
          const switched = await strictDingTalkSessionRunner()(async (client) => {
            await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
            return binding.switchStrictSessionOrg({
              caller: client,
              payload: signed,
              orgId,
              ...activeOrgOption(req),
              ...strictDingTalkRequestFields(req),
            })
          })
          if (!switched) {
            return res.status(401).json({ success: false, error: 'Invalid token' })
          }
          const strictUser = strictDingTalkAuthUser(switched.user)
          return res.json({ success: true, data: { token: switched.token, user: strictUser, currentOrgId: switched.user.strictSessionOrgId } })
        } catch (error) {
          if (error instanceof StrictDingTalkEntryError && error.code === 'SESSION_ORG_NOT_MEMBER') {
            return res.status(403).json({ success: false, error: 'Not a member of the requested organization', code: 'SESSION_ORG_NOT_MEMBER' })
          }
          if (error instanceof StrictDingTalkEntryError) return sendStrictDingTalkEntryError(res, error)
          throw error
        }
      }
    }
    const authResult = await requireAuthenticatedUser(req, res)
    if (!authResult) return
    const { token, user } = authResult
    const body = req.body
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 1 || typeof body.orgId !== 'string' || !body.orgId.trim()) {
      return res.status(400).json({ success: false, error: 'An explicit organization is required', code: 'SESSION_ORG_REQUIRED' })
    }
    const orgId = namedOrgId(body.orgId) ?? body.orgId
    const switched = await authService.switchOrdinarySessionOrg(token, user, orgId, {
      ipAddress: getClientIP(req), userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    }, ...strictMode(req))
    if (switched.kind === 'not_member') {
      return res.status(403).json({ success: false, error: 'Not a member of the requested organization', code: 'SESSION_ORG_NOT_MEMBER' })
    }
    if (switched.kind === 'changed') {
      return res.status(409).json({ success: false, error: 'Authentication changed; please sign in again', code: 'authentication_changed' })
    }
    return res.json({ success: true, data: { token: switched.token, user: switched.user, currentOrgId: orgId } })
  } catch {
    return res.status(503).json({ success: false, error: 'Organization switch unavailable', code: 'SESSION_ORG_SWITCH_UNAVAILABLE' })
  }
})

/**
 * 列出当前账号的会话
 */
authRouter.get('/sessions', async (req: Request, res: Response) => {
  try {
    const authResult = await requireAuthenticatedUser(req, res)
    if (!authResult) return
    const { token, user } = authResult

    const payload = authService.readTokenPayload(token)
    const currentSessionId = typeof payload?.sid === 'string' && payload.sid.trim().length > 0 ? payload.sid.trim() : null
    const sessions = await listUserSessions(user.id)

    return res.json({
      success: true,
      data: {
        userId: user.id,
        currentSessionId,
        items: sessions,
      },
    })
  } catch (error) {
    logger.error('List sessions error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Internal server error'
    })
  }
})

/**
 * 更新当前会话的最近活跃时间
 */
authRouter.post('/sessions/current/ping', async (req: Request, res: Response) => {
  try {
    const authResult = await requireAuthenticatedUser(req, res)
    if (!authResult) return
    const { token, user } = authResult

    const payload = authService.readTokenPayload(token)
    const sessionId = typeof payload?.sid === 'string' && payload.sid.trim().length > 0 ? payload.sid.trim() : null
    if (!sessionId) {
      return res.status(400).json({
        success: false,
        error: 'Current session is unavailable'
      })
    }

    const touched = await touchUserSession(sessionId, {
      ipAddress: getClientIP(req),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
      minIntervalMs: 60_000,
    })
    const session = touched ?? await getUserSession(sessionId)

    return res.json({
      success: true,
      data: {
        userId: user.id,
        sessionId,
        session,
        lastSeenAt: session?.lastSeenAt || null,
      },
    })
  } catch (error) {
    logger.error('Current session ping error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Internal server error'
    })
  }
})

/**
 * 注销当前账号的指定会话
 */
authRouter.post('/sessions/:sessionId/logout', async (req: Request, res: Response) => {
  try {
    const authResult = await requireAuthenticatedUser(req, res)
    if (!authResult) return
    const { user } = authResult

    const sessionId = String(req.params.sessionId || '').trim()
    if (!sessionId) {
      return res.status(400).json({
        success: false,
        error: 'Session ID is required'
      })
    }

    const targetSession = await getUserSession(sessionId)
    if (!targetSession || targetSession.userId !== user.id) {
      return res.status(404).json({
        success: false,
        error: 'Session not found'
      })
    }

    const revoked = await revokeUserSession(sessionId, {
      revokedBy: user.id,
      reason: 'self-session-logout',
    })

    return res.json({
      success: true,
      data: {
        userId: user.id,
        sessionId,
        revokedAt: revoked?.revokedAt || null,
      },
    })
  } catch (error) {
    logger.error('Logout session error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Internal server error'
    })
  }
})

authRouter.get('/dingtalk/access', async (req: Request, res: Response) => {
  try {
    const authResult = await requireAuthenticatedUser(req, res)
    if (!authResult) return

    const snapshot = await fetchCurrentUserDingTalkAccessSnapshot(authResult.user.id)
    return res.json({
      success: true,
      data: snapshot,
    })
  } catch (error) {
    logger.error('DingTalk access snapshot error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Failed to load DingTalk access status',
    })
  }
})

authRouter.post('/dingtalk/unbind', async (req: Request, res: Response) => {
  try {
    const authResult = await requireAuthenticatedUser(req, res, { reportRecoveryConflict: true })
    if (!authResult) return

    return res.status(403).json({
      success: false,
      error: 'Self-service DingTalk identity changes are unavailable. Please contact an administrator.',
      code: 'self_service_disabled',
    })
  } catch (error) {
    logger.error('DingTalk self-unbind error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Failed to unbind DingTalk identity',
    })
  }
})

// ============================================
// DingTalk OAuth
// ============================================

authRouter.get('/dingtalk/launch', async (req: Request, res: Response) => {
  try {
    const intent = String(req.query.intent || 'login').trim().toLowerCase()
    const selected = intent === 'login' ? await readDirectoryWebLogin() : null
    const runtimeStatus = webLoginStatus(getDingTalkRuntimeStatus(), selected)

    if (isTruthyQueryFlag(req.query.probe)) {
      return res.json({
        success: true,
        data: runtimeStatus,
      })
    }

    if (!runtimeStatus.available || (!selected && !isDingTalkConfigured())) {
      return res.status(503).json({
        success: false,
        error: 'DingTalk login is not configured on this server',
      })
    }

    const rawIntent = typeof req.query.intent === 'string' ? req.query.intent.trim().toLowerCase() : ''
    if (rawIntent && rawIntent !== 'login' && rawIntent !== 'bind' && rawIntent !== 'activate') {
      return res.status(400).json({
        success: false,
        error: 'Unsupported DingTalk OAuth intent',
        code: 'invalid_dingtalk_intent',
      })
    }
    const mode: 'bind' | 'activate' | 'login' = rawIntent === 'bind'
      ? 'bind'
      : rawIntent === 'activate'
        ? 'activate'
        : 'login'
    const redirectPath = normalizeDingTalkRedirectPath(req.query.redirect)

    let activateUserId: string | null = null
    let activateAdminUserId: string | null = null
    if (mode === 'bind') {
      const authResult = await requireAuthenticatedUser(req, res)
      if (!authResult) return
      return res.status(403).json({
        success: false,
        error: 'Self-service DingTalk identity changes are unavailable. Please contact an administrator.',
        code: 'self_service_disabled',
      })
    } else if (mode === 'activate') {
      const authResult = await requireAuthenticatedUser(req, res)
      if (!authResult) return
      if (!await isRbacAdmin(authResult.user.id)) {
        return res.status(403).json({
          success: false,
          error: 'Platform administrator permission is required',
          code: 'activate_admin_required',
        })
      }
      activateUserId = typeof req.query.targetUserId === 'string'
        ? req.query.targetUserId.trim()
        : ''
      if (!activateUserId) {
        return res.status(400).json({
          success: false,
          error: 'Missing required parameter: targetUserId',
          code: 'activate_target_required',
        })
      }
      const target = await query<{ id: string }>(
        `SELECT id
           FROM users
          WHERE id = $1
            AND activation_status = 'pending_activation'
            AND is_active = FALSE
          LIMIT 1`,
        [activateUserId],
      )
      if (!target.rows[0]) {
        return res.status(409).json({
          success: false,
          error: 'Activation target is not pending',
          code: 'activate_target_not_pending',
        })
      }
      activateAdminUserId = authResult.user.id
    }

    const state = await generateState(
      mode === 'activate'
        ? {
            redirectPath,
            intent: 'activate',
            activateUserId,
            activateAdminUserId,
          }
        : { redirectPath, ...(selected ? { webLoginRevision: selected.revision } : {}) },
    )
    const url = selected ? buildAuthUrl(state, selected.config) : buildAuthUrl(state)

    return res.json({
      success: true,
      data: {
        url,
        state,
        mode,
      },
    })
  } catch (error) {
    logger.error('DingTalk launch error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Failed to build DingTalk auth URL',
    })
  }
})

authRouter.post('/dingtalk/callback', async (req: Request, res: Response) => {
  try {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
    const state = typeof req.body?.state === 'string' ? req.body.state.trim() : ''

    if (!code) {
      return res.status(400).json({
        success: false,
        error: 'Missing required parameter: code',
      })
    }

    const stateCheck = await validateState(state)
    if (!stateCheck.valid) {
      return res.status(400).json({
        success: false,
        error: stateCheck.error,
      })
    }

    const ordinary = stateCheck.intent !== 'bind' && stateCheck.intent !== 'activate'
    const selected = ordinary ? await readDirectoryWebLogin(true) : null
    if ((selected?.revision ?? undefined) !== stateCheck.webLoginRevision) {
      return res.status(409).json({ success: false, error: '登录配置已更改，请重新扫码。' })
    }
    if (!selected && (!localStrict || stateCheck.intent === 'bind' || stateCheck.intent === 'activate') && !isDingTalkConfigured()) {
      return res.status(503).json({
        success: false,
        error: 'DingTalk login is not configured on this server',
      })
    }

    if (stateCheck.intent === 'bind') {
      const authResult = await requireAuthenticatedUser(req, res, { reportRecoveryConflict: true })
      if (!authResult) return

      const expectedUserId = stateCheck.bindUserId || ''
      if (!expectedUserId || authResult.user.id !== expectedUserId) {
        return res.status(403).json({
          success: false,
          error: 'DingTalk bind session does not match the current user',
          code: 'bind_user_mismatch',
        })
      }

      return res.status(403).json({
        success: false,
        error: 'Self-service DingTalk identity changes are unavailable. Please contact an administrator.',
        code: 'self_service_disabled',
      })
    }

    if (stateCheck.intent === 'activate') {
      const activateUserId = String(stateCheck.activateUserId || '').trim()
      const activateAdminUserId = String(stateCheck.activateAdminUserId || '').trim()
      if (!activateUserId || !activateAdminUserId) {
        throw new DingTalkActivationIntentError(
          400,
          'activate_state_invalid',
          'DingTalk activation state is invalid',
        )
      }
      if (!await isActivePlatformAdmin(activateAdminUserId)) {
        throw new DingTalkActivationIntentError(
          403,
          'activate_admin_required',
          'Platform administrator permission is required',
        )
      }

      const loginSource = await resolveDingTalkLoginSource({
        connectionId: req.body?.connectionId, corpId: req.body?.corpId,
      }, localStrict?.loginSourceEnv, ...strictMode(req))
      if (loginSource.strict) refuseDingTalkSource()
      const { config } = await readDingTalkLoginContext(loginSource)
      const profile = await exchangeCodeForDingTalkProfile(code, config)
      const corpId = config.corpId ?? ''
      const source = await resolveDingTalkActivationSource({
        corpId,
        openId: profile.openId,
        unionId: profile.unionId,
      })

      let session: RegisteredActivationSession | undefined
      try {
        const activated = await activatePendingUser({
          userId: activateUserId,
          mode: 'sso',
          adminUserId: activateAdminUserId,
          directoryAccountId: source.directoryAccountId,
          loginSource,
          enableDingTalkGrant: true,
          expectedDingTalkIdentity: {
            corpId,
            openId: profile.openId,
            unionId: profile.unionId,
          },
        }, async (client) => {
          if (loginSource.boundOrgId) await requireHomeOfSource(client, activateUserId, loginSource.boundOrgId)
          const tenantId = loginSource.boundOrgId ?? await resolveRequestSessionTenant(req, activateUserId, client)
          const registered = await registerDingTalkSession(client, activateUserId, req)
          return { ...registered, tenantId }
        })
        session = activated.session
      } catch (error) {
        if (error instanceof UserAccessOutcomeUnknownError) return sendAuthWriteOutcomeUnknown(res)
        // O2-S2: a recovery conflict (named retryable RecoveryConflictError from
        // activatePendingUser) must NOT collapse into the 500 'activate_failed'
        // fallback — rethrow it whole for the outer catch's uniform retryable 409.
        // Every ACTIVATE_* mapping below is unchanged.
        if (classifyRecoveryConflict(error) === 'recovery_conflict' || error instanceof DingTalkSourceError || error instanceof DingTalkLoginPolicyError) throw error
        throw mapDingTalkActivationFailure(error, Boolean(loginSource.boundOrgId))
      }

      if (!session) throw sessionChanged()
      const user = await loadActivatedAuthUser(activateUserId)
      const tokenUser = session.tenantId ? { ...user, tenantId: session.tenantId } : user
      const token = authService.createToken(tokenUser, { sid: session.sid, issuedAt: session.issuedAt, externalAuth: false })
      await noteSuccessfulLogin(user.id)
      await auditLog({
        // The callback carries no session of the administrator who started this.
        orgId: session.tenantId || undefined,
        actorId: activateAdminUserId,
        actorType: 'user',
        action: 'directory.user.activate_sso',
        resourceType: 'user',
        resourceId: activateUserId,
        meta: {
          mode: 'sso',
          source: 'dingtalk_oauth',
        },
      })

      return res.json({
        success: true,
        data: {
          mode: 'activate',
          user: {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            permissions: user.permissions,
          },
          token,
          redirectPath: stateCheck.redirectPath || null,
          features: buildFeaturePayload(req, user),
        },
      })
    }

    const resolved = await resolveDingTalkLoginSource({
      connectionId: req.body?.connectionId, corpId: req.body?.corpId,
    }, selected ? { DINGTALK_CLIENT_ID: selected.config.clientId, DINGTALK_CORP_ID: selected.config.corpId } : localStrict?.loginSourceEnv, ...strictMode(req))
    if (selected && (resolved.connectionId !== selected.id || resolved.strict)) refuseDingTalkSource()
    const loginSource = selected ? { ...resolved, webLoginRevision: selected.revision } : resolved

    if (loginSource.strict) {
      if (!localStrict) refuseDingTalkSource()
      const binding = localStrict
      try {
        const strictOutcome = await binding.signInWeb({
          code,
          selector: { connectionId: loginSource.connectionId, corpId: loginSource.corpId },
          expectedAppKey: loginSource.appKey,
          ...activeOrgOption(req),
          ...strictDingTalkRequestFields(req),
        })
        if (strictOutcome.status === 'issued') {
          const authUser = strictDingTalkAuthUser(strictOutcome.user)
          return res.json({
            success: true,
            data: {
              mode: 'login',
              user: { id: authUser.id, email: authUser.email, name: authUser.name, role: authUser.role, permissions: authUser.permissions },
              token: strictOutcome.token,
              redirectPath: stateCheck.redirectPath || null,
              features: buildFeaturePayload(req, authUser),
            },
          })
        }
      } catch (error) {
        if (error instanceof StrictDingTalkEntryError) return sendStrictDingTalkEntryError(res, error)
        throw error
      }
      refuseDingTalkSource()
    }

    const result = await exchangeCodeForUser(code, loginSource, selected?.config)
    const permissions = await loadAuthPermissions(result.localUserId)
    const user: User = {
      id: result.localUserId,
      email: result.localUserEmail,
      name: result.localUserName,
      role: result.localUserRole,
      permissions,
      created_at: new Date(),
      updated_at: new Date(),
    }
    const token = await issueAuthSessionToken(user, req, {
      expectedAccessGeneration: result.sessionGeneration,
      origin: result.externalOrigin,
      source: loginSource,
      requiresEmptyScope: result.requiresEmptyScope,
    })

    logger.info('DingTalk login completed')

    return res.json({
      success: true,
      data: {
        mode: 'login',
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          permissions: user.permissions,
        },
        token,
        redirectPath: stateCheck.redirectPath || null,
        features: buildFeaturePayload(req, user),
      },
    })
  } catch (error) {
    // O2-S2: JIT-provision/activate write recovery-authority tables — marker
    // 40001 (re-raised as the named retryable RecoveryConflictError by the service
    // layer) → uniform retryable 409. Every DingTalk policy/request mapping below is
    // unchanged; nothing fail-closed is loosened.
    if (sendIfRecoveryConflict(res, error)) return
    if (error instanceof DingTalkSourceError) return res.status(error.statusCode).json({ success: false, error: error.message, code: error.code })
    logger.error('DingTalk callback error', error instanceof Error ? error : undefined)
    const statusCode = error instanceof DingTalkActivationIntentError
      ? error.statusCode
      : error instanceof DingTalkLoginPolicyError
      ? error.statusCode
      : error instanceof DingTalkRequestError
        ? 502
        : 500
    const message = error instanceof DingTalkActivationIntentError
      ? error.message
      : error instanceof DingTalkLoginPolicyError
      ? error.message
      : error instanceof DingTalkRequestError
        ? classifyDirectoryFailureText(error, { fallback: 'DingTalk authentication failed' }).text
        : 'DingTalk authentication failed'

    // Policy refusals carry their stable code (status unchanged) so the callback page can show
    // fixed guidance instead of the message; the set of codes is pinned in auth-login-routes.test.ts.
    return res.status(statusCode).json({
      success: false,
      error: message,
      ...(error instanceof DingTalkActivationIntentError || error instanceof DingTalkLoginPolicyError
        ? { code: error.code }
        : {}),
      ...(error instanceof DingTalkActivationIntentError && error.retryable ? { details: { retryable: true } } : {}),
    })
  }
})

/**
 * E1 钉钉容器内免登 (e1-container-login design-lock §1): exchange an
 * in-container enterprise authCode (dd.runtime.permission.requestAuthCode)
 * for our JWT. Default-off behind DINGTALK_CONTAINER_LOGIN_ENABLED; reuses
 * the web-OAuth chain's resolveLocalUser (all policy gates identical) and
 * issueAuthSessionToken (same claims/session). No state/nonce — that is a
 * web-redirect CSRF concept; the authCode is single-use, verified server-side.
 *
 * Path MUST stay `/login/dingtalk/container`: authRouter mounts at `/api/auth`,
 * so this resolves to `/api/auth/login/dingtalk/container` — the path the
 * in-container frontend (LoginView) posts to. Container 免登 is
 * pre-authentication and must bypass the global JWT gate, so that exact path is
 * declared in `GLOBAL_GATE_EXCEPTIONS` (auth/api-path-policy.ts) with kind
 * `exact`. Moving or renaming this route means editing that declaration in the
 * same commit: the exception covers this path only, NOT its siblings and NOT
 * the rest of `/api/auth/login/**`. Registering it outside `/login` 404s the
 * frontend and 401s the real path — the E1 wire regression this fix closes.
 */
authRouter.post('/login/dingtalk/container', async (req: Request, res: Response) => {
  try {
    const containerLoginEnabled = isDingTalkContainerLoginEnabled()
    if (!localStrict && !containerLoginEnabled) {
      return res.status(404).json({
        success: false,
        error: 'DingTalk container login is not enabled',
        code: 'container_login_disabled',
      })
    }
    const authCode = typeof req.body?.authCode === 'string' ? req.body.authCode.trim() : ''
    if (!authCode) {
      return res.status(400).json({
        success: false,
        error: 'Missing required parameter: authCode',
      })
    }

    // Review #3771 P2-2: unlike /dingtalk/callback (validateState fails junk
    // before any outbound call), every well-formed container request reaches
    // DingTalk's SHARED gettoken quota — rate-limit per IP before the exchange.
    const rateKey = `dingtalk-container:${getClientIP(req)}`
    const rateConfig = getAuthRateLimitConfig()
    const rate = checkRateLimit(rateKey, rateConfig.maxLoginAttempts, rateConfig)
    if (!rate.allowed) {
      logger.warn(`Rate limit exceeded for DingTalk container login: ${getClientIP(req)}`)
      return res.status(429).json({
        success: false,
        error: 'Too many login attempts. Please try again later.',
        retryAfter: rate.retryAfter,
      })
    }

    const loginSource = await resolveDingTalkLoginSource({
      connectionId: req.body?.connectionId, corpId: req.body?.corpId,
    }, localStrict?.loginSourceEnv, ...strictMode(req))
    if (loginSource.strict) refuseDingTalkSource()
    if (!containerLoginEnabled) {
      return res.status(404).json({
        success: false, error: 'DingTalk container login is not enabled', code: 'container_login_disabled',
      })
    }
    const result = await exchangeEnterpriseAuthCodeForUser(authCode, loginSource)
    resetRateLimit(rateKey)
    const permissions = await loadAuthPermissions(result.localUserId)
    const user: User = {
      id: result.localUserId,
      email: result.localUserEmail,
      name: result.localUserName,
      role: result.localUserRole,
      permissions,
      created_at: new Date(),
      updated_at: new Date(),
    }
    const token = await issueAuthSessionToken(user, req, {
      expectedAccessGeneration: result.sessionGeneration,
      origin: result.externalOrigin,
      source: loginSource,
      requiresEmptyScope: result.requiresEmptyScope,
    })

    logger.info('DingTalk container login completed')

    return res.json({
      success: true,
      data: {
        mode: 'login',
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          permissions: user.permissions,
        },
        token,
        features: buildFeaturePayload(req, user),
      },
    })
  } catch (error) {
    // O2-S2: container login can JIT-provision a users row — marker 40001 → uniform
    // retryable 409; the mappings below are unchanged.
    if (sendIfRecoveryConflict(res, error)) return
    if (error instanceof DingTalkSourceError) return res.status(error.statusCode).json({ success: false, error: error.message, code: error.code })
    logger.error('DingTalk container login error', error instanceof Error ? error : undefined)
    // DingTalkBusinessError here is DingTalk refusing the payload (typically an
    // invalid/expired authCode) — the caller's fault, not an upstream outage.
    const statusCode = error instanceof DingTalkLoginPolicyError
      ? error.statusCode
      : error instanceof DingTalkBusinessError
        ? 401
        : error instanceof DingTalkRequestError
          ? 502
          : 500
    const message = error instanceof DingTalkLoginPolicyError
      ? error.message
      : error instanceof DingTalkBusinessError
        ? 'DingTalk rejected the container auth code'
        : error instanceof DingTalkRequestError
          ? classifyDirectoryFailureText(error, { fallback: 'DingTalk authentication failed' }).text
          : 'DingTalk authentication failed'
    const code = error instanceof DingTalkLoginPolicyError
      ? error.code
      : error instanceof DingTalkBusinessError
        ? 'invalid_auth_code'
        : undefined

    return res.status(statusCode).json({
      success: false,
      error: message,
      ...(code ? { code } : {}),
    })
  }
})

/**
 * 验证token (用于客户端检查token有效性)
 */
authRouter.get('/verify', async (req: Request, res: Response) => {
  try {
    const authenticated = await requireAuthenticatedUser(req, res)
    if (!authenticated) return

    res.json({
      success: true,
      data: { user: authenticated.user }
    })
  } catch (error) {
    logger.error('Token verification error', error instanceof Error ? error : undefined)
    res.status(500).json({
      success: false,
      error: 'Internal server error'
    })
  }
})

/**
 * 用户信息接口 (需要认证)
 */
authRouter.get('/me', async (req: Request, res: Response) => {
  try {
    const authenticated = await requireAuthenticatedUser(req, res)
    if (!authenticated) return
    const authUser = authenticated.user

    res.json({
      success: true,
      data: {
        user: authUser,
        features: buildFeaturePayload(req, authUser),
      }
    })
  } catch (error) {
    logger.error('Get user info error', error instanceof Error ? error : undefined)
    res.status(500).json({
      success: false,
      error: 'Internal server error'
    })
  }
})

function isAccountLocale(value: unknown): value is 'en' | 'zh-CN' | null {
  return value === 'en' || value === 'zh-CN' || value === null
}

async function accountLocale(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store')
  const enabled = process.env.ACCOUNT_LOCALE_ENABLED === 'true'
  if (!enabled) return res.status(404).json({ success: false, code: 'NOT_FOUND' })
  const current = await requireAuthenticatedUser(req, res)
  if (!current) return
  const invalid = () => res.status(400).json({ success: false, code: 'INVALID_ACCOUNT_LOCALE' })
  if (Object.keys(req.query).length) return invalid()
  const write = req.method === 'PUT'
  const body: unknown = req.body
  if (write) {
    if (!req.is('application/json') || !body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'locale')) return invalid()
  } else if (body && Object.keys(body).length) return invalid()
  const choice: unknown = write ? req.body?.locale : null
  if (!isAccountLocale(choice)) return invalid()
  try {
    const locale = write
      ? await saveAccountLocale(current.user.id, choice)
      : await readAccountLocale(current.user.id)
    if (locale === undefined) return res.status(401).json({ success: false, code: 'UNAUTHORIZED' })
    if (!isAccountLocale(locale)) return res.status(503).json({ success: false, code: 'ACCOUNT_LOCALE_UNAVAILABLE' })
    return res.json({ success: true, data: { locale } })
  } catch {
    return res.status(503).json({ success: false, code: 'ACCOUNT_LOCALE_UNAVAILABLE' })
  }
}

authRouter.get('/me/locale', accountLocale)
authRouter.put('/me/locale', accountLocale)

/**
 * 管理员用户列表（兼容旧客户端 /api/auth/users）
 */
authRouter.get('/users', async (req: Request, res: Response) => {
  try {
    const authenticated = await requireAuthenticatedUser(req, res)
    if (!authenticated) return
    const { user } = authenticated
    if (user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden'
      })
    }

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1)
    const requestedPageSize = Number.parseInt(String(req.query.pageSize ?? '20'), 10) || 20
    const pageSize = Math.min(100, Math.max(1, requestedPageSize))
    const offset = (page - 1) * pageSize

    const visible = visibleUserPredicate()
    const term = q ? `%${escapeLikePattern(q)}%` : ''
    const filter = q
      ? `WHERE ${visible} AND (COALESCE(email, '') ILIKE $1 ESCAPE E'\\\\' OR COALESCE(name, '') ILIKE $1 ESCAPE E'\\\\' OR id ILIKE $1 ESCAPE E'\\\\')`
      : `WHERE ${visible}`
    const params: unknown[] = q ? [term] : []
    const where = filter + orgRosterCondition({ authenticatedTenantId: user.tenantId }, 'users.id', params)
    const countSql = `SELECT COUNT(*)::int AS total FROM users ${where}`
    const listSql = `
      SELECT id, email, name, role, is_active, is_admin, last_login_at, created_at, updated_at
      FROM users
      ${where}
      ORDER BY created_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `

    const countResult = await query<{ total: number }>(countSql, params.length ? params : undefined)
    const total = countResult.rows[0]?.total ?? 0
    const listParams = [...params, pageSize, offset]
    const listResult = await query(listSql, listParams)

    return res.json({
      success: true,
      data: {
        items: listResult.rows,
        total,
        page,
        pageSize,
      }
    })
  } catch (error) {
    logger.error('Get users error', error instanceof Error ? error : undefined)
    return res.status(500).json({
      success: false,
      error: 'Internal server error'
    })
  }
})
return authRouter
}

export const authRouter = buildAuthRouter()

export async function createLocalStrictDingTalkAuthRouter(
  input: LocalStrictDingTalkAuthRouterInput,
): Promise<Router> {
  const binding = await bindStrictDingTalkEntryLocal({
    fetchFn: input.fetchFn,
    env: input.env,
    transaction: strictDingTalkSessionRunner(),
  })
  return buildAuthRouter(binding)
}
