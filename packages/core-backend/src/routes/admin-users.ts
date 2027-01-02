import { actingOrgOf, requireActingOrg } from '../org/acting-org'
import { assertGrantTargets, assertOwnAccounts, GrantTargetOutsideOrgError, hasGroupScope, isInMemberGroup, keepGrantTargets, keepOwnAccounts, ownAccountSql, sendIfGrantTargetOutsideOrg, sendPrincipalNotInOrg } from '../org/grant-target'
import { orgRoleCondition, type RoleAccess } from '../org/role-home-org'
import { PrincipalNotInOrgError } from '../org/principal-refusal'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { orgGroupCondition, orgPeopleCondition, orgRosterCondition } from '../org/org-directory-search'
import { writeNamingRowOrg } from '../org/row-org'
import { activeMemberInOrgSql, isActiveMember, readSessionOrgState } from '../org/org-membership'
import { directoryDepartmentInOrgSql, fenceOrgOf, memberGroupInOrgSql, scopeTemplateInOrgSql } from '../org/object-org'
import { AccountLinkRefusedError } from '../auth/account-link-refusal'
import { assertUsersCanEnableDingTalkGrant, upsertDingTalkGrants } from '../auth/admin-dingtalk-grants'
import { countProofsSent, MAX_CONFIRMATIONS_PER_REQUEST, proofsByUser } from '../auth/login-identity-confirmation'
import { queryAdminAuditFeed } from '../admin/authorization-operation-audit-feed'
import { isUserWithinDelegatedScope } from '../admin/authorization-operation-audience'
import {
  DelegationActivationConflict,
  filterEnabledDelegationNamespaces,
  isDelegatedScopeActivationEnabled,
  readDelegationActivations,
  writeDelegationActivation,
} from '../admin/delegated-scope-activation'
import { readOnlyAuthorizationJwtAuth } from '../auth/jwt-middleware'
import { OperationAdmissionConflict } from '../admin/authorization-operation-snapshot'
import { AuthorizationOperationFenceUnavailable } from '../admin/authorization-operation-fence'
import { commitAuthorizationOperation, getAuthorizationOperation, previewAuthorizationOperation, AuthorizationOperationError } from '../admin/authorization-operation-service'
import { AuthorizationOperationInvalid, parseAuthorizationOperation, parseClientOperationId } from '../admin/authorization-operation-validation'
import { AuthorizationInputContractError } from '../rbac/authorization-input-brand'
import type { Request, Response } from 'express'
import { Router } from 'express'
import * as bcrypt from 'bcryptjs'
import * as crypto from 'crypto'
import { buildOnboardingPacket, getAccessPreset, listAccessPresets } from '../auth/access-presets'
import { readDirectoryWebLogin, webLoginStatus } from '../auth/directory-web-login'
import { getDingTalkRuntimeStatus } from '../auth/dingtalk-oauth'
import {
  guardAdminLegacyGrantSwitch,
  guardAdminLegacyGrantSwitchSet,
  StrictCredentialChainError,
} from '../auth/strict-credential-chain'
import { StrictLoginGrantError } from '../auth/strict-login-grant-store'
import { getDingTalkWorkNotificationRuntimeStatusFromStore } from '../integrations/dingtalk/work-notification-settings'
import {
  INVITE_ACCOUNT_ALREADY_ONBOARDED,
  INVITE_ENDED_BY_MOVE,
  INVITE_RESEND_CONFLICT,
  InviteLedgerIncomplete,
  accountOfOrgSql,
  accountOnboardedSql,
  inviteAccountOnboardedSql,
  namesInviteEndWithin,
  recordInvite,
  type InviteLedgerEntry,
} from '../auth/invite-ledger'
import { isInviteTokenExpired, issueInviteToken } from '../auth/invite-tokens'
import { LOGIN_NAME_RULE_CODE, validateLoginName } from '../auth/login-name-rule'
import { validatePassword } from '../auth/password-policy'
import { getUserSession, listUserSessions, revokeUserSession } from '../auth/session-registry'
import { SESSION_REVOCATION_FAILED_CODE, SESSION_REVOCATION_FAILED_MESSAGE, revokeUserSessions, sessionRevocationFailureMeta, sessionWatermarkOutcome } from '../auth/session-revocation'
import { requestWriteDeadlineAt } from '../auth/user-access-deadline'
import { isUserAccessBusyError, USER_ACCESS_BUSY_HTTP_CODE, USER_ACCESS_BUSY_MESSAGE } from '../auth/user-access-lock'
import { sessionAuditOrg } from '../audit/audit-org'
import { auditReadScope } from '../audit/read-scope'
import { auditLog } from '../audit/audit'
import { authenticate } from '../middleware/auth'
import { transaction, USER_ACCESS_OUTCOME_UNKNOWN_CODE, USER_ACCESS_OUTCOME_UNKNOWN_HTTP_STATUS, USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, UserAccessOutcomeUnknownError } from '../auth/user-access-transaction'
import { query } from '../db/pg'
import { invalidateUserPerms, isAdmin as isRbacAdmin, listUserPermissions } from '../rbac/service'
import { hasLegacyAdminClaim } from '../rbac/platform-admin'
import {
  deriveDelegatedAdminNamespace,
  deriveGrantNamespaces,
  disableNamespaceAdmissionsWithoutRoles,
  isNamespaceAdmissionControlledResource,
  listRoleNamespaces,
  listUserNamespaceAdmissionSnapshots,
  normalizeNamespace,
  roleIdMatchesNamespaces as matchRoleIdToNamespaces,
} from '../rbac/namespace-admission'
import {
  assignUserRoles,
  auditDelegatedAdminScopeCleanup,
  delegatedRoleCodeRefusal,
  reviewDelegatedRoleCodes,
  sendIfRoleAssignmentRefused,
  unassignUserRoles,
  type RoleAssignmentResult,
  type RoleAssignmentScope,
} from '../rbac/role-assignment'
import { getBcryptSaltRounds } from '../security/auth-runtime-config'
import {
  assertPendingUserCannotBeActivatedViaGenericStatusApi,
  PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE,
} from '../auth/user-activation'
import { activatePendingUser, isActivateMode } from '../auth/user-activate'
import type {
  ActivateErrorCode,
  ActivateMode,
  ActivateUserInput,
  ActivateUserResult,
} from '../auth/user-activate'
import {
  applyMobileLoginAliasChangeOrThrow,
  assertAliasCutoverAllowed,
  backfillUserLoginAliases,
  isAuthLoginAliasCutoverEnabled,
  LoginAliasClaimError,
} from '../auth/login-alias-service'
import {
  AccessGraphUserUnavailableError,
  declareUsersForAccessGraphWrite,
  lockUsersForAccessGraphWrite,
  supersedeDeprovisionEvidenceForAccessGraphWrite,
  type LockedAccessGraphUser,
} from '../directory/access-graph-mutex'
import { isDatabaseSchemaError } from '../utils/database-errors'
import { readOrgMembershipHistory } from '../directory/org-membership-history'
import { localMemberProfileEnabled } from '../directory/local-member-profile-flag'
import { openIdReviewEnabled } from '../auth/dingtalk-openid-review'
import { handleOpenIdReview } from './admin-dingtalk-openid-review'
import { isLocalMemberProfileTenant, listLocalProfileDepartments } from '../directory/local-member-profile'
import {
  classifyRecoveryConflict,
  RECOVERY_CONFLICT_HTTP_CODE,
  RECOVERY_CONFLICT_HTTP_MESSAGE,
  RECOVERY_CONFLICT_HTTP_STATUS,
  sendIfRecoveryConflict,
} from '../db/recovery-conflict'
import {
  handleAdminUserBatchCreate,
  handleAdminUserBatchDelete,
  handleAdminUserBatchDisable,
  handleAdminUserBatchUpdate,
} from './admin-user-batch'
import {
  DELEGATED_SCOPE_EXACT_DEPARTMENT_DISABLED,
  describeIncludeChildren,
  isDelegatedScopeExactDepartmentEnabled,
  readIncludeChildrenIntent,
  resolveDelegatedIncludeChildrenWrite,
  type IncludeChildrenIntent,
  type IncludeChildrenSemantics,
} from '../admin/delegated-scope-rollout'
import {
  assertPlatformActorAuthority,
  lockSharedAccessSubjects,
  PlatformActorAuthorityLost,
} from '../admin/platform-actor-authority'
import { isLastSignInPlatformAdmin, lockPlatformAdminInvariant } from '../admin/user-recycle'
import { assignPlatformUserRoleCommand } from '../admin/platform-role-assign-command'
import { unassignPlatformUserRoleCommand } from '../admin/platform-role-unassign-command'
import {
  applyDelegatedScopeTemplateCommand,
  writeDelegatedAdminMemberGroupsCommand,
  writeDelegatedAdminScopeCommand,
} from '../admin/delegated-scope-commands'
import { delegatedScopeTemplateVersion } from '../admin/delegated-scope-template-version'
import { writePlatformNamespaceAdmissionCommand } from '../admin/platform-namespace-admission-command'
import { writePlatformNamespaceAdmissionBulkCommand } from '../admin/platform-namespace-admission-bulk-command'
import {
  DelegationAuthorityRefusal,
  deriveDelegableNamespaces,
  fetchUserRoleIds,
  recheckDelegatedAuthority,
} from '../admin/delegated-authority'
import { writeRoleDelegationNamespaceAdmissionCommand } from '../admin/role-delegation-namespace-admission-command'
import { lockRoleRowForShare, RoleModifiedError, RoleRowMissingError } from '../admin/role-row-contract'
import { syncLegacyAdminProfile } from '../admin/legacy-admin-profile'
import { AuthorizationInputBusyError } from '../rbac/authorization-input-lock'
import {
  AdminUserBirthAdmissionError,
  AttendanceDefaultShiftNotFoundError,
  AttendanceShiftReferenceUnavailableError,
  createAdminUserBirthCommand,
} from '../admin/admin-user-birth-command'
import { visibleUserPredicate } from '../admin/user-visibility'
import { registerAdminUserRecycleRoutes } from './admin-user-recycle'
import { jsonError, jsonOk, listPage, pageOf, parsePagination, type ListPage } from '../util/response'
import { readAttendanceSessionOrgEnforceFlagV1 } from '../attendance/notification-membership'
import { AttendanceW4OperationError } from '../attendance/w4c0-operation-contract'
import { Logger } from '../core/logger'
import { getCorrelationId } from '../context/request-context'
import { isValidCorrelationId } from '../middleware/correlation'
import { activationOrgId } from '../org/org-membership-at-home'

const logger = new Logger('AdminUsersRoutes')

/**
 * #6163 — how a 500 branch of this router answers.
 *
 * The RESPONSE keeps the router's jsonError shape `{ ok: false, error: { code, message } }` with the
 * branch's own error code and a FIXED sentence written here, plus one additional field,
 * `error.correlationId`: the id the correlation middleware gave this request (the same value it
 * returns in the X-Correlation-ID response header and writes on every log line). Once the raw text
 * is gone, that id is the one thing an administrator can hand to support.
 *
 * The LOG gets exactly one line per failed request: a fixed event name, the response's error code,
 * the class name of the caught value, and the correlation id. The caught value itself is never
 * handed to the logger (the repo logger copies `error.message` and `error.stack` into the line when
 * it is given an error object), and nothing read from it but its class name is written anywhere: a
 * crypto, driver or library message can carry a host, a role or a stored value (the demo-server
 * fault behind #6163 put Node's GCM text on /admin/users).
 */
const ADMIN_USERS_FAILURE_EVENT = 'admin-users.server-failure'
const SAFE_ERROR_CLASS = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/

function describeCaughtClass(error: unknown): string {
  try {
    if (error === null) return 'null'
    if (typeof error !== 'object' && typeof error !== 'function') return typeof error
    const name = (error as { constructor?: { name?: unknown } }).constructor?.name
    return typeof name === 'string' && SAFE_ERROR_CLASS.test(name) ? name : 'unknown'
  } catch {
    return 'unreadable'
  }
}

/**
 * The request's correlation id, only when it has the shape the correlation middleware gives it: the
 * value on `req`, else the one in the request context. Anything else (e.g. a raw header another
 * middleware copied onto `req`) is never echoed into a body.
 */
function readFailureCorrelationId(req: Request): string | undefined {
  for (const candidate of [req.correlationId, getCorrelationId()]) {
    if (isValidCorrelationId(candidate)) return candidate
  }
  return undefined
}

class ExpectedUpdatedAtInvalidError extends Error {
  readonly code = 'EXPECTED_UPDATED_AT_INVALID'
  constructor() {
    super('expectedUpdatedAt must be a non-empty ISO 8601 timestamp (omit the field to skip the concurrency check)')
    this.name = 'ExpectedUpdatedAtInvalidError'
  }
}

class AdmissionNamespacesRequestError extends Error {
  constructor(
    readonly code: 'ADMISSION_NAMESPACES_INVALID' | 'NAMESPACE_NOT_SUPPORTED' | 'ADMISSION_NAMESPACE_NOT_DERIVED',
    message: string,
  ) {
    super(message)
    this.name = 'AdmissionNamespacesRequestError'
  }
}

/**
 * The change is committed and its session watermark is not. The answer is not a success: it carries a
 * fixed code, may be retried as it is, lists what took effect and says that existing sessions stand.
 */
function sendSessionRevocationFailed(res: Response, applied: Record<string, boolean>, outcomeUnknown?: boolean): void {
  if (outcomeUnknown) {
    return jsonError(res, USER_ACCESS_OUTCOME_UNKNOWN_HTTP_STATUS, USER_ACCESS_OUTCOME_UNKNOWN_CODE, USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, { retryable: false, applied })
  }
  jsonError(res, 409, SESSION_REVOCATION_FAILED_CODE, SESSION_REVOCATION_FAILED_MESSAGE, { retryable: true, applied, existingSessionsRevoked: false })
}

/** The role a body names is not there; in strict mode one that another organization made is answered alike. */
function sendNamedRoleNotFound(res: Response): void {
  if (isMultiOrgStrict()) return sendPrincipalNotInOrg(res, 'role')
  return jsonError(res, 404, 'ROLE_NOT_FOUND', 'Role not found')
}

function sendAdminUsersServerFailure(
  req: Request,
  res: Response,
  code: string,
  message: string,
  error: unknown,
): void {
  if (error instanceof AccessGraphUserUnavailableError) {
    if (error.code === 'NOT_FOUND') return jsonError(res, 404, 'NOT_FOUND', 'User not found')
    return jsonError(res, 409, 'USER_IN_RECYCLE_BIN', error.message)
  }
  if (sendIfGrantTargetOutsideOrg(res, error, 'path')) return
  if (error instanceof DelegationAuthorityRefusal || error instanceof PlatformActorAuthorityLost) {
    return jsonError(res, 403, error.code, error.message)
  }
  if (error instanceof RoleRowMissingError) return sendNamedRoleNotFound(res)
  // The wait for the account ran out before the transaction took any other lock or wrote anything.
  if (isUserAccessBusyError(error)) {
    return jsonError(res, 409, USER_ACCESS_BUSY_HTTP_CODE, USER_ACCESS_BUSY_MESSAGE, { retryable: true })
  }
  if (error instanceof UserAccessOutcomeUnknownError && /^(POST|PATCH|PUT|DELETE)$/.test(req.method)) {
    return jsonError(res, 503, USER_ACCESS_OUTCOME_UNKNOWN_CODE, USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, { retryable: false })
  }
  const correlationId = readFailureCorrelationId(req)
  try {
    logger.error(
      `${ADMIN_USERS_FAILURE_EVENT} code=${code} errorClass=${describeCaughtClass(error)}`
      + (correlationId ? ` correlationId=${correlationId}` : ''),
    )
  } catch {
    // Logging must never keep the fixed 500 from being sent.
  }
  res.status(500).json({
    ok: false,
    error: correlationId ? { code, message, correlationId } : { code, message },
  })
}

/**
 * PATCH /api/admin/users/:userId/dingtalk-grant can fail AFTER its transaction committed and its
 * audit row was written (the snapshot read that builds the reply comes last), so its 500 must not
 * claim the change failed. The page shows this sentence verbatim in its (Chinese) status banner.
 */
const DINGTALK_GRANT_UNCONFIRMED_MESSAGE = '钉钉扫码登录的更新结果未能确认，请刷新页面后查看当前状态'

type AdminUserProfile = {
  id: string
  email: string | null
  username: string | null
  name: string | null
  mobile: string | null
  employeeNo: string | null
  department: string | null
  position: string | null
  hireDate: string | null
  role: string
  is_active: boolean
  is_admin: boolean
  activationStatus?: string
  localPasswordSet?: boolean
  last_login_at: string | null
  created_at: string
  updated_at?: string
}

type AdminRoleCatalogRow = {
  id: string
  name: string
  permissions: string[] | null
  member_count: number | string
  /** Optimistic-concurrency token for PUT /api/roles/:id (`expectedUpdatedAt`). */
  updated_at: string | Date | null
}

type AdminAuditLogRow = {
  id: number | null
  created_at: string
  event_type: string
  event_category: string
  event_severity: string
  action: string
  resource_type: string | null
  resource_id: string | null
  actor_id: string | null
  source: string
  source_id: string
  user_id: number | null
  user_name: string | null
  user_email: string | null
  action_details: Record<string, unknown> | null
  error_code: string | null
}

type AdminSessionRevocationRow = {
  user_id: string
  revoked_after: string
  updated_at: string
  updated_by: string | null
  reason: string | null
  user_email: string | null
  user_name: string | null
  updated_by_email: string | null
  updated_by_name: string | null
}

type AdminInviteLedgerRow = {
  id: string
  user_id: string
  email: string
  preset_id: string | null
  product_mode: 'platform' | 'attendance' | 'plm-workbench'
  role_id: string | null
  invited_by: string | null
  invite_token: string
  status: 'pending' | 'accepted' | 'revoked' | 'expired'
  accepted_at: string | null
  consumed_by: string | null
  last_sent_at: string
  created_at: string
  updated_at: string
  user_name: string | null
  invited_by_email: string | null
  invited_by_name: string | null
  /** Read only where a resend is decided: the invited account has completed its first sign-in. */
  account_onboarded?: boolean | null
}

type AdminDingTalkGrantRow = {
  user_id?: string
  enabled: boolean
  granted_by: string | null
  granted_by_name?: string | null
  granted_by_email?: string | null
  created_at: string
  updated_at: string
}

type AdminDingTalkIdentityRow = {
  local_user_id?: string
  corp_id: string | null
  provider_union_id: string | null
  provider_open_id: string | null
  last_login_at: string | null
  created_at: string
  updated_at: string
}

type AdminUserListSignals = {
  dingtalkLoginEnabled: boolean
  dingtalkGrantUpdatedAt: string | null
  dingtalkGrantUpdatedBy: string | null
  directoryLinked: boolean
  dingtalkIdentityExists: boolean
  dingtalkHasUnionId: boolean
  dingtalkHasOpenId: boolean
  dingtalkOpenIdMissing: boolean
  dingtalkCorpId: string | null
  lastDirectorySyncAt: string | null
}

type DirectoryMembershipRow = {
  integration_id: string
  integration_name: string
  provider: string
  corp_id: string | null
  directory_account_id: string
  external_user_id: string
  account_name: string
  account_email: string | null
  account_mobile: string | null
  account_is_active: boolean
  account_updated_at: string
  link_status: string
  match_strategy: string | null
  reviewed_by: string | null
  review_note: string | null
  link_updated_at: string
  department_paths: string[] | null
}

type DelegatedRoleCatalogRow = {
  id: string
  name: string
  permissions: string[] | null
  updated_at?: string | Date | null
}

type DelegatedScopeAssignmentRow = {
  id: string
  admin_user_id: string
  namespace: string
  directory_department_id: string
  include_children?: boolean | null
  created_by: string | null
  created_at: string
  updated_at: string
  integration_id: string
  integration_name: string
  provider: string
  corp_id: string | null
  external_department_id: string
  department_name: string
  department_full_path: string | null
  department_is_active: boolean
}

type DelegatedDepartmentCatalogRow = {
  directory_department_id: string
  integration_id: string
  integration_name: string
  provider: string
  corp_id: string | null
  external_department_id: string
  department_name: string
  department_full_path: string | null
  department_is_active: boolean
}

type DelegatedScopeTemplateRow = {
  id: string
  name: string
  description: string | null
  created_by: string | null
  updated_by: string | null
  created_at: string
  updated_at: string
  department_count: number | string
  member_group_count: number | string
}

type DelegatedScopeTemplateDepartmentRow = {
  template_id: string
  directory_department_id: string
  include_children?: boolean | null
  integration_id: string
  integration_name: string
  provider: string
  corp_id: string | null
  external_department_id: string
  department_name: string
  department_full_path: string | null
  department_is_active: boolean
}

type PlatformMemberGroupRow = {
  id: string
  name: string
  description: string | null
  created_by: string | null
  updated_by: string | null
  created_at: string
  updated_at: string
  member_count: number | string
}

type PlatformMemberGroupMemberRow = {
  group_id: string
  user_id: string
  email: string
  name: string | null
  role: string
  is_active: boolean
  is_admin: boolean
}

type DelegatedGroupAssignmentRow = {
  id: string
  admin_user_id: string
  namespace: string
  group_id: string
  created_by: string | null
  created_at: string
  updated_at: string
  group_name: string
  group_description: string | null
  member_count: number | string
}

type DelegatedScopeTemplateMemberGroupRow = {
  template_id: string
  group_id: string
  group_name: string
  group_description: string | null
  member_count: number | string
}

type AuditRangeBoundaryMode = 'start' | 'end'

type CreateUserRequestBody = {
  onboardingMode?: 'create' | 'invite'
  email?: string
  username?: string
  mobile?: string
  employeeNo?: string
  department?: string
  position?: string
  hireDate?: string
  orgId?: string
  /**
   * W4-PRE-1b item D: independent explicit org-admission param. Unlike `orgId` above (consumed
   * only by `resolveAttendanceOnboardingOrgId`'s group/shift-derivation fallback chain), this
   * one alone is sufficient to onboard `user_orgs` membership with NO attendanceGroupId/
   * defaultShiftId required — see the resolution block below.
   */
  attendanceOrgId?: string
  attendanceGroupId?: string
  defaultShiftId?: string
  defaultShiftStartDate?: string
  name?: string
  password?: string
  role?: string
  roleId?: string
  presetId?: string
  isActive?: boolean
  /**
   * Namespaces to enable on create. Omitted or empty enables nothing.
   * Attendance is still persisted disabled, because a missing row bootstraps
   * on login. Each listed value must be supported and derived from the
   * selected role and preset.
   */
  admissionNamespaces?: unknown
}

const ADMIN_AUDIT_RESOURCE_TYPES = ['user', 'user-role', 'user-auth-grant', 'user-namespace-admission', 'user-password', 'user-session', 'user-invite', 'role', 'permission', 'permission-template', 'delegated-admin-scope', 'delegated-admin-scope-template', 'platform-member-group', 'delegated-admin-group-scope', 'organization', 'organization-registry'] as const
const DINGTALK_PROVIDER = 'dingtalk'
const PLATFORM_ADMIN_ROLE_ID = 'admin'
const DEFAULT_ATTENDANCE_ORG_ID = 'default'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
/**
 * Attendance role ids, derived from the exported access-preset table.
 *
 * Deriving keeps this set and the preset table as one registry: an attendance preset added to
 * the table is in this set on the same commit, with nothing to update by hand. It is also why
 * the boundary in `rbac/role-assignment.ts` constrains by namespace derivation rather than by a
 * set like this one — the boundary must admit every attendance role id, present and future,
 * without depending on any registry staying in step.
 *
 * Cross-checked against the router's own template registry by
 * `tests/unit/role-assignment-boundary.test.ts`.
 */
export const ATTENDANCE_ROLE_IDS = new Set(
  listAccessPresets()
    .filter((preset) => preset.productMode === 'attendance' && Boolean(preset.roleId))
    .map((preset) => String(preset.roleId)),
)
const ADMIN_USER_LIST_SORTS: Record<string, string> = {
  name: 'name',
  role: 'role',
  status: 'is_active',
  lastLogin: 'last_login_at',
}

function adminUserListOrder(sort: string, dir: string): string {
  const column = ADMIN_USER_LIST_SORTS[sort]
  if (!column) return 'created_at DESC, id ASC'
  return `${column} ${dir === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, id ASC`
}

function adminUserListFilterSql(listFilter: string): string {
  switch (listFilter) {
    case 'account-disabled':
      return 'is_active IS NOT TRUE'
    case 'platform-admin':
      return '(COALESCE(is_admin, FALSE) IS TRUE OR role = \'admin\')'
    case 'dingtalk-disabled':
      return `NOT EXISTS (
        SELECT 1 FROM user_external_auth_grants g
        WHERE g.provider = 'dingtalk' AND g.local_user_id = users.id AND g.enabled IS TRUE
      )`
    case 'directory-unlinked':
      return `NOT EXISTS (
        SELECT 1 FROM directory_account_links l
        WHERE l.local_user_id = users.id AND l.link_status = 'linked'
      )`
    case 'dingtalk-openid-missing':
      return `EXISTS (
        SELECT 1 FROM (
          SELECT i.corp_id, i.provider_open_id
          FROM user_external_identities i
          WHERE i.provider = 'dingtalk' AND i.local_user_id = users.id
          ORDER BY i.updated_at DESC
          LIMIT 1
        ) latest
        WHERE latest.corp_id IS NOT NULL AND btrim(latest.corp_id) <> ''
          AND (latest.provider_open_id IS NULL OR btrim(latest.provider_open_id) = '')
      )`
    default:
      return ''
  }
}

const ADMIN_USER_PROFILE_SELECT = `
  id,
  email,
  username,
  name,
  mobile,
  employee_no AS "employeeNo",
  department,
  position,
  to_char(hire_date, 'YYYY-MM-DD') AS "hireDate",
  role,
  is_active,
  is_admin,
  COALESCE(activation_status, 'activated') AS "activationStatus",
  COALESCE(local_password_set, TRUE) AS "localPasswordSet",
  last_login_at,
  created_at,
  updated_at
`

const ADMIN_USER_LIST_SELECT = `
  ${ADMIN_USER_PROFILE_SELECT},
  COALESCE((
    SELECT array_agg(ur.role_id ORDER BY ur.role_id)
    FROM user_roles ur
    WHERE ur.user_id = users.id
  ), ARRAY[]::text[]) AS "roleIds"
`

// P23: exact-anchor recovery holds a per-subject advisory lease across the eight
// recovery-authority tables (users, user_roles, user_permissions, role_permissions,
// field_permissions, record_permissions, spreadsheet_permissions,
// platform_member_group_members) while it stabilizes permissions. A write against one of
// those tables that lands under a held lease fails fast with Postgres SQLSTATE 40001 and
// message RECOVERY_AUTHORITY_BUSY_MARKER (see recovery-authorization-stability.ts). That is
// a transient, retryable condition — the multitable permission routes in univer-meta.ts
// already map it to 409 RECOVERY_AUTHORITY_BUSY. This helper gives the platform admin routes
// in this file the same mapping instead of letting it fall through to an unclassified 500.
// Reuses the SAME discriminator (isRecoveryAuthorityBusyError) and error code
// (RECOVERY_AUTHORITY_BUSY) as univer-meta.ts — no new marker/constant is introduced.
// Body is values-free: fixed code/message/retryable flag, no user- or request-derived data.
// O2-S2: now delegates to the ONE shared classifier/adapter (db/recovery-conflict.ts).
// Status/code/message/details are byte-identical to the previous inline body; the
// discriminator is additive-only (it also recognises the named retryable service errors
// of the same family — RecoveryConflictError / UserRoleAssignmentRecoveryBusyError).
function sendIfRecoveryAuthorityBusy(res: Response, error: unknown): boolean {
  return sendIfRecoveryConflict(res, error)
}

function getRequestUserId(req: Request): string {
  const raw = req.user as Record<string, unknown> | undefined
  const userId = raw?.id ?? raw?.userId ?? raw?.sub
  return typeof userId === 'string' ? userId.trim() : ''
}

// Exported IN PLACE (the sibling `requireOrgMemberAccess` is itself a local function in
// routes/api-tokens.ts) so the attendance-admin redelivery route can reuse the SAME
// platform-admin check rather than reimplementing it. Two drifting admin checks would be an auth
// bug. Behavior and the ~20 existing in-file call sites are unchanged. Contract: returns the
// userId on success, or null AFTER already writing the 401/403 response — callers MUST return
// early on null.
export async function ensurePlatformAdmin(req: Request, res: Response): Promise<string | null> {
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

async function fetchUserProfile(userId: string, orgId?: string): Promise<AdminUserProfile | null> {
  const params: unknown[] = [userId]
  const roster = orgId ? orgRosterCondition({ authenticatedTenantId: orgId }, 'users.id', params) : ''
  const result = await query<AdminUserProfile>(
    `SELECT ${ADMIN_USER_PROFILE_SELECT}
     FROM users
     WHERE id = $1 AND ${visibleUserPredicate()}${roster}`,
    params,
  )
  return result.rows[0] ?? null
}

function requireWritableTarget(
  locked: Map<string, LockedAccessGraphUser>,
  targetId: string,
): LockedAccessGraphUser {
  const target = locked.get(targetId)
  if (!target) throw new AccessGraphUserUnavailableError('NOT_FOUND')
  if (target.deletedAt || target.purgedAt) throw new AccessGraphUserUnavailableError('USER_IN_RECYCLE_BIN')
  return target
}


const STRICT_ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

/**
 * Optional concurrency token. Only an absent or undefined field skips the
 * compare and keeps the no-token FOR SHARE statement. A present value must be
 * a non-empty ISO timestamp string; null and '' are malformed. A supplied
 * token compared with a null stored timestamp is a mismatch.
 */
function readOptionalExpectedUpdatedAt(body: unknown): number | null {
  if (!body || typeof body !== 'object') return null
  if (!Object.prototype.hasOwnProperty.call(body, 'expectedUpdatedAt')) return null
  const raw = (body as { expectedUpdatedAt?: unknown }).expectedUpdatedAt
  if (raw === undefined) return null
  if (typeof raw !== 'string') throw new ExpectedUpdatedAtInvalidError()
  const trimmed = raw.trim()
  if (!trimmed || !STRICT_ISO_TIMESTAMP.test(trimmed)) throw new ExpectedUpdatedAtInvalidError()
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) throw new ExpectedUpdatedAtInvalidError()
  return parsed
}

type TemplateStatementClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>
}

function storedIncludeChildren(value: unknown): boolean | null {
  if (value === true || value === false) return value
  return null
}

function exactDepartmentDisabled(res: Response) {
  return jsonError(
    res,
    403,
    DELEGATED_SCOPE_EXACT_DEPARTMENT_DISABLED,
    'Exact department scope is disabled',
  )
}

function includeChildrenAuditFields(stored: boolean | null): {
  includeChildrenSemantics: IncludeChildrenSemantics
  includeChildren?: boolean
} {
  const includeChildrenSemantics = describeIncludeChildren(stored)
  if (stored === null) return { includeChildrenSemantics }
  return { includeChildrenSemantics, includeChildren: stored }
}

/**
 * Parent-row lock shared by template department edits, member-group edits, and apply.
 * Call it only after any access-subject locks. It waits, then the caller re-reads.
 * It does not compare updated_at, so it serializes edits without lost-update detection.
 */
async function lockDelegatedScopeTemplate(client: TemplateStatementClient, templateId: string, orgId: string | undefined): Promise<boolean> {
  const locked = await client.query(
    `SELECT id
     FROM delegated_role_scope_templates
     WHERE id = $1
     FOR UPDATE`,
    [templateId],
  )
  if (!locked.rows.length) return false
  if (!orgId) return true
  const local = await client.query(`SELECT 1 WHERE ${scopeTemplateInOrgSql('$1', '$2')}`, [templateId, orgId])
  return local.rows.length > 0
}

async function readStoredTemplateIncludeChildren(
  client: TemplateStatementClient,
  templateId: string,
  directoryDepartmentId: string,
): Promise<boolean | null> {
  const current = await client.query(
    `SELECT include_children
     FROM delegated_role_scope_template_departments
     WHERE template_id = $1
       AND directory_department_id = $2`,
    [templateId, directoryDepartmentId],
  )
  if (!current.rows.length) return null
  return storedIncludeChildren(current.rows[0]?.include_children)
}

function refuseExplicitExactDepartment(res: Response, action: string, intent: IncludeChildrenIntent): boolean {
  if (action !== 'assign' || intent.kind !== 'explicit' || intent.value !== false) return false
  if (isDelegatedScopeExactDepartmentEnabled()) return false
  exactDepartmentDisabled(res)
  return true
}


async function fetchRoleCatalog(req: Request) {
  const params: unknown[] = []
  const result = await query<AdminRoleCatalogRow>(
    `SELECT
        r.id,
        r.name,
        r.updated_at,
        COALESCE(array_remove(array_agg(DISTINCT rp.permission_code), NULL), ARRAY[]::text[]) AS permissions,
        COUNT(DISTINCT ur.user_id)::int AS member_count
     FROM roles r
     LEFT JOIN role_permissions rp ON rp.role_id = r.id
     LEFT JOIN user_roles ur ON ur.role_id = r.id${orgRosterCondition(req, 'ur.user_id', params)}
     GROUP BY r.id, r.name, r.updated_at
     ORDER BY r.id ASC`,
    params.length ? params : undefined,
  )

  return result.rows.map((row) => {
    const permissions = Array.isArray(row.permissions) ? row.permissions.filter(Boolean) : []
    return {
      id: row.id,
      name: row.name,
      permissions,
      admissionNamespaces: deriveGrantNamespaces({ roleId: row.id, permissionCodes: permissions }),
      memberCount: Number(row.member_count || 0),
      // Additive field: the role editor echoes it back as `expectedUpdatedAt` so a stale tab
      // cannot silently replay a grid that has since been revoked (routes/roles.ts).
      updatedAt: row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : (row.updated_at ?? null),
    }
  })
}

type LiveAccountAuthority = {
  found: boolean
  operable: boolean
  role: string | null
}

/**
 * Read-only account facts for capability display.
 * Predicates match assertPlatformActorAuthority: the row exists, is active,
 * activation_status is 'activated', and neither deleted_at nor purged_at is set.
 * This SELECT does not lock the row and is not a write authorization.
 */
async function readLiveAccountAuthority(userId: string): Promise<LiveAccountAuthority> {
  const result = await query<{
    role: string | null
    is_active: boolean | null
    activation_status: string | null
    deleted_at: string | null
    purged_at: string | null
  }>(
    `SELECT role,
            COALESCE(is_active, TRUE) AS is_active,
            activation_status,
            (to_jsonb(users) ->> 'deleted_at') AS deleted_at,
            (to_jsonb(users) ->> 'purged_at') AS purged_at
       FROM users
      WHERE id = $1::text`,
    [userId],
  )
  const row = result.rows[0]
  if (!row) return { found: false, operable: false, role: null }
  const deleted = row.deleted_at != null && String(row.deleted_at).length > 0
  const purged = row.purged_at != null && String(row.purged_at).length > 0
  const operable = !deleted && !purged && row.is_active === true && row.activation_status === 'activated'
  return {
    found: true,
    operable,
    role: row.role == null ? null : String(row.role),
  }
}

function parseExplicitAdmissionNamespaces(value: unknown): string[] | AdmissionNamespacesRequestError {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    return new AdmissionNamespacesRequestError(
      'ADMISSION_NAMESPACES_INVALID',
      'admissionNamespaces must be an array of namespace strings',
    )
  }
  const namespaces: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      return new AdmissionNamespacesRequestError(
        'ADMISSION_NAMESPACES_INVALID',
        'admissionNamespaces must be an array of namespace strings',
      )
    }
    const namespace = normalizeNamespace(item)
    if (!namespace) {
      return new AdmissionNamespacesRequestError(
        'ADMISSION_NAMESPACES_INVALID',
        'admissionNamespaces must be an array of namespace strings',
      )
    }
    if (!namespaces.includes(namespace)) namespaces.push(namespace)
  }
  return namespaces.sort()
}

type RoleAssignmentView = { roleId: string; source: 'manual' | 'creation' | 'unknown' }
async function fetchUserRoleAssignments(userId: string): Promise<RoleAssignmentView[]> {
  const result = await query<{ role_id: string; assignment_source: string | null }>(
    'SELECT role_id, assignment_source FROM user_roles WHERE user_id = $1 ORDER BY role_id ASC', [userId],
  )
  return result.rows.filter(row => typeof row.role_id === 'string' && row.role_id.length > 0).map(row => ({
    roleId: row.role_id,
    source: row.assignment_source === 'manual' || row.assignment_source === 'creation' ? row.assignment_source : 'unknown',
  }))
}

async function fetchUserAccessSnapshot(userId: string, orgId?: string) {
  const profile = await fetchUserProfile(userId, orgId)
  if (!profile) return null

  const [roleAssignments, permissions, isAdmin] = await Promise.all([
    fetchUserRoleAssignments(userId),
    listUserPermissions(userId),
    isRbacAdmin(userId),
  ])

  return {
    user: profile,
    roles: roleAssignments.map(assignment => assignment.roleId),
    roleAssignments,
    permissions,
    isAdmin,
  }
}

function generateTemporaryPassword(): string {
  return `Tmp-${crypto.randomBytes(8).toString('base64url')}9A`
}

function sanitizeEmail(email: string): string {
  return email.trim().toLowerCase().slice(0, 255)
}

function sanitizeName(name: string): string {
  return name.trim().replace(/[<>'"&;]/g, '').slice(0, 100)
}

function sanitizeMobile(mobile: string): string | null {
  const value = mobile.trim().replace(/\s+/g, '')
  if (!value) return null
  return value.slice(0, 32)
}

function sanitizeUsername(username: string): string | null {
  const value = username.trim().toLowerCase()
  if (!value) return null
  return value.slice(0, 64)
}

function sanitizeOptionalProfileText(value: string, maxLength: number): string | null {
  const normalized = value.trim().replace(/[<>'"&;]/g, '')
  if (!normalized) return null
  return normalized.slice(0, maxLength)
}

function sanitizeHireDate(value: string): string | null | undefined {
  const normalized = value.trim()
  if (!normalized) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return undefined
  const parsed = new Date(`${normalized}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== normalized) return undefined
  return normalized
}

function sanitizeOptionalUuid(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  if (!normalized) return null
  return UUID_PATTERN.test(normalized) ? normalized : undefined
}

/**
 * W4-PRE-1b item D. `org_id` is a free-form TEXT identifier across this codebase (no formal
 * `organizations` table, no UUID shape requirement — `'default'` itself is not a UUID), so this
 * mirrors `sanitizeOptionalUuid`'s ABSENT/INVALID split without the UUID regex: absent (undefined/
 * null/blank-after-trim) → `null`, wrong TYPE → `undefined` (400). Length-capped as basic input
 * hygiene only, matching the other free-text sanitizers in this file.
 */
function sanitizeOptionalOrgId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  if (!normalized) return null
  return normalized.slice(0, 200)
}

function resolveAttendanceOnboardingOrgId(req: Request): string {
  const user = req.user as Record<string, unknown> | undefined
  const headerOrg = req.headers['x-org-id']
  const header = Array.isArray(headerOrg) ? headerOrg[0] : headerOrg
  const body = req.body as Record<string, unknown> | undefined
  const raw = body?.orgId ?? req.query?.orgId ?? user?.orgId ?? user?.workspaceId ?? header
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim()
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  return DEFAULT_ATTENDANCE_ORG_ID
}

function todayUtcDate(): string {
  return new Date().toISOString().slice(0, 10)
}

// #6259: the login-name rule (regex + English message) lives in auth/login-name-rule.ts, shared
// with the DingTalk directory admission writer; do not inline a copy here.
function validateUsername(username: string | null): string | null {
  return validateLoginName(username)
}

function resolveUserAccountLabel(options: {
  email?: string | null
  username?: string | null
  mobile?: string | null
  userId?: string | null
}): string {
  return options.email || options.username || options.mobile || options.userId || '由管理员单独告知'
}

function parseAuditRangeBoundary(value: unknown, mode: AuditRangeBoundaryMode): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null

  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? `${trimmed}${mode === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z'}`
    : trimmed

  const timestamp = Date.parse(normalized)
  if (Number.isNaN(timestamp)) return null
  return new Date(timestamp).toISOString()
}

function normalizeInviteLedgerRow(row: AdminInviteLedgerRow): AdminInviteLedgerRow {
  if (row.status === 'pending' && isInviteTokenExpired(row.invite_token)) {
    return {
      ...row,
      status: 'expired',
    }
  }
  return row
}

/** A ledger entry in the shape the invite page reads. */
function inviteLedgerRowOf(made: InviteLedgerEntry): AdminInviteLedgerRow {
  return {
    id: made.id,
    user_id: made.userId,
    email: made.email,
    preset_id: made.presetId,
    product_mode: made.productMode,
    role_id: made.roleId,
    invited_by: made.invitedBy,
    invite_token: made.inviteToken,
    status: made.status,
    accepted_at: made.acceptedAt,
    consumed_by: made.consumedBy,
    last_sent_at: made.lastSentAt,
    created_at: made.createdAt,
    updated_at: made.updatedAt,
    user_name: null,
    invited_by_email: null,
    invited_by_name: null,
  }
}

/** Why a new invitation is not sent, decided before anything is written: status, code and sentence. */
const INVITE_SEND_REFUSALS = {
  unknown: [404, 'NOT_FOUND', 'User not found'],
  otherOrg: [409, 'INVITE_ACCOUNT_OF_OTHER_ORG', 'This account belongs to another organization'],
  onboarded: [409, INVITE_ACCOUNT_ALREADY_ONBOARDED, 'This account has already been set up; an invite cannot be sent'],
  noEmail: [400, 'INVITE_EMAIL_REQUIRED', 'An invitation requires an email address'],
  sender: [403, 'FORBIDDEN', 'Admin access required'],
  recycled: [409, 'USER_IN_RECYCLE_BIN', 'This account is in the recycle bin; restore it first'],
  inactive: [409, 'INVITE_ACCOUNT_NOT_ACTIVE', 'This account is not active; activate or enable it first'],
} as const

type InviteSent =
  | { refused: keyof typeof INVITE_SEND_REFUSALS }
  | { invite: AdminInviteLedgerRow; inviteToken: string }

/** The new row was not written: thrown so that the revoke before it is rolled back. */
class InviteNotRecorded extends Error {}

function isDatabaseUniqueConstraintError(error: unknown): boolean {
  const dbError = error as { code?: string, message?: string }
  if (dbError?.code === '23505') return true
  if (typeof dbError?.message === 'string') {
    const message = dbError.message.toLowerCase()
    return message.includes('duplicate key') || message.includes('unique constraint')
  }
  return false
}

async function fetchDingTalkAccessSnapshot(userId: string, orgId?: string) {
  const [grantResult, identityResult, linkedDirectoryResult] = await Promise.all([
    query<AdminDingTalkGrantRow>(
      `SELECT enabled, granted_by, created_at, updated_at
       FROM user_external_auth_grants
       WHERE provider = $1 AND local_user_id = $2
       LIMIT 1`,
      [DINGTALK_PROVIDER, userId],
    ),
    query<AdminDingTalkIdentityRow>(
      `SELECT corp_id, provider_union_id, provider_open_id, last_login_at, created_at, updated_at
       FROM user_external_identities
       WHERE provider = $1 AND local_user_id = $2
       ORDER BY updated_at DESC
       LIMIT 1`,
      [DINGTALK_PROVIDER, userId],
    ),
    query<{ linked_count: number | string }>(
      `SELECT COUNT(*)::int AS linked_count
       FROM directory_account_links l
       JOIN directory_accounts a ON a.id = l.directory_account_id
       WHERE l.local_user_id = $1
         AND l.link_status = 'linked'
         AND a.provider = $2`,
      [userId, DINGTALK_PROVIDER],
    ),
  ])

  const grant = grantResult.rows[0] ?? null
  const identity = identityResult.rows[0] ?? null
  const runtime = webLoginStatus(getDingTalkRuntimeStatus(), await readDirectoryWebLogin())
  const workNotification = orgId
    ? await getDingTalkWorkNotificationRuntimeStatusFromStore(undefined, orgId)
    : await getDingTalkWorkNotificationRuntimeStatusFromStore()
  const linkedCount = Number(linkedDirectoryResult.rows[0]?.linked_count || 0)

  return {
    provider: DINGTALK_PROVIDER,
    requireGrant: runtime.requireGrant,
    autoLinkEmail: runtime.autoLinkEmail,
    autoProvision: runtime.autoProvision,
    server: runtime,
    workNotification,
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
      unionId: identity?.provider_union_id ?? null,
      openId: identity?.provider_open_id ?? null,
      hasUnionId: Boolean(identity?.provider_union_id),
      hasOpenId: Boolean(identity?.provider_open_id),
      lastLoginAt: identity?.last_login_at ?? null,
      createdAt: identity?.created_at ?? null,
      updatedAt: identity?.updated_at ?? null,
    },
  }
}

async function fetchAdminUserListSignals(userIds: string[]): Promise<Map<string, AdminUserListSignals>> {
  const signalMap = new Map<string, AdminUserListSignals>()
  if (userIds.length === 0) return signalMap

  const [grantResult, directoryResult, identityResult] = await Promise.all([
    query<Required<Pick<AdminDingTalkGrantRow, 'user_id' | 'enabled' | 'granted_by' | 'created_at' | 'updated_at'>> & {
      granted_by_name: string | null
      granted_by_email: string | null
    }>(
      `SELECT
          g.local_user_id AS user_id,
          g.enabled,
          g.granted_by,
          g.created_at,
          g.updated_at,
          u.name AS granted_by_name,
          u.email AS granted_by_email
       FROM user_external_auth_grants g
       LEFT JOIN users u ON u.id = g.granted_by
       WHERE provider = $1
         AND local_user_id = ANY($2::text[])`,
      [DINGTALK_PROVIDER, userIds],
    ),
    query<{ user_id: string, last_directory_sync_at: string | null }>(
      `SELECT
          l.local_user_id AS user_id,
          MAX(a.updated_at) AS last_directory_sync_at
       FROM directory_account_links l
       JOIN directory_accounts a ON a.id = l.directory_account_id
       WHERE l.link_status = 'linked'
         AND l.local_user_id = ANY($1::text[])
       GROUP BY l.local_user_id`,
      [userIds],
    ),
    query<Required<Pick<AdminDingTalkIdentityRow, 'local_user_id' | 'corp_id' | 'provider_union_id' | 'provider_open_id'>> & {
      last_login_at: string | null
      created_at: string
      updated_at: string
    }>(
      `SELECT DISTINCT ON (local_user_id)
          local_user_id,
          corp_id,
          provider_union_id,
          provider_open_id,
          last_login_at,
          created_at,
          updated_at
       FROM user_external_identities
       WHERE provider = $1
         AND local_user_id = ANY($2::text[])
       ORDER BY local_user_id, updated_at DESC`,
      [DINGTALK_PROVIDER, userIds],
    ),
  ])

  const grantMap = new Map(grantResult.rows.map((row) => [row.user_id, row]))
  const directoryMap = new Map(directoryResult.rows.map((row) => [row.user_id, row.last_directory_sync_at ?? null]))
  const identityMap = new Map(identityResult.rows.map((row) => [row.local_user_id, row]))

  for (const userId of userIds) {
    const grant = grantMap.get(userId)
    const identity = identityMap.get(userId)
    const hasUnionId = Boolean(identity?.provider_union_id)
    const hasOpenId = Boolean(identity?.provider_open_id)
    const corpId = identity?.corp_id ?? null
    signalMap.set(userId, {
      dingtalkLoginEnabled: grant?.enabled === true,
      dingtalkGrantUpdatedAt: grant?.updated_at ?? null,
      dingtalkGrantUpdatedBy: grant?.granted_by_name ?? grant?.granted_by_email ?? grant?.granted_by ?? null,
      directoryLinked: directoryMap.has(userId),
      dingtalkIdentityExists: Boolean(identity),
      dingtalkHasUnionId: hasUnionId,
      dingtalkHasOpenId: hasOpenId,
      dingtalkOpenIdMissing: Boolean(identity && corpId && !hasOpenId),
      dingtalkCorpId: corpId,
      lastDirectorySyncAt: directoryMap.get(userId) ?? null,
    })
  }

  return signalMap
}

async function fetchAdminUserListMeta(req: Request, q: string): Promise<{
  roleOptions: string[]
  summary: {
    total: number
    accountEnabled: number
    dingtalkEnabled: number
    directoryLinked: number
    dingtalkOpenIdMissing: number
    dingtalkOpenIdGoverned: number
    dingtalkOpenIdPending: number
  }
}> {
  const term = q ? `%${q}%` : ''
  const where = q
    ? `WHERE u.deleted_at IS NULL AND (COALESCE(u.email, '') ILIKE $1 OR COALESCE(u.username, '') ILIKE $1 OR u.name ILIKE $1 OR COALESCE(u.mobile, '') ILIKE $1 OR COALESCE(u.employee_no, '') ILIKE $1 OR COALESCE(u.department, '') ILIKE $1 OR u.id ILIKE $1)`
    : 'WHERE u.deleted_at IS NULL'
  const roleWhere = q
    ? `WHERE deleted_at IS NULL AND (COALESCE(email, '') ILIKE $1 OR COALESCE(username, '') ILIKE $1 OR name ILIKE $1 OR COALESCE(mobile, '') ILIKE $1 OR COALESCE(employee_no, '') ILIKE $1 OR COALESCE(department, '') ILIKE $1 OR id ILIKE $1)`
    : 'WHERE deleted_at IS NULL'
  const params: unknown[] = q ? [term] : []
  const roleParams = [...params]
  const [roles, counts] = await Promise.all([
    query<{ role: string }>(
      `SELECT role
       FROM users
       ${roleWhere}${orgRosterCondition(req, 'users.id', roleParams)}
         AND role IS NOT NULL
         AND btrim(role) <> ''
       GROUP BY role
       ORDER BY role ASC`,
      roleParams.length ? roleParams : undefined,
    ),
    query<{
      total: number
      account_enabled: number
      dingtalk_enabled: number
      directory_linked: number
      openid_missing: number
      openid_governed: number
      openid_pending: number
    }>(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE u.is_active IS TRUE)::int AS account_enabled,
         COUNT(*) FILTER (WHERE g.enabled IS TRUE)::int AS dingtalk_enabled,
         COUNT(*) FILTER (WHERE linked.local_user_id IS NOT NULL)::int AS directory_linked,
         COUNT(*) FILTER (WHERE ident.missing IS TRUE)::int AS openid_missing,
         COUNT(*) FILTER (
           WHERE ident.missing IS TRUE
             AND g.enabled IS NOT TRUE
             AND g.updated_at >= date_trunc('day', NOW()) - INTERVAL '6 days'
         )::int AS openid_governed,
         COUNT(*) FILTER (WHERE ident.missing IS TRUE AND g.enabled IS TRUE)::int AS openid_pending
       FROM users u
       LEFT JOIN user_external_auth_grants g
         ON g.local_user_id = u.id AND g.provider = 'dingtalk'
       LEFT JOIN LATERAL (
         SELECT link.local_user_id
         FROM directory_account_links link
         WHERE link.local_user_id = u.id AND link.link_status = 'linked'
         LIMIT 1
       ) linked ON TRUE
       LEFT JOIN LATERAL (
         SELECT (
           i.corp_id IS NOT NULL AND btrim(i.corp_id) <> ''
           AND (i.provider_open_id IS NULL OR btrim(i.provider_open_id) = '')
         ) AS missing
         FROM user_external_identities i
         WHERE i.provider = 'dingtalk' AND i.local_user_id = u.id
         ORDER BY i.updated_at DESC
         LIMIT 1
       ) ident ON TRUE
       ${where}${orgRosterCondition(req, 'u.id', params)}`,
      params.length ? params : undefined,
    ),
  ])
  const row = counts.rows[0]
  return {
    roleOptions: roles.rows.map((item) => item.role).filter(Boolean),
    summary: {
      total: row?.total ?? 0,
      accountEnabled: row?.account_enabled ?? 0,
      dingtalkEnabled: row?.dingtalk_enabled ?? 0,
      directoryLinked: row?.directory_linked ?? 0,
      dingtalkOpenIdMissing: row?.openid_missing ?? 0,
      dingtalkOpenIdGoverned: row?.openid_governed ?? 0,
      dingtalkOpenIdPending: row?.openid_pending ?? 0,
    },
  }
}

function normalizeUserIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const unique = new Set<string>()
  for (const candidate of value) {
    const userId = typeof candidate === 'string' ? candidate.trim() : ''
    if (userId) unique.add(userId)
  }
  return Array.from(unique)
}

function roleIdMatchesNamespaces(roleId: string, namespaces: string[]): boolean {
  return matchRoleIdToNamespaces(roleId, namespaces)
}

/**
 * Owner ruling 2026-10-10 「只有平台管理员能任命 *_admin」: a role whose id derives a
 * delegated-admin namespace makes its holders delegated admins of that namespace, so only a
 * platform administrator may assign or revoke it — for EVERY namespace, not one product's.
 *
 * Deliberately `deriveDelegatedAdminNamespace` itself, the predicate `deriveDelegableNamespaces`
 * (and so `ensureRoleDelegationAdmin`) uses to GRANT delegated-admin identity: the refusal and
 * the identity it protects are measured by one function, so a role id cannot be "not an admin
 * role" here and "an admin role" there.
 */
function isNamespaceMainAdminRoleId(roleId: string): boolean {
  return deriveDelegatedAdminNamespace(roleId) !== null
}

/**
 * The delegated-admin code rule for one role and one direction, as a typed route refusal (or
 * null). The classification and the rule are the write boundary's own pure functions
 * (`reviewDelegatedRoleCodes` / `delegatedRoleCodeRefusal` in rbac/role-assignment.ts), so the
 * typed 403 answered here and the boundary's backstop refusal cannot disagree:
 *  - an admin-level code of the namespace the role id matched (`<ns>:admin`, `<ns>:*`) makes
 *    the role admin-equivalent → ROLE_DELEGATION_ADMIN_ROLE_FORBIDDEN, both directions;
 *  - assign: any code outside the matched namespaces (non-admission-controlled resources such as
 *    `multitable:*` / `approvals:*` / `roles:*` / `workflow:*` / `admin:*`, the `*:*` wildcard,
 *    malformed codes, another namespace's codes) → ROLE_DELEGATION_PLATFORM_PERMISSION_FORBIDDEN;
 *  - unassign: only an ADMIN-LEVEL code outside them refuses (removing an ordinary role only
 *    lowers privilege).
 */
function delegatedRoleCodeRefusalFor(
  roleId: string,
  permissionCodes: readonly unknown[],
  delegableNamespaces: string[],
  action: 'assign' | 'unassign',
): DelegatedRoleRefusal | null {
  const refusal = delegatedRoleCodeRefusal(reviewDelegatedRoleCodes(roleId, permissionCodes, delegableNamespaces), action)
  if (!refusal) return null
  return new DelegatedRoleRefusal(
    refusal.reason === 'admin_equivalent_role'
      ? 'ROLE_DELEGATION_ADMIN_ROLE_FORBIDDEN'
      : 'ROLE_DELEGATION_PLATFORM_PERMISSION_FORBIDDEN',
    refusal.count,
  )
}

/**
 * Whether a delegated (non-platform) admin may assign — or, with `action: 'unassign'`, revoke —
 * this role: the route's own role-id match plus the SAME predicates its refusals use
 * (`isNamespaceMainAdminRoleId`, `delegatedRoleCodeRefusalFor`). The assignable catalog and the
 * "current delegable roles" a delegate is shown are filtered by it, so the UI never offers a role
 * the route refuses in that direction.
 */
function isRoleManageableByDelegatedAdmin(
  role: { id: string; permissions: readonly string[] },
  delegableNamespaces: string[],
  action: 'assign' | 'unassign',
): boolean {
  if (!roleIdMatchesNamespaces(role.id, delegableNamespaces)) return false
  if (isNamespaceMainAdminRoleId(role.id)) return false
  return delegatedRoleCodeRefusalFor(role.id, role.permissions, delegableNamespaces, action) === null
}

type DelegatedRoleRefusalCode =
  | 'ROLE_DELEGATION_ADMIN_ROLE_FORBIDDEN'
  | 'ROLE_DELEGATION_PLATFORM_PERMISSION_FORBIDDEN'
  | 'ROLE_NOT_FOUND'

/**
 * A delegated-role request refused by a rule that only a platform administrator may cross (or,
 * for ROLE_NOT_FOUND, a role deleted between the existence check and the row lock). Thrown from
 * inside the assignment transaction (the platform-code read lives there) and answered — and, for
 * the two policy refusals, audited — by the route; the response carries the code and a fixed
 * sentence, never the role's codes.
 */
class DelegatedRoleRefusal extends Error {
  readonly code: DelegatedRoleRefusalCode
  readonly offendingCount?: number

  constructor(code: DelegatedRoleRefusalCode, offendingCount?: number) {
    super(code)
    this.name = 'DelegatedRoleRefusal'
    this.code = code
    this.offendingCount = offendingCount
  }
}

/** Fixed status and sentence per refusal; nothing from the refused role reaches the body. */
function sendDelegatedRoleRefusal(res: Response, refusal: DelegatedRoleRefusal): void {
  switch (refusal.code) {
    case 'ROLE_DELEGATION_ADMIN_ROLE_FORBIDDEN':
      return jsonError(res, 403, 'ROLE_DELEGATION_ADMIN_ROLE_FORBIDDEN', 'Only a platform administrator can assign or revoke a namespace admin role')
    case 'ROLE_DELEGATION_PLATFORM_PERMISSION_FORBIDDEN':
      return jsonError(res, 403, 'ROLE_DELEGATION_PLATFORM_PERMISSION_FORBIDDEN', 'Only a platform administrator can assign or revoke a role that carries permissions outside your delegated namespace')
    default:
      return sendNamedRoleNotFound(res)
  }
}

async function auditDelegatedRoleRefusal(options: {
  actorId: string
  userId: string
  roleId: string
  action: string
  delegableNamespaces: string[]
  refusal: DelegatedRoleRefusal
}): Promise<void> {
  await auditLog({
    actorId: options.actorId,
    actorType: 'user',
    action: options.action === 'assign' ? 'grant_denied' : 'revoke_denied',
    resourceType: 'user-role',
    resourceId: `${options.userId}:${options.roleId}`,
    meta: {
      adminUserId: options.actorId,
      userId: options.userId,
      roleId: options.roleId,
      delegated: true,
      delegableNamespaces: options.delegableNamespaces,
      refusalCode: options.refusal.code,
      ...(options.refusal.offendingCount !== undefined ? { offendingCount: options.refusal.offendingCount } : {}),
    },
  })
}

/**
 * The target user's roles a delegate may act on: exactly those present in the given (already
 * filtered) catalog. Fed the REVOCABLE catalog, so the "current delegable roles" a delegate sees
 * are exactly the target's roles the route lets it revoke.
 */
function filterRoleIdsToCatalog(roleIds: string[], roleCatalog: Array<{ id: string }>): string[] {
  const manageable = new Set(roleCatalog.map((role) => role.id))
  return roleIds.filter((roleId) => manageable.has(roleId))
}

/**
 * A delegate's two views of its namespaces' roles: what it may ASSIGN (the catalog it picks
 * from) and what it may REVOKE (which the target's "current delegable roles" are cut to). They
 * differ only by the unassign relaxation — a role carrying non-admin codes outside the namespace
 * may be revoked but not granted. A platform admin (`namespaces` undefined) gets the unfiltered
 * catalog for both.
 */
async function fetchDelegatedRoleCatalogs(namespaces: string[] | undefined, access: RoleAccess) {
  const catalog = await fetchDelegatedRoleCatalogRows(namespaces, access)
  if (!Array.isArray(namespaces)) return { assignable: catalog, revocable: catalog }
  return {
    assignable: catalog.filter((role) => isRoleManageableByDelegatedAdmin(role, namespaces, 'assign')),
    revocable: catalog.filter((role) => isRoleManageableByDelegatedAdmin(role, namespaces, 'unassign')),
  }
}

async function fetchDelegatedRoleCatalog(namespaces: string[] | undefined, access: RoleAccess) {
  return (await fetchDelegatedRoleCatalogs(namespaces, access)).assignable
}

async function fetchDelegatedRoleCatalogRows(namespaces: string[] | undefined, access: RoleAccess) {
  if (Array.isArray(namespaces) && namespaces.length === 0) return []

  const params: unknown[] = Array.isArray(namespaces) ? [namespaces] : []
  const org = orgRoleCondition(access, 'r.id', params)
  const result = Array.isArray(namespaces)
    ? await query<DelegatedRoleCatalogRow>(
      `SELECT
          r.id,
          r.name,
          r.updated_at,
          COALESCE(array_remove(array_agg(DISTINCT rp.permission_code), NULL), ARRAY[]::text[]) AS permissions
       FROM roles r
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       WHERE EXISTS (
         SELECT 1
         FROM unnest($1::text[]) AS namespace
         -- Literal '_' separator in the cooked SQL text. A single backslash in this template would be dropped.
         WHERE r.id = namespace
            OR starts_with(r.id, namespace || '_')
       )${org}
       GROUP BY r.id, r.name, r.updated_at
       ORDER BY r.id ASC`,
      params,
    )
    : await query<DelegatedRoleCatalogRow>(
      `SELECT
          r.id,
          r.name,
          r.updated_at,
          COALESCE(array_remove(array_agg(DISTINCT rp.permission_code), NULL), ARRAY[]::text[]) AS permissions
       FROM roles r
       LEFT JOIN role_permissions rp ON rp.role_id = r.id${org && `
       WHERE TRUE${org}`}
       GROUP BY r.id, r.name, r.updated_at
       ORDER BY r.id ASC`,
      ...(org ? [params] : []),
    )

  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    permissions: Array.isArray(row.permissions) ? row.permissions.filter(Boolean) : [],
    updatedAt: row.updated_at instanceof Date
      ? row.updated_at.toISOString()
      : (row.updated_at ?? null),
  }))
}

async function fetchDelegatedScopeAssignments(orgId: string | undefined, adminUserId: string, namespaces?: string[]) {
  if (Array.isArray(namespaces) && namespaces.length === 0) return []

  const result = Array.isArray(namespaces)
    ? await query<DelegatedScopeAssignmentRow>(
      `SELECT
          s.id,
          s.admin_user_id,
          s.namespace,
          s.directory_department_id,
          s.include_children,
          s.created_by,
          s.created_at,
          s.updated_at,
          d.integration_id,
          i.name AS integration_name,
          i.provider,
          i.corp_id,
          d.external_department_id,
          d.name AS department_name,
          d.full_path AS department_full_path,
          d.is_active AS department_is_active
       FROM delegated_role_admin_scopes s
       JOIN directory_departments d ON d.id = s.directory_department_id
       JOIN directory_integrations i ON i.id = d.integration_id
       WHERE s.admin_user_id = $1
         AND s.namespace = ANY($2::text[])${orgId ? ' AND i.org_id = $3' : ''}
       ORDER BY s.namespace ASC, i.name ASC, COALESCE(d.full_path, d.name) ASC`,
      orgId ? [adminUserId, namespaces, orgId] : [adminUserId, namespaces],
    )
    : await query<DelegatedScopeAssignmentRow>(
      `SELECT
          s.id,
          s.admin_user_id,
          s.namespace,
          s.directory_department_id,
          s.include_children,
          s.created_by,
          s.created_at,
          s.updated_at,
          d.integration_id,
          i.name AS integration_name,
          i.provider,
          i.corp_id,
          d.external_department_id,
          d.name AS department_name,
          d.full_path AS department_full_path,
          d.is_active AS department_is_active
       FROM delegated_role_admin_scopes s
       JOIN directory_departments d ON d.id = s.directory_department_id
       JOIN directory_integrations i ON i.id = d.integration_id
       WHERE s.admin_user_id = $1${orgId ? ' AND i.org_id = $2' : ''}
       ORDER BY s.namespace ASC, i.name ASC, COALESCE(d.full_path, d.name) ASC`,
      orgId ? [adminUserId, orgId] : [adminUserId],
    )

  return result.rows.map((row) => ({
    id: row.id,
    adminUserId: row.admin_user_id,
    namespace: row.namespace,
    directoryDepartmentId: row.directory_department_id,
    includeChildren: row.include_children !== false,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    integrationId: row.integration_id,
    integrationName: row.integration_name,
    provider: row.provider,
    corpId: row.corp_id,
    externalDepartmentId: row.external_department_id,
    departmentName: row.department_name,
    departmentFullPath: row.department_full_path,
    departmentActive: row.department_is_active,
  }))
}

async function fetchDelegatedDepartmentCatalog(orgId: string | undefined, search: string, limit = 50) {
  const trimmed = search.trim()
  const term = trimmed ? `%${trimmed}%` : '%'
  const result = await query<DelegatedDepartmentCatalogRow>(
    `SELECT
        d.id AS directory_department_id,
        d.integration_id,
        i.name AS integration_name,
        i.provider,
        i.corp_id,
        d.external_department_id,
        d.name AS department_name,
        d.full_path AS department_full_path,
        d.is_active AS department_is_active
     FROM directory_departments d
     JOIN directory_integrations i ON i.id = d.integration_id
     WHERE d.is_active = true
       AND (
         $1 = '%'
         OR d.name ILIKE $1
         OR COALESCE(d.full_path, '') ILIKE $1
         OR i.name ILIKE $1
         OR d.external_department_id ILIKE $1
       )${orgId ? ' AND i.org_id = $3' : ''}
     ORDER BY i.name ASC, COALESCE(d.full_path, d.name) ASC
     LIMIT $2`,
    orgId ? [term, limit, orgId] : [term, limit],
  )

  return result.rows.map((row) => ({
    directoryDepartmentId: row.directory_department_id,
    integrationId: row.integration_id,
    integrationName: row.integration_name,
    provider: row.provider,
    corpId: row.corp_id,
    externalDepartmentId: row.external_department_id,
    departmentName: row.department_name,
    departmentFullPath: row.department_full_path,
    departmentActive: row.department_is_active,
  }))
}

function sanitizeScopeTemplateText(value: unknown, maxLength: number): string {
  return String(value ?? '').trim().replace(/[<>'"&;]/g, '').slice(0, maxLength)
}

function findMemberGroup(groupId: string, orgId: string | undefined) {
  return orgId
    ? query<{ id: string }>('SELECT id FROM platform_member_groups WHERE id = $1 AND org_id = $2 LIMIT 1', [groupId, orgId])
    : query<{ id: string }>('SELECT id FROM platform_member_groups WHERE id = $1 LIMIT 1', [groupId])
}

function activeGroupMemberJoin(orgId: string | undefined, alias: 'gm' | 'gm2' = 'gm'): string {
  return orgId ? ` AND ${activeMemberInOrgSql(`${alias}.user_id`, 'g.org_id')}` : ''
}

async function fetchPlatformMemberGroups(orgId: string | undefined, search = '', page: ListPage = { limit: 200, offset: 0 }) {
  const trimmed = search.trim()
  const term = trimmed ? `%${trimmed}%` : '%'
  const result = await query<PlatformMemberGroupRow>(
    `SELECT
        g.id,
        g.name,
        g.description,
        g.created_by,
        g.updated_by,
        g.created_at,
        g.updated_at,
        COUNT(gm.user_id)::int AS member_count
     FROM platform_member_groups g
     LEFT JOIN platform_member_group_members gm ON gm.group_id = g.id${activeGroupMemberJoin(orgId)}
     WHERE (
       $1 = '%'
       OR g.name ILIKE $1
       OR COALESCE(g.description, '') ILIKE $1
     )${orgId ? ' AND g.org_id = $2' : ''}
     GROUP BY g.id, g.name, g.description, g.created_by, g.updated_by, g.created_at, g.updated_at
     ORDER BY g.updated_at DESC, g.name ASC${orgId ? ', g.id LIMIT $3 OFFSET $4' : ''}`,
    orgId ? [term, orgId, page.limit + 1, page.offset] : [term],
  )

  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    memberCount: Number(row.member_count || 0),
  }))
}

async function fetchPlatformMemberGroupMembers(orgId: string | undefined, groupId: string, page: ListPage) {
  const result = await query<PlatformMemberGroupMemberRow>(
    `SELECT
        gm.group_id,
        u.id AS user_id,
        u.email,
        u.name,
        u.role,
        u.is_active,
        u.is_admin
     FROM platform_member_group_members gm
     JOIN users u ON u.id = gm.user_id
     WHERE gm.group_id = $1${orgId ? ` AND ${memberGroupInOrgSql('gm.group_id', '$2')} AND ${activeMemberInOrgSql('gm.user_id', '$2')}` : ''}
       AND ${visibleUserPredicate('u')}
     ORDER BY COALESCE(u.name, u.email) ASC, u.email ASC${orgId ? ', u.id LIMIT $3 OFFSET $4' : ''}`,
    orgId ? [groupId, orgId, page.limit + 1, page.offset] : [groupId],
  )

  const userIds = result.rows.map((row) => row.user_id).filter(Boolean)
  if (userIds.length === 0) return []

  const [roleRows, grantRows, directoryRows] = await Promise.all([
    query<{ user_id: string, role_id: string }>(
      `SELECT user_id, role_id
       FROM user_roles
       WHERE user_id = ANY($1::text[])
       ORDER BY role_id ASC`,
      [userIds],
    ),
    query<{ user_id: string }>(
      `SELECT local_user_id AS user_id
       FROM user_external_auth_grants
       WHERE provider = $1
         AND enabled = true
         AND local_user_id = ANY($2::text[])`,
      [DINGTALK_PROVIDER, userIds],
    ),
    query<{ user_id: string }>(
      `SELECT DISTINCT local_user_id AS user_id
       FROM directory_account_links
       WHERE link_status = 'linked'
         AND local_user_id = ANY($1::text[])`,
      [userIds],
    ),
  ])

  const roleMap = new Map<string, string[]>()
  for (const row of roleRows.rows) {
    const current = roleMap.get(row.user_id) || []
    current.push(row.role_id)
    roleMap.set(row.user_id, current)
  }

  const dingtalkGrantSet = new Set(grantRows.rows.map((row) => row.user_id))
  const directoryLinkedSet = new Set(directoryRows.rows.map((row) => row.user_id))

  return result.rows.map((row) => {
    const roles = roleMap.get(row.user_id) || []
    return {
      id: row.user_id,
      email: row.email,
      name: row.name,
      role: row.role,
      isActive: row.is_active,
      isAdmin: row.is_admin,
      roles,
      platformAdminEnabled: row.role === 'admin' || row.is_admin || roles.includes(PLATFORM_ADMIN_ROLE_ID),
      attendanceAdminEnabled: roles.includes('attendance_admin'),
      businessRoleIds: roles.filter((roleId) => roleId !== PLATFORM_ADMIN_ROLE_ID && !ATTENDANCE_ROLE_IDS.has(roleId)),
      dingtalkLoginEnabled: dingtalkGrantSet.has(row.user_id),
      directoryLinked: directoryLinkedSet.has(row.user_id),
    }
  })
}

async function fetchPlatformMemberGroupMembershipsForUser(orgId: string | undefined, userId: string, allowedGroupIds?: string[]) {
  if (Array.isArray(allowedGroupIds) && allowedGroupIds.length === 0) {
    return []
  }

  const result = Array.isArray(allowedGroupIds)
    ? await query<PlatformMemberGroupRow>(
      `SELECT
          g.id,
          g.name,
          g.description,
          g.created_by,
          g.updated_by,
          g.created_at,
          g.updated_at,
          COUNT(gm2.user_id)::int AS member_count
       FROM platform_member_groups g
       JOIN platform_member_group_members gm ON gm.group_id = g.id${activeGroupMemberJoin(orgId)}
       LEFT JOIN platform_member_group_members gm2 ON gm2.group_id = g.id${activeGroupMemberJoin(orgId, 'gm2')}
       WHERE gm.user_id = $1
         AND g.id = ANY($2::uuid[])${orgId ? ' AND g.org_id = $3' : ''}
       GROUP BY g.id, g.name, g.description, g.created_by, g.updated_by, g.created_at, g.updated_at
       ORDER BY g.name ASC`,
      orgId ? [userId, allowedGroupIds, orgId] : [userId, allowedGroupIds],
    )
    : await query<PlatformMemberGroupRow>(
      `SELECT
          g.id,
          g.name,
          g.description,
          g.created_by,
          g.updated_by,
          g.created_at,
          g.updated_at,
          COUNT(gm2.user_id)::int AS member_count
       FROM platform_member_groups g
       JOIN platform_member_group_members gm ON gm.group_id = g.id${activeGroupMemberJoin(orgId)}
       LEFT JOIN platform_member_group_members gm2 ON gm2.group_id = g.id${activeGroupMemberJoin(orgId, 'gm2')}
       WHERE gm.user_id = $1${orgId ? ' AND g.org_id = $2' : ''}
       GROUP BY g.id, g.name, g.description, g.created_by, g.updated_by, g.created_at, g.updated_at
       ORDER BY g.name ASC`,
      orgId ? [userId, orgId] : [userId],
    )

  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    memberCount: Number(row.member_count || 0),
  }))
}

async function fetchPlatformMemberGroupDetail(orgId: string | undefined, groupId: string, page: ListPage = { limit: 200, offset: 0 }) {
  const [groupResult, members] = await Promise.all([
    query<PlatformMemberGroupRow>(
      `SELECT
          g.id,
          g.name,
          g.description,
          g.created_by,
          g.updated_by,
          g.created_at,
          g.updated_at,
          COUNT(gm.user_id)::int AS member_count
       FROM platform_member_groups g
       LEFT JOIN platform_member_group_members gm ON gm.group_id = g.id${activeGroupMemberJoin(orgId)}
       WHERE g.id = $1${orgId ? ' AND g.org_id = $2' : ''}
       GROUP BY g.id, g.name, g.description, g.created_by, g.updated_by, g.created_at, g.updated_at
       LIMIT 1`,
      orgId ? [groupId, orgId] : [groupId],
    ),
    fetchPlatformMemberGroupMembers(orgId, groupId, page),
  ])

  const group = groupResult.rows[0]
  if (!group) return null
  const bounded = pageOf(members, page)

  return {
    id: group.id,
    name: group.name,
    description: group.description,
    createdBy: group.created_by,
    updatedBy: group.updated_by,
    createdAt: group.created_at,
    updatedAt: group.updated_at,
    memberCount: Number(group.member_count || 0),
    ...(orgId ? { members: bounded.rows, membersHasMore: bounded.hasMore } : { members }),
  }
}

function findDelegatedScopeTemplate(templateId: string, orgId: string | undefined) {
  return orgId
    ? query<{ id: string }>(`SELECT id FROM delegated_role_scope_templates WHERE id = $1 AND ${scopeTemplateInOrgSql('$1', '$2')} LIMIT 1`, [templateId, orgId])
    : query<{ id: string }>('SELECT id FROM delegated_role_scope_templates WHERE id = $1 LIMIT 1', [templateId])
}

async function fetchDelegatedScopeTemplates(orgId: string | undefined, search = '', page: ListPage = { limit: 200, offset: 0 }) {
  const trimmed = search.trim()
  const term = trimmed ? `%${trimmed}%` : '%'
  const result = await query<DelegatedScopeTemplateRow>(
    `SELECT
        t.id,
        t.name,
        t.description,
        t.created_by,
        t.updated_by,
        t.created_at,
        t.updated_at,
        COUNT(DISTINCT td.directory_department_id)::int AS department_count,
        COUNT(DISTINCT tg.group_id)::int AS member_group_count
     FROM delegated_role_scope_templates t
     LEFT JOIN delegated_role_scope_template_departments td ON td.template_id = t.id
     LEFT JOIN delegated_role_scope_template_member_groups tg ON tg.template_id = t.id
     WHERE (
       $1 = '%'
       OR t.name ILIKE $1
       OR COALESCE(t.description, '') ILIKE $1
     )${orgId ? ` AND ${scopeTemplateInOrgSql('t.id', '$2')}` : ''}
     GROUP BY t.id, t.name, t.description, t.created_by, t.updated_by, t.created_at, t.updated_at
     ORDER BY t.updated_at DESC, t.name ASC${orgId ? ', t.id LIMIT $3 OFFSET $4' : ''}`,
    orgId ? [term, orgId, page.limit + 1, page.offset] : [term],
  )

  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    departmentCount: Number(row.department_count || 0),
    memberGroupCount: Number(row.member_group_count || 0),
  }))
}

async function fetchDelegatedScopeTemplateDepartments(templateId: string, reader: TemplateStatementClient = { query }) {
  const result = await reader.query(
    `SELECT
        td.template_id,
        d.id AS directory_department_id,
        td.include_children,
        d.integration_id,
        i.name AS integration_name,
        i.provider,
        i.corp_id,
        d.external_department_id,
        d.name AS department_name,
        d.full_path AS department_full_path,
        d.is_active AS department_is_active
     FROM delegated_role_scope_template_departments td
     JOIN directory_departments d ON d.id = td.directory_department_id
     JOIN directory_integrations i ON i.id = d.integration_id
     WHERE td.template_id = $1
     ORDER BY i.name ASC, COALESCE(d.full_path, d.name) ASC`,
    [templateId],
  )
  const rows = result.rows as DelegatedScopeTemplateDepartmentRow[]

  return rows.map((row) => ({
    directoryDepartmentId: row.directory_department_id,
    includeChildren: row.include_children !== false,
    integrationId: row.integration_id,
    integrationName: row.integration_name,
    provider: row.provider,
    corpId: row.corp_id,
    externalDepartmentId: row.external_department_id,
    departmentName: row.department_name,
    departmentFullPath: row.department_full_path,
    departmentActive: row.department_is_active,
  }))
}

async function fetchDelegatedScopeTemplateMemberGroups(orgId: string | undefined, templateId: string, reader: TemplateStatementClient = { query }) {
  const result = await reader.query(
    `SELECT
        tg.template_id,
        g.id AS group_id,
        g.name AS group_name,
        g.description AS group_description,
        COUNT(gm.user_id)::int AS member_count
     FROM delegated_role_scope_template_member_groups tg
     JOIN platform_member_groups g ON g.id = tg.group_id
     LEFT JOIN platform_member_group_members gm ON gm.group_id = g.id${activeGroupMemberJoin(orgId)}
     WHERE tg.template_id = $1${orgId ? ' AND g.org_id = $2' : ''}
     GROUP BY tg.template_id, g.id, g.name, g.description
     ORDER BY g.name ASC`,
    orgId ? [templateId, orgId] : [templateId],
  )
  const rows = result.rows as DelegatedScopeTemplateMemberGroupRow[]

  return rows.map((row) => ({
    id: row.group_id,
    name: row.group_name,
    description: row.group_description,
    memberCount: Number(row.member_count || 0),
  }))
}

async function fetchDelegatedScopeTemplateDetail(orgId: string | undefined, templateId: string) {
  const [templateResult, departments, memberGroups] = await Promise.all([
    query<DelegatedScopeTemplateRow>(
      `SELECT
          t.id,
          t.name,
          t.description,
          t.created_by,
          t.updated_by,
          t.created_at,
          t.updated_at,
          COUNT(DISTINCT td.directory_department_id)::int AS department_count,
          COUNT(DISTINCT tg.group_id)::int AS member_group_count
       FROM delegated_role_scope_templates t
       LEFT JOIN delegated_role_scope_template_departments td ON td.template_id = t.id
       LEFT JOIN delegated_role_scope_template_member_groups tg ON tg.template_id = t.id
       WHERE t.id = $1${orgId ? ` AND ${scopeTemplateInOrgSql('t.id', '$2')}` : ''}
       GROUP BY t.id, t.name, t.description, t.created_by, t.updated_by, t.created_at, t.updated_at
       LIMIT 1`,
      orgId ? [templateId, orgId] : [templateId],
    ),
    fetchDelegatedScopeTemplateDepartments(templateId),
    fetchDelegatedScopeTemplateMemberGroups(orgId, templateId),
  ])

  const template = templateResult.rows[0]
  if (!template) return null

  return {
    id: template.id,
    name: template.name,
    description: template.description,
    createdBy: template.created_by,
    updatedBy: template.updated_by,
    createdAt: template.created_at,
    updatedAt: template.updated_at,
    departmentCount: Number(template.department_count || 0),
    memberGroupCount: Number(template.member_group_count || 0),
    departments,
    memberGroups,
    scopeVersion: delegatedScopeTemplateVersion(template.id, departments, memberGroups),
  }
}

async function fetchDelegatedGroupAssignments(orgId: string | undefined, adminUserId: string, namespaces?: string[]) {
  if (Array.isArray(namespaces) && namespaces.length === 0) return []

  const result = Array.isArray(namespaces)
    ? await query<DelegatedGroupAssignmentRow>(
      `SELECT
          gscope.id,
          gscope.admin_user_id,
          gscope.namespace,
          gscope.group_id,
          gscope.created_by,
          gscope.created_at,
          gscope.updated_at,
          g.name AS group_name,
          g.description AS group_description,
          COUNT(gm.user_id)::int AS member_count
       FROM delegated_role_admin_member_groups gscope
       JOIN platform_member_groups g ON g.id = gscope.group_id
       LEFT JOIN platform_member_group_members gm ON gm.group_id = g.id${activeGroupMemberJoin(orgId)}
       WHERE gscope.admin_user_id = $1
         AND gscope.namespace = ANY($2::text[])${orgId ? ' AND g.org_id = $3' : ''}
       GROUP BY gscope.id, gscope.admin_user_id, gscope.namespace, gscope.group_id, gscope.created_by, gscope.created_at, gscope.updated_at, g.name, g.description
       ORDER BY gscope.namespace ASC, g.name ASC`,
      orgId ? [adminUserId, namespaces, orgId] : [adminUserId, namespaces],
    )
    : await query<DelegatedGroupAssignmentRow>(
      `SELECT
          gscope.id,
          gscope.admin_user_id,
          gscope.namespace,
          gscope.group_id,
          gscope.created_by,
          gscope.created_at,
          gscope.updated_at,
          g.name AS group_name,
          g.description AS group_description,
          COUNT(gm.user_id)::int AS member_count
       FROM delegated_role_admin_member_groups gscope
       JOIN platform_member_groups g ON g.id = gscope.group_id
       LEFT JOIN platform_member_group_members gm ON gm.group_id = g.id${activeGroupMemberJoin(orgId)}
       WHERE gscope.admin_user_id = $1${orgId ? ' AND g.org_id = $2' : ''}
       GROUP BY gscope.id, gscope.admin_user_id, gscope.namespace, gscope.group_id, gscope.created_by, gscope.created_at, gscope.updated_at, g.name, g.description
       ORDER BY gscope.namespace ASC, g.name ASC`,
      orgId ? [adminUserId, orgId] : [adminUserId],
    )

  return result.rows.map((row) => ({
    id: row.id,
    adminUserId: row.admin_user_id,
    namespace: row.namespace,
    groupId: row.group_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    name: row.group_name,
    description: row.group_description,
    memberCount: Number(row.member_count || 0),
  }))
}

function hasDelegatedAudienceAssignments(
  scopeAssignments: Array<{ id: string }>,
  groupAssignments: Array<{ id: string }>,
): boolean {
  return scopeAssignments.length > 0 || groupAssignments.length > 0
}

async function fetchScopedDelegationUsers(orgId: string | undefined, adminUserId: string, namespaces: string[], search: string, pageSize: number, offset: number) {
  if (namespaces.length === 0) {
    return { total: 0, items: [] as AdminUserProfile[] }
  }

  const term = search.trim() ? `%${search.trim()}%` : ''
  const filterSql = term
    ? `AND (
      u.email ILIKE $3
      OR COALESCE(u.username, '') ILIKE $3
      OR COALESCE(u.name, '') ILIKE $3
      OR COALESCE(u.mobile, '') ILIKE $3
      OR COALESCE(u.employee_no, '') ILIKE $3
      OR COALESCE(u.department, '') ILIKE $3
      OR u.id ILIKE $3
    )`
    : ''
  const params: unknown[] = term ? [adminUserId, namespaces, term] : [adminUserId, namespaces]
  const directoryMember = orgPeopleCondition({ authenticatedTenantId: orgId }, 'u.id', params)
  const departmentOrg = orgId ? ` AND ${directoryDepartmentInOrgSql('d.id', `$${params.length}`)}` : ''
  const groupOrg = orgId ? ` AND ${memberGroupInOrgSql('gscope.group_id', `$${params.length}`)}` : ''
  const memberOrg = orgId ? ` AND ${activeMemberInOrgSql('gm.user_id', `$${params.length}`)}` : ''

  const countSql = `
    WITH RECURSIVE seed_departments AS (
      SELECT d.id,
             d.integration_id,
             d.external_department_id,
             bool_or(COALESCE(s.include_children, TRUE)) AS include_children
      FROM delegated_role_admin_scopes s
      JOIN directory_departments d ON d.id = s.directory_department_id
      WHERE s.admin_user_id = $1
        AND s.namespace = ANY($2::text[])
        AND d.is_active = true${departmentOrg}
      GROUP BY d.id, d.integration_id, d.external_department_id
    ),
    allowed_departments AS (
      SELECT id, integration_id, external_department_id, include_children
      FROM seed_departments
      UNION
      SELECT child.id, child.integration_id, child.external_department_id, TRUE AS include_children
      FROM directory_departments child
      JOIN allowed_departments parent
        ON child.integration_id = parent.integration_id
       AND child.external_parent_department_id = parent.external_department_id
      WHERE parent.include_children IS TRUE
        AND child.is_active = true
    ),
    allowed_groups AS (
      SELECT DISTINCT gscope.group_id
      FROM delegated_role_admin_member_groups gscope
      WHERE gscope.admin_user_id = $1
        AND gscope.namespace = ANY($2::text[])${groupOrg}
    ),
    scoped_users AS (
      SELECT DISTINCT u.id
      FROM users u
      JOIN directory_account_links l
        ON l.local_user_id = u.id
       AND l.link_status = 'linked'
      JOIN directory_accounts a
        ON a.id = l.directory_account_id
       AND a.is_active = true
      JOIN directory_account_departments ad
        ON ad.directory_account_id = a.id
      JOIN allowed_departments scoped
        ON scoped.id = ad.directory_department_id
      WHERE u.deleted_at IS NULL${directoryMember}
      ${filterSql}
      UNION
      SELECT DISTINCT u.id
      FROM users u
      JOIN platform_member_group_members gm
        ON gm.user_id = u.id
      JOIN allowed_groups scoped_groups
        ON scoped_groups.group_id = gm.group_id${memberOrg}
      WHERE u.deleted_at IS NULL
      ${filterSql}
    )
    SELECT COUNT(*)::int AS c
    FROM scoped_users
  `

  const listSql = `
    WITH RECURSIVE seed_departments AS (
      SELECT d.id,
             d.integration_id,
             d.external_department_id,
             bool_or(COALESCE(s.include_children, TRUE)) AS include_children
      FROM delegated_role_admin_scopes s
      JOIN directory_departments d ON d.id = s.directory_department_id
      WHERE s.admin_user_id = $1
        AND s.namespace = ANY($2::text[])
        AND d.is_active = true${departmentOrg}
      GROUP BY d.id, d.integration_id, d.external_department_id
    ),
    allowed_departments AS (
      SELECT id, integration_id, external_department_id, include_children
      FROM seed_departments
      UNION
      SELECT child.id, child.integration_id, child.external_department_id, TRUE AS include_children
      FROM directory_departments child
      JOIN allowed_departments parent
        ON child.integration_id = parent.integration_id
       AND child.external_parent_department_id = parent.external_department_id
      WHERE parent.include_children IS TRUE
        AND child.is_active = true
    ),
    allowed_groups AS (
      SELECT DISTINCT gscope.group_id
      FROM delegated_role_admin_member_groups gscope
      WHERE gscope.admin_user_id = $1
        AND gscope.namespace = ANY($2::text[])${groupOrg}
    ),
    scoped_users AS (
      SELECT DISTINCT
        u.id,
        u.email,
        u.username,
        u.name,
        u.mobile,
        u.employee_no AS "employeeNo",
        u.department,
        u.position,
        to_char(u.hire_date, 'YYYY-MM-DD') AS "hireDate",
        u.role,
        u.is_active,
        u.is_admin,
        u.last_login_at,
        u.created_at,
        u.updated_at
      FROM users u
      JOIN directory_account_links l
        ON l.local_user_id = u.id
       AND l.link_status = 'linked'
      JOIN directory_accounts a
        ON a.id = l.directory_account_id
       AND a.is_active = true
      JOIN directory_account_departments ad
        ON ad.directory_account_id = a.id
      JOIN allowed_departments scoped
        ON scoped.id = ad.directory_department_id
      WHERE u.deleted_at IS NULL${directoryMember}
      ${filterSql}
      UNION
      SELECT DISTINCT
        u.id,
        u.email,
        u.username,
        u.name,
        u.mobile,
        u.employee_no AS "employeeNo",
        u.department,
        u.position,
        to_char(u.hire_date, 'YYYY-MM-DD') AS "hireDate",
        u.role,
        u.is_active,
        u.is_admin,
        u.last_login_at,
        u.created_at,
        u.updated_at
      FROM users u
      JOIN platform_member_group_members gm
        ON gm.user_id = u.id
      JOIN allowed_groups scoped_groups
        ON scoped_groups.group_id = gm.group_id${memberOrg}
      WHERE u.deleted_at IS NULL
      ${filterSql}
    )
    SELECT id, email, username, name, mobile, "employeeNo", department, position, "hireDate", role, is_active, is_admin, last_login_at, created_at, updated_at
    FROM scoped_users
    ORDER BY created_at DESC, id ASC
    LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `

  const count = await query<{ c: number }>(countSql, params)
  const list = await query<AdminUserProfile>(listSql, [...params, pageSize, offset])

  return {
    total: count.rows[0]?.c ?? 0,
    items: list.rows,
  }
}

function deriveVisibleDelegatedMemberGroupIds(groupAssignments: Array<{ groupId: string }>): string[] {
  return Array.from(new Set(groupAssignments.map((assignment) => assignment.groupId).filter(Boolean))).sort()
}

/**
 * One delegable namespace is already proved by the combined scope check.
 * Skip the per-namespace query so the single-namespace access once-chain stays put.
 * Zero namespaces returns the empty list without a query.
 */
async function resolveManageableNamespaces(
  actorId: string,
  delegableNamespaces: string[],
  userId: string,
  orgId: string | undefined,
): Promise<string[]> {
  if (delegableNamespaces.length <= 1) return [...delegableNamespaces]
  const manageable: string[] = []
  for (const namespace of delegableNamespaces) {
    if (await isUserWithinDelegatedScope(actorId, [namespace], userId, query, orgId)) manageable.push(namespace)
  }
  return manageable
}

function deriveManageableNamespacesFromCatalog(roleIds: string[]): string[] {
  return Array.from(new Set(
    roleIds
      .map((roleId) => deriveDelegatedAdminNamespace(roleId))
      .filter((namespace): namespace is string => Boolean(namespace)),
  )).sort()
}

async function loadTargetRoleCatalog(
  delegation: { actorId: string, isPlatformAdmin: boolean, delegableNamespaces: string[] },
  userId: string,
  orgId: string | undefined,
) {
  const scopedNamespaces = delegation.isPlatformAdmin
    ? undefined
    : await resolveManageableNamespaces(delegation.actorId, delegation.delegableNamespaces, userId, orgId)
  const catalogs = await fetchDelegatedRoleCatalogs(scopedNamespaces, { authenticatedTenantId: orgId, isAdminRole: delegation.isPlatformAdmin })
  return {
    roleCatalog: catalogs.assignable,
    revocable: catalogs.revocable,
    manageableNamespaces: delegation.isPlatformAdmin
      ? deriveManageableNamespacesFromCatalog(catalogs.assignable.map((role) => role.id))
      : scopedNamespaces ?? [],
  }
}

const INELIGIBLE_DELEGATION_REASON = 'ROLE_DELEGATION_USER_OUT_OF_SCOPE'

function readAuthenticatedTenantId(req: Request): string | null {
  // JWT claim only. Middleware copies x-tenant-id onto req.user.tenantId when the
  // token has no tenant; that header is not proof of a tenant-wide grey catalogue.
  const tenantId = req.authenticatedTenantId
  if (typeof tenantId !== 'string') return null
  const trimmed = tenantId.trim()
  return trimmed || null
}

async function resolveActorOrgId(actorId: string, tenantId: string | null): Promise<string | null> {
  if (tenantId) {
    const membership = await query<{ org_id: string }>(
      `SELECT uo.org_id
       FROM user_orgs uo
       JOIN users u ON u.id = uo.user_id
       WHERE uo.user_id = $1
         AND uo.org_id = $2
         AND uo.is_active IS TRUE
         AND u.is_active IS TRUE
         AND u.deleted_at IS NULL
         AND u.purged_at IS NULL
       LIMIT 1`,
      [actorId, tenantId],
    )
    return membership.rows[0]?.org_id ?? null
  }
  const memberships = await query<{ org_id: string }>(
    `SELECT uo.org_id
     FROM user_orgs uo
     JOIN users u ON u.id = uo.user_id
     WHERE uo.user_id = $1
       AND uo.is_active IS TRUE
       AND u.is_active IS TRUE
       AND u.deleted_at IS NULL
       AND u.purged_at IS NULL`,
    [actorId],
  )
  if (memberships.rows.length !== 1) return null
  return memberships.rows[0]?.org_id ?? null
}

type IneligibleDelegationUser = {
  id: string
  name: string
  selectable: false
  disabledReason: string
}

const GREY_SUGGESTION_MAX = 100

/**
 * Opt-in grey suggestions. Bound is the actor's scope integration org via
 * user_orgs, never user_tenants. Member-only scopes and an unprovable org
 * return nothing.
 *
 * Exclusion mirrors fetchScopedDelegationUsers / isUserWithinDelegatedScope:
 * authority_seeds are every configured active scope department (in strict
 * multi-organization mode those of the organization), with no provider,
 * status, or corp proof. A user authorized through any of those links or
 * member groups is omitted, including a second account that sits in the
 * validated org.
 *
 * Candidate rows stay on the proof-filtered walk. The statement returns at
 * most pageSize rows and never more than 100. Search still applies. These
 * are bounded suggestions, not the complete out-of-scope directory.
 */
async function fetchIneligibleDelegationUsers(
  actorId: string,
  namespaces: string[],
  tenantId: string | null,
  search: string,
  pageSize: number,
): Promise<IneligibleDelegationUser[]> {
  if (namespaces.length === 0) return []
  const orgId = await resolveActorOrgId(actorId, tenantId)
  if (!orgId) return []
  const term = search ? `%${search}%` : null
  const suggestionLimit = Math.min(
    GREY_SUGGESTION_MAX,
    Math.max(1, Math.floor(pageSize) || 1),
  )
  const result = await query<{ id: string, name: string | null }>(
    `WITH RECURSIVE authority_seeds AS (
        SELECT d.id,
               d.integration_id,
               d.external_department_id,
               bool_or(COALESCE(s.include_children, TRUE)) AS include_children
        FROM delegated_role_admin_scopes s
        JOIN directory_departments d ON d.id = s.directory_department_id
        WHERE s.admin_user_id = $1
          AND s.namespace = ANY($2::text[])
          AND d.is_active = true${isMultiOrgStrict() ? ` AND ${directoryDepartmentInOrgSql('d.id', '$3')}` : ''}
        GROUP BY d.id, d.integration_id, d.external_department_id
      ),
      authority_departments AS (
        SELECT id, integration_id, external_department_id, include_children
        FROM authority_seeds
        UNION
        SELECT child.id, child.integration_id, child.external_department_id, TRUE AS include_children
        FROM directory_departments child
        JOIN authority_departments parent
          ON child.integration_id = parent.integration_id
         AND child.external_parent_department_id = parent.external_department_id
        WHERE parent.include_children IS TRUE
          AND child.is_active = true
      ),
      authorized_users AS (
        SELECT l.local_user_id AS id
        FROM directory_account_links l
        JOIN directory_accounts auth_account
          ON auth_account.id = l.directory_account_id
         AND auth_account.is_active = true
        JOIN directory_account_departments auth_ad
          ON auth_ad.directory_account_id = auth_account.id
        JOIN authority_departments scoped
          ON scoped.id = auth_ad.directory_department_id
        WHERE l.link_status = 'linked'
        UNION
        SELECT gm.user_id AS id
        FROM platform_member_group_members gm
        JOIN delegated_role_admin_member_groups gscope
          ON gscope.group_id = gm.group_id
         AND gscope.admin_user_id = $1
         AND gscope.namespace = ANY($2::text[])${isMultiOrgStrict() ? ` AND ${memberGroupInOrgSql('gm.group_id', '$3')} AND ${activeMemberInOrgSql('gm.user_id', '$3')}` : ''}
      ),
      scope_seeds AS (
        SELECT d.id,
               d.integration_id,
               d.external_department_id,
               bool_or(COALESCE(s.include_children, TRUE)) AS include_children
        FROM delegated_role_admin_scopes s
        JOIN directory_departments d ON d.id = s.directory_department_id
        JOIN directory_integrations i ON i.id = d.integration_id
        WHERE s.admin_user_id = $1
          AND s.namespace = ANY($2::text[])
          AND d.is_active = true
          AND d.provider = i.provider
          AND i.org_id = $3
          AND i.status = 'active'
          AND NULLIF(BTRIM(i.provider), '') IS NOT NULL
          AND i.corp_id IS NOT NULL
        GROUP BY d.id, d.integration_id, d.external_department_id
      ),
      allowed_departments AS (
        SELECT id, integration_id, external_department_id, include_children
        FROM scope_seeds
        UNION
        SELECT child.id, child.integration_id, child.external_department_id, TRUE AS include_children
        FROM directory_departments child
        JOIN allowed_departments parent
          ON child.integration_id = parent.integration_id
         AND child.external_parent_department_id = parent.external_department_id
        WHERE parent.include_children IS TRUE
          AND child.is_active = true
      )
      SELECT DISTINCT u.id, u.name
      FROM scope_seeds seed
      JOIN directory_integrations i
        ON i.id = seed.integration_id
       AND i.org_id = $3
       AND i.status = 'active'
       AND i.corp_id IS NOT NULL
      JOIN users actor_user
        ON actor_user.id = $1
       AND actor_user.purged_at IS NULL
      JOIN user_orgs actor_org
        ON actor_org.user_id = $1
       AND actor_org.org_id = i.org_id
       AND actor_org.is_active IS TRUE
      JOIN directory_departments d
        ON d.integration_id = i.id
       AND d.provider = i.provider
       AND d.is_active = true
      JOIN directory_account_departments ad
        ON ad.directory_department_id = d.id
      JOIN directory_accounts a
        ON a.id = ad.directory_account_id
       AND a.is_active = true
       AND a.integration_id = i.id
       AND a.provider = i.provider
       AND a.corp_id IS NOT NULL
       AND a.corp_id = i.corp_id
      JOIN directory_account_links l
        ON l.directory_account_id = a.id
       AND l.link_status = 'linked'
      JOIN users u
        ON u.id = l.local_user_id
       AND u.is_active IS TRUE
       AND u.deleted_at IS NULL
       AND u.purged_at IS NULL
      JOIN user_orgs target_org
        ON target_org.user_id = u.id
       AND target_org.org_id = i.org_id
       AND target_org.is_active IS TRUE
      WHERE NOT EXISTS (
        SELECT 1
        FROM authorized_users auth_user
        WHERE auth_user.id = u.id
      )
      AND ($4::text IS NULL OR u.name ILIKE $4 OR u.id ILIKE $4)${isMultiOrgStrict() ? ` AND ${activeMemberInOrgSql('u.id', '$3')}` : ''}
      ORDER BY u.name ASC, u.id ASC
      LIMIT $5`,
    [actorId, namespaces, orgId, term, suggestionLimit],
  )
  return result.rows.filter((row) => row.id).map((row) => ({
    id: row.id,
    name: typeof row.name === 'string' ? row.name : '',
    selectable: false as const,
    disabledReason: INELIGIBLE_DELEGATION_REASON,
  }))
}

function deriveMatchingNamespacesForRole(roleId: string, namespaces: string[]): string[] {
  return namespaces.filter((namespace) => roleIdMatchesNamespaces(roleId, [namespace]))
}

async function fetchVisibleNamespaceAdmissions(userId: string, namespaces?: string[]) {
  const admissions = await listUserNamespaceAdmissionSnapshots(userId)
  if (!Array.isArray(namespaces)) return admissions
  return admissions.filter((admission) => namespaces.includes(admission.namespace))
}

async function ensureRoleDelegationAdmin(req: Request, res: Response): Promise<{
  actorId: string
  isPlatformAdmin: boolean
  delegableNamespaces: string[]
}> {
  const actorId = getRequestUserId(req)
  if (!actorId) {
    jsonError(res, 401, 'UNAUTHENTICATED', 'Authentication required')
    return null as never
  }

  if (hasLegacyAdminClaim(req) || await isRbacAdmin(actorId)) {
    return {
      actorId,
      isPlatformAdmin: true,
      delegableNamespaces: [],
    }
  }

  // This pre-check runs BEFORE the handler's own try/catch and Express 4 does not await handlers: a rejected
  // role read here used to leave the request unanswered (no 5xx, the client waits for its own timeout).
  // Answer the fixed 500 through the same helper as every other 500 of this file; the error text goes to the log.
  let delegableNamespaces: string[]
  try {
    delegableNamespaces = await filterEnabledDelegationNamespaces(
      query, actorId, deriveDelegableNamespaces(await fetchUserRoleIds(actorId)),
    )
  } catch (error) {
    sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_CHECK_FAILED', 'Failed to verify delegated role-admin access', error)
    return null as never
  }
  if (delegableNamespaces.length === 0) {
    jsonError(res, 403, 'FORBIDDEN', 'Delegated role-admin access required')
    return null as never
  }

  return {
    actorId,
    isPlatformAdmin: false,
    delegableNamespaces,
  }
}

async function fetchDirectoryMemberships(userId: string, orgId: string | undefined) {
  const result = await query<DirectoryMembershipRow>(
    `SELECT
        i.id AS integration_id,
        i.name AS integration_name,
        i.provider,
        i.corp_id,
        a.id AS directory_account_id,
        a.external_user_id,
        a.name AS account_name,
        a.email AS account_email,
        a.mobile AS account_mobile,
        a.is_active AS account_is_active,
        a.updated_at AS account_updated_at,
        l.link_status,
        l.match_strategy,
        l.reviewed_by,
        l.review_note,
        l.updated_at AS link_updated_at,
        COALESCE(array_remove(array_agg(DISTINCT d.full_path), NULL), ARRAY[]::text[]) AS department_paths
     FROM directory_account_links l
     JOIN directory_accounts a ON a.id = l.directory_account_id
     JOIN directory_integrations i ON i.id = a.integration_id
     LEFT JOIN directory_account_departments ad ON ad.directory_account_id = a.id
     LEFT JOIN directory_departments d ON d.id = ad.directory_department_id
     WHERE l.local_user_id = $1${orgId ? ' AND i.org_id = $2' : ''}
     GROUP BY
       i.id, i.name, i.provider, i.corp_id,
       a.id, a.external_user_id, a.name, a.email, a.mobile, a.is_active, a.updated_at,
       l.link_status, l.match_strategy, l.reviewed_by, l.review_note, l.updated_at
     ORDER BY i.name ASC, a.name ASC`,
    orgId ? [userId, orgId] : [userId],
  )

  return result.rows.map((row) => ({
    integrationId: row.integration_id,
    integrationName: row.integration_name,
    provider: row.provider,
    corpId: row.corp_id,
    directoryAccountId: row.directory_account_id,
    externalUserId: row.external_user_id,
    name: row.account_name,
    email: row.account_email,
    mobile: row.account_mobile,
    accountEnabled: row.account_is_active,
    accountUpdatedAt: row.account_updated_at,
    linkStatus: row.link_status,
    matchStrategy: row.match_strategy,
    reviewedBy: row.reviewed_by,
    reviewNote: row.review_note,
    linkUpdatedAt: row.link_updated_at,
    departmentPaths: Array.isArray(row.department_paths) ? row.department_paths.filter(Boolean) : [],
  }))
}

// Read-only view of the user's active organization rows (user_orgs), for the admin detail panel.
// The predicate MUST stay identical to the session tenant claim in AuthService
// (src/auth/AuthService.ts resolveSessionTenantId, no-requested-org branch, and
// listActiveMembershipOrgIds): `uo.is_active = true AND u.is_active = true`, and a login gets a
// tenant claim only when EXACTLY ONE such row exists. If that predicate changes there, change it
// here too, otherwise this panel would tell an admin a user has a tenant context that login does
// not give them (or the reverse). Never writes. Org ids are returned as stored: there is no
// org-name table (directory_integrations.name names an integration, not an organization).
type ActiveOrganizations = {
  active: Array<{ orgId: string }>
  hasTenantContext: boolean
}

async function fetchActiveOrganizations(userId: string): Promise<ActiveOrganizations> {
  const result = await query<{ org_id: unknown }>(
    `SELECT uo.org_id
     FROM user_orgs uo
     JOIN users u ON u.id = uo.user_id
     WHERE uo.user_id = $1
       AND uo.is_active = true
       AND u.is_active = true
     ORDER BY uo.org_id ASC`,
    [userId],
  )
  // `hasTenantContext` is decided on the RAW rows, exactly like login: login counts every matching
  // row (two rows = no claim, even if one id is blank) and then drops a blank id as "no tenant"
  // (AuthService login only sets tenantId when the resolved id is truthy). The `active` list below
  // omits blank ids for display only; it must not feed the count.
  const rawOrgIds = result.rows.map((row) => row.org_id)
  const hasTenantContext = rawOrgIds.length === 1
    && typeof rawOrgIds[0] === 'string'
    && rawOrgIds[0].length > 0
  const active = rawOrgIds
    .filter((orgId): orgId is string => typeof orgId === 'string' && orgId.length > 0)
    .map((orgId) => ({ orgId }))
  return { active, hasTenantContext }
}

// Fail-soft wrapper: login swallows a failure of the same read (AuthService resolveSessionTenantId
// catch -> no tenant), so a failure here must not 500 the whole member-admission answer (plugin
// toggles included). `null` means "unknown"; the panel renders nothing for it. The log line is
// values-free like ADMIN_USERS_FAILURE_EVENT: only the error's class name and a validated
// correlation id, never the error text.
async function fetchActiveOrganizationsOrUnknown(userId: string): Promise<ActiveOrganizations | null> {
  try {
    return await fetchActiveOrganizations(userId)
  } catch (error) {
    try {
      const correlationId = getCorrelationId()
      logger.warn(
        `admin-users.organizations-read-failed errorClass=${describeCaughtClass(error)}`
        + (isValidCorrelationId(correlationId) ? ` correlationId=${correlationId}` : ''),
      )
    } catch {
      // Logging must never turn the degraded answer into a failure.
    }
    return null
  }
}

// Slice C (#6079): the `organizations` payload also says whether the local-account guard of
// `POST /api/admin/directory/local/accounts` would refuse this user — `hasAnyRow` (any user_orgs row
// for the user, any org, active or deactivated) and `deprovisionApplied` (an applied deprovision
// event or effect for the user), read by the SAME statement the guard runs
// (directory/org-membership-history.ts). Read-only and advisory: the guard stays the enforcement
// point. `active` / `hasTenantContext` above are unchanged; when the active read fails the whole
// `organizations` stays `null` as before and the history read is not attempted. When only the
// history read fails, `hasAnyRow` / `deprovisionApplied` are `null` ("unknown") and the line below is
// logged, values-free like the one above.
type MemberAdmissionOrganizations = ActiveOrganizations & {
  hasAnyRow: boolean | null
  deprovisionApplied: boolean | null
}

async function fetchOrgMembershipHistoryOrUnknown(
  userId: string,
): Promise<{ hasAnyRow: boolean; deprovisionApplied: boolean } | null> {
  try {
    const history = await readOrgMembershipHistory(
      { query: (statement, params) => query(statement, params) },
      { userId, orgId: null },
    )
    return { hasAnyRow: history.hasAnyRow, deprovisionApplied: history.deprovisionApplied }
  } catch (error) {
    try {
      const correlationId = getCorrelationId()
      logger.warn(
        `admin-users.organization-history-read-failed errorClass=${describeCaughtClass(error)}`
        + (isValidCorrelationId(correlationId) ? ` correlationId=${correlationId}` : ''),
      )
    } catch {
      // Logging must never turn the degraded answer into a failure.
    }
    return null
  }
}

async function fetchMemberAdmissionOrganizations(userId: string): Promise<MemberAdmissionOrganizations | null> {
  const organizations = await fetchActiveOrganizationsOrUnknown(userId)
  if (!organizations) return null
  const history = await fetchOrgMembershipHistoryOrUnknown(userId)
  return {
    ...organizations,
    hasAnyRow: history ? history.hasAnyRow : null,
    deprovisionApplied: history ? history.deprovisionApplied : null,
  }
}

async function fetchMemberAdmissionSnapshot(userId: string, orgId: string | undefined) {
  const [profile, roles, directoryMemberships, dingtalkAccess, memberGroups, namespaceAdmissions] = await Promise.all([
    fetchUserProfile(userId, orgId),
    fetchUserRoleIds(userId),
    fetchDirectoryMemberships(userId, orgId),
    fetchDingTalkAccessSnapshot(userId, orgId),
    fetchPlatformMemberGroupMembershipsForUser(orgId, userId),
    listUserNamespaceAdmissionSnapshots(userId),
  ])
  if (!profile) return null
  // Read after the profile check (not inside the Promise.all above) so an unknown user stays a
  // plain 404 and the order of the existing reads is unchanged.
  const organizations = await fetchMemberAdmissionOrganizations(userId)

  return {
    userId,
    accountEnabled: profile.is_active,
    platformAdminEnabled: profile.role === 'admin' || profile.is_admin || roles.includes(PLATFORM_ADMIN_ROLE_ID),
    attendanceAdminEnabled: roles.includes('attendance_admin'),
    businessRoleIds: roles.filter((roleId) => roleId !== PLATFORM_ADMIN_ROLE_ID && !ATTENDANCE_ROLE_IDS.has(roleId)),
    memberGroups,
    directoryMemberships,
    dingtalk: dingtalkAccess,
    namespaceAdmissions,
    organizations,
  }
}

class LastPlatformAdminConflict extends Error {
  readonly code = 'LAST_PLATFORM_ADMIN'
  constructor() {
    super('至少保留一名可登录的平台管理员')
    this.name = 'LastPlatformAdminConflict'
  }
}


/**
 * Fallback for every failure whose reason is not an authored `ActivateErrorCode`.
 *
 * Kept as its own constant, deliberately NOT a row of `ACTIVATE_ERROR_POLICY`: the closure test
 * asserts set equality between the reasons thrown at `throwCoded` call sites and the policy
 * table's keys, and folding the fallback into the table would make that equality vacuous.
 */
export const ACTIVATE_ERROR_FALLBACK = Object.freeze({
  status: 500,
  code: 'ACTIVATE_FAILED',
  message: 'Activation failed',
} as const)

/**
 * Closed policy table: every authored activation reason → the status and the message we publish.
 *
 * Typed `Record<ActivateErrorCode, …>`, so adding a reason in `auth/user-activate.ts` without
 * adding a row here is a compile error, and a row here whose key is not an authored reason is a
 * compile error too.
 *
 * Statuses per owner ruling 2026-07-27 (RULED, not proposed):
 *   ACTIVATE_INTEGRATION_INACTIVE → 409, ACTIVATE_RACE → 409, ACTIVATE_SOURCE_MISSING → 409.
 *
 * Messages are authored HERE, not inherited from the thrown Error. The thrown message stays
 * useful for server-side logs; it is simply never part of the response.
 */
const ACTIVATE_ERROR_POLICY_SOURCE: Record<ActivateErrorCode, { status: number; message: string }> = {
  ACTIVATE_USER_REQUIRED: { status: 400, message: 'A target user id is required to activate' },
  ACTIVATE_USER_NOT_FOUND: { status: 404, message: 'User not found' },
  ACTIVATE_NOT_PENDING: { status: 409, message: 'User is not pending activation' },
  // RULED 409: a lost race means another actor already moved the user out of pending — the
  // caller's view of the world is stale, which is a client-visible conflict, not an outage.
  ACTIVATE_RACE: { status: 409, message: 'User is no longer pending activation' },
  ACTIVATE_ALIAS_CONFLICT: { status: 409, message: 'A login identifier is already claimed by another account' },
  ACTIVATE_ALIAS_REQUIRED: { status: 409, message: 'Activation requires at least one usable login identifier' },
  // Infrastructure (a failed durable write), never a client conflict.
  ACTIVATE_ALIAS_FAILED: { status: 500, message: 'Failed to claim login alias during activation' },
  // RULED 409: no linked directory account is a configuration state the caller can fix.
  ACTIVATE_SOURCE_MISSING: { status: 409, message: 'No linked active directory account for activation' },
  ACTIVATE_SOURCE_INACTIVE: { status: 409, message: 'Directory account is inactive; cannot activate' },
  // RULED 409: an inactive integration is likewise configuration, not an outage.
  ACTIVATE_INTEGRATION_INACTIVE: { status: 409, message: 'Directory integration is not active; cannot activate' },
  ACTIVATE_LINK_MISMATCH: { status: 409, message: 'Directory link points to a different user' },
  ACTIVATE_SOURCE_INELIGIBLE: {
    status: 409,
    message: 'Directory source is not eligible for DingTalk SSO activation',
  },
  // 409: membership org is DERIVED from the directory-source integration for every activation
  // mode; a caller-supplied orgId is only ever match-validated, never trusted (closeout review
  // P1 — non-SSO admin activation previously wrote the client's orgId unchecked).
  ACTIVATE_ORG_MISMATCH: {
    status: 409,
    message: 'orgId does not match the directory source integration for this user',
  },
  // 409 (#4833): several ACTIVE sources in different orgs — "derive" has no unique answer, so
  // the caller must name one; refusing beats silently picking the lowest account id.
  ACTIVATE_ORG_AMBIGUOUS: {
    status: 409,
    message: 'Multiple active directory sources in different orgs; orgId is required to disambiguate',
  },
  // 409 (DT-HARDEN-02): a state the caller can fix — activate without the DingTalk grant, let the
  // now-active member sign in with DingTalk once (which records their openId), then grant. (A
  // pending member's scan records nothing: the login activation gate runs before the backfill.)
  ACTIVATE_DINGTALK_OPEN_ID_REQUIRED: {
    status: 409,
    message: 'DingTalk login cannot be granted yet: no DingTalk openId is available for this member (missing DingTalk openId). Activate without the DingTalk grant first, have them sign in with DingTalk once, then enable DingTalk login',
  },
  ACTIVATE_STRICT_CONNECTION: {
    status: 403,
    message: 'SSO activation is closed for this strict directory connection',
  },
  ACTIVATE_CONNECTION_AMBIGUOUS: {
    status: 503,
    message: 'Multiple directory connections include a strict login connection',
  },
  // MO-A3a: the directory source's organization is not the person's home organization.
  ACTIVATE_HOME_ORG_ELSEWHERE: {
    status: 409,
    message: 'The user belongs to another organization, or holds grants and has no home organization. Move their home organization or revoke the grants first.',
  },
}

type ActivatePolicyRow = Readonly<{ status: number; message: string }>

/** A row the holder owns: a fresh frozen copy, never the source object. */
function frozenPolicyRow(row: { status: number; message: string }): ActivatePolicyRow {
  return Object.freeze({ status: row.status, message: row.message })
}

/**
 * Lookup view of the table above. A `Map` rather than an object index: a Map has no prototype
 * chain to borrow from, so a thrown `.code` of `'constructor'` / `'toString'` / `'__proto__'`
 * cannot resolve to a row, and the response path needs no computed property access at all
 * (which keeps the AST scan's "no computed read on the response path" rule strict).
 *
 * OWNER POST-MERGE FINDING (P2, 2026-07-27): this was `new Map(Object.entries(ACTIVATE_ERROR_POLICY))`
 * over an EXPORTED, non-frozen table — so the Map held the very row objects any importer could
 * reach. Owner's executed repro: setting `ACTIVATE_RACE` to 200 plus database text through the
 * public export made `mapActivateError()` return it verbatim, defeating the closure this table
 * exists to build. The source table is now module-private, the Map holds its own frozen copies,
 * and the export is a frozen projection.
 */
const ACTIVATE_ERROR_POLICY_LOOKUP: ReadonlyMap<string, ActivatePolicyRow> = new Map(
  Object.entries(ACTIVATE_ERROR_POLICY_SOURCE).map(([code, row]) => [code, frozenPolicyRow(row)]),
)

/**
 * The published, DEEP-FROZEN projection. Exported only because the closure and mapping tests
 * need to read the table's keys and rows; it is not the object the response path reads, and
 * mutating it changes nothing.
 */
export const ACTIVATE_ERROR_POLICY: Readonly<Record<ActivateErrorCode, ActivatePolicyRow>> =
  Object.freeze(
    Object.fromEntries(
      Object.entries(ACTIVATE_ERROR_POLICY_SOURCE).map(([code, row]) => [code, frozenPolicyRow(row)]),
    ),
  ) as Readonly<Record<ActivateErrorCode, ActivatePolicyRow>>

const UNCONFIRMED_SIGN_IN = (({ status, code, message }) => Object.freeze({ status, code, message }))(
  new AccountLinkRefusedError('LOGIN_IDENTITY_CONFIRMATION_REQUIRED'),
)

/**
 * Error surface for `POST /api/admin/users/:id/activate`.
 *
 * Exported so the contract is testable: before this existed, the mapping lived inline in the
 * handler and nothing asserted it, so re-classifying an infrastructure failure as a client 409
 * was a silent one-line regression.
 *
 * RETRACTION (2026-07-27) — the previous version of this comment claimed two rules, and the
 * second one was false as written:
 *
 *   Old text: "The message is ours too, whenever the code is not. `ACTIVATE_*` messages are
 *   authored in `throwCoded`; everything else is driver text … and is replaced wholesale."
 *
 *   Why it did not hold: the code selecting branch was a PREFIX test
 *   (`rawCode.startsWith('ACTIVATE_')`), not a membership test. So "the code is ours" was only
 *   ever "the code LOOKS like ours". Any thrown or propagated error carrying an
 *   `ACTIVATE_`-shaped string in `.code` — including one that `throwCoded` never authored —
 *   satisfied the prefix, fell past both message special-cases, and reached
 *   `(error as Error)?.message`, publishing raw driver text. Owner's executed repro:
 *   `ACTIVATE_DB_FAILURE -> 500 / ACTIVATE_DB_FAILURE / column "secret_col" does not exist`.
 *   The status branch had the same defect independently: `code.startsWith('ACTIVATE_SOURCE')`
 *   handed 409 to any unauthored `ACTIVATE_SOURCE*` string.
 *
 *   What is true now: the response never reads `error.message` at all — not for authored
 *   reasons, not for unauthored ones. `.code` is the ONLY property read off the thrown value,
 *   and it is matched by exact membership via `ACTIVATE_ERROR_POLICY_LOOKUP.get()` — a `Map`,
 *   which has no prototype chain to borrow from, so `constructor` / `toString` / `__proto__`
 *   resolve to nothing. Everything else, including a well-formed `ACTIVATE_`-looking string,
 *   collapses to `ACTIVATE_ERROR_FALLBACK` — 500 / `ACTIVATE_FAILED` / a fixed generic message.
 *
 * Three layers close this, and each is a different kind of evidence (see
 * `tests/unit/admin-users-activate-error-closure.test.ts` for the standing caveat that the
 * static layers are not behaviour proofs):
 *   1. this exact-membership table at runtime;
 *   2. `ActivateErrorCode` constraining `throwCoded`, so an unauthored reason cannot be thrown;
 *   3. a TypeScript-AST scan of the `throwCoded` call sites, set-equal against this table's keys.
 */
export function mapActivateError(error: unknown): { status: number; code: string; message: string; retryable?: boolean } {
  if (error instanceof UserAccessOutcomeUnknownError) {
    return { status: USER_ACCESS_OUTCOME_UNKNOWN_HTTP_STATUS, code: USER_ACCESS_OUTCOME_UNKNOWN_CODE, message: USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, retryable: false }
  }
  // A wait for the account that ran out: the activation is one transaction, so nothing was written
  // and the request may be submitted again. Fixed constants, like every other branch.
  if (isUserAccessBusyError(error)) {
    return { status: 409, code: USER_ACCESS_BUSY_HTTP_CODE, message: USER_ACCESS_BUSY_MESSAGE, retryable: true }
  }
  // O2-S2: activation writes users (a recovery-authority table). A recovery conflict —
  // the marker 40001, re-raised by activatePendingUser as the named retryable
  // RecoveryConflictError — is a retryable 409, not the ACTIVATE_FAILED 500 fallback.
  // The classifier reads nothing that is published: status/code/message here are fixed
  // constants, so the "never echo driver text" contract holds on this branch too.
  if (classifyRecoveryConflict(error) === 'recovery_conflict') {
    return {
      status: RECOVERY_CONFLICT_HTTP_STATUS,
      code: RECOVERY_CONFLICT_HTTP_CODE,
      message: RECOVERY_CONFLICT_HTTP_MESSAGE,
    }
  }
  const rawCode = (error as { code?: unknown } | null)?.code
  // Not a reason of the activation itself: the permission to sign in that was asked for is the owner's to confirm.
  if (rawCode === UNCONFIRMED_SIGN_IN.code) return { ...UNCONFIRMED_SIGN_IN }
  // Exact membership, never a prefix. `.code` is the only property read off the thrown value.
  if (typeof rawCode === 'string') {
    const policy = ACTIVATE_ERROR_POLICY_LOOKUP.get(rawCode)
    // Spread, not `policy.message`: the response path reads no `message` property anywhere.
    if (policy) return { code: rawCode, ...policy }
  }
  return { ...ACTIVATE_ERROR_FALLBACK }
}

const MAX_BULK_ACTIVATE_ITEMS = 100

type ParsedActivateRequest = Omit<ActivateUserInput, 'adminUserId' | 'actingOrgId'>

type BulkActivateResult =
  | {
      userId: string
      ok: true
      result: ActivateUserResult
    }
  | {
      userId: string
      ok: false
      error: { code: string; message: string; status: number; retryable?: boolean }
    }

function parseOptionalNonEmptyString(
  value: unknown,
  fieldName: string,
): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string' || !value.trim()) {
    throw Object.assign(new Error(`${fieldName} must be a non-empty string or null`), {
      code: 'ACTIVATE_REQUEST_INVALID',
    })
  }
  return value.trim()
}

// MO-A3a: validated as before; the id itself is read as activation reads the source's, so the two compare.
function parseOptionalActivationOrgId(value: unknown): string | null | undefined {
  const parsed = parseOptionalNonEmptyString(value, 'orgId')
  return typeof parsed === 'string' ? activationOrgId(value) : parsed
}

function parseActivateRequest(
  raw: unknown,
  routeUserId?: string,
): ParsedActivateRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('Activation request must be an object'), {
      code: 'ACTIVATE_REQUEST_INVALID',
    })
  }
  const body = raw as Record<string, unknown>
  const rawUserId = routeUserId ?? body.userId
  if (typeof rawUserId !== 'string' || !rawUserId.trim()) {
    throw Object.assign(new Error('userId must be a non-empty string'), {
      code: 'ACTIVATE_REQUEST_INVALID',
    })
  }

  const rawMode = body.mode === undefined ? 'temp_password' : body.mode
  if (!isActivateMode(rawMode)) {
    throw Object.assign(new Error('mode must be temp_password, sso, or admin_no_password'), {
      code: 'ACTIVATE_REQUEST_INVALID',
    })
  }
  const mode: ActivateMode = rawMode

  if (body.temporaryPassword !== undefined && typeof body.temporaryPassword !== 'string') {
    throw Object.assign(new Error('temporaryPassword must be a string'), {
      code: 'ACTIVATE_REQUEST_INVALID',
    })
  }
  if (mode !== 'temp_password' && body.temporaryPassword !== undefined) {
    throw Object.assign(new Error('temporaryPassword is only valid for temp_password mode'), {
      code: 'ACTIVATE_REQUEST_INVALID',
    })
  }
  if (
    body.enableDingTalkGrant !== undefined
    && typeof body.enableDingTalkGrant !== 'boolean'
  ) {
    throw Object.assign(new Error('enableDingTalkGrant must be a boolean'), {
      code: 'ACTIVATE_REQUEST_INVALID',
    })
  }

  return {
    userId: rawUserId.trim(),
    mode,
    temporaryPassword: typeof body.temporaryPassword === 'string'
      ? body.temporaryPassword
      : undefined,
    orgId: parseOptionalActivationOrgId(body.orgId),
    directoryAccountId: parseOptionalNonEmptyString(
      body.directoryAccountId,
      'directoryAccountId',
    ),
    enableDingTalkGrant: body.enableDingTalkGrant === true,
  }
}

function mapActivateRequestError(error: unknown): {
  status: number
  code: string
  message: string
} {
  if ((error as { code?: unknown } | null)?.code === 'ACTIVATE_REQUEST_INVALID') {
    return {
      status: 400,
      code: 'ACTIVATE_REQUEST_INVALID',
      message: (error as Error).message,
    }
  }
  return mapActivateError(error)
}

async function auditActivateSuccess(
  adminUserId: string,
  result: ActivateUserResult,
  mode: ActivateMode,
  source: 'admin_activate' | 'admin_activate_bulk',
): Promise<void> {
  await auditLog({
    actorId: adminUserId,
    actorType: 'user',
    action: 'update',
    resourceType: 'user',
    resourceId: result.userId,
    meta: {
      source,
      mode,
      localPasswordSet: result.localPasswordSet,
      // Boolean only: plaintext passwords and provider identity values are forbidden in audit.
      temporaryPasswordIssued: Boolean(result.temporaryPassword),
      // #4833: with several ACTIVE sources the admin's orgId CHOOSES among orgs — the audit row
      // must record which org the membership actually landed in, or the forensic question
      // "who placed this user in org B" has no answer. An org id is placement, not identity.
      membershipOrgId: result.membershipOrgId,
    },
  })
}

export function adminUsersRouter(): Router {
  const r = Router()
  registerAdminUserRecycleRoutes(r)
  if (openIdReviewEnabled()) {
    r.post('/api/admin/users/dingtalk-openid/review', readOnlyAuthorizationJwtAuth, async (req: Request, res: Response) => {
      if (await ensurePlatformAdmin(req, res)) return handleOpenIdReview(req, res)
    })
  }

  const authorizationOperationFailure = (res: Response, error: unknown, commit: boolean) => {
    if (error instanceof AuthorizationOperationError || error instanceof AuthorizationOperationInvalid || error instanceof OperationAdmissionConflict || error instanceof AuthorizationOperationFenceUnavailable || error instanceof AuthorizationInputContractError) {
      return jsonError(res, error.status, error.code, error.message)
    }
    if (error instanceof PrincipalNotInOrgError) return jsonError(res, error.statusCode, error.code, error.message)
    if (sendIfGrantTargetOutsideOrg(res, error, 'body')) return
    if (error instanceof PlatformActorAuthorityLost) return jsonError(res, 403, 'FORBIDDEN', 'Admin access required')
    return jsonError(res, 503, commit ? 'AUTHORIZATION_OPERATION_OUTCOME_UNKNOWN' : 'AUTHORIZATION_OPERATION_UNAVAILABLE', commit ? 'Operation outcome is unknown; query its receipt.' : 'Authorization operation is unavailable.')
  }
  r.post('/api/admin/authorization-operations/preview', readOnlyAuthorizationJwtAuth, async (req: Request, res: Response) => {
    const actorId = getRequestUserId(req)
    if (!actorId) return jsonError(res, 401, 'UNAUTHENTICATED', 'Authentication required')
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return
    try { return res.json(await previewAuthorizationOperation(actorId, parseAuthorizationOperation(req.body, false), orgId)) }
    catch (error) { return authorizationOperationFailure(res, error, false) }
  })
  r.post('/api/admin/authorization-operations', readOnlyAuthorizationJwtAuth, async (req: Request, res: Response) => {
    const actorId = getRequestUserId(req)
    if (!actorId) return jsonError(res, 401, 'UNAUTHENTICATED', 'Authentication required')
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return
    try { return res.json(await commitAuthorizationOperation(actorId, parseAuthorizationOperation(req.body, true), syncLegacyAdminProfile, orgId)) }
    catch (error) { return authorizationOperationFailure(res, error, true) }
  })
  r.get('/api/admin/authorization-operations/:clientOperationId', readOnlyAuthorizationJwtAuth, async (req: Request, res: Response) => {
    const actorId = getRequestUserId(req)
    if (!actorId) return jsonError(res, 401, 'UNAUTHENTICATED', 'Authentication required')
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return
    try { return res.json(await getAuthorizationOperation(actorId, parseClientOperationId(req.params.clientOperationId), orgId)) }
    catch (error) { return authorizationOperationFailure(res, error, false) }
  })

  r.post('/api/admin/users/batch/create', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    await handleAdminUserBatchCreate(req, res, adminUserId)
  })
  r.post('/api/admin/users/batch/update', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    await handleAdminUserBatchUpdate(req, res, adminUserId)
  })
  r.post('/api/admin/users/batch/disable', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    await handleAdminUserBatchDisable(req, res, adminUserId)
  })
  r.post('/api/admin/users/batch/delete', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    await handleAdminUserBatchDelete(req, res, adminUserId)
  })

  // Display contract only. Write routes still use ensurePlatformAdmin, which may
  // accept a token precheck. This response does not. hasLegacyAdminClaim and the
  // is_admin flag are not live authority. A missing row answers 200 with every
  // flag false, because test-mode auth can synthesize a user that has no row.
  // A live inactive, pending, recycled, or purged account is 401.
  // canManagePermissions is the live user_roles admin membership only.
  // users.role = admin without that membership is a platform admin for scope,
  // and is not permission management.
  r.get('/api/admin/access-capabilities', authenticate, async (req: Request, res: Response) => {
    const userId = getRequestUserId(req)
    if (!userId) return jsonError(res, 401, 'UNAUTHENTICATED', 'Authentication required')

    try {
      const account = await readLiveAccountAuthority(userId)
      if (!account.found) {
        return jsonOk(res, {
          isPlatformAdmin: false,
          canManageScope: false,
          canManagePermissions: false,
          delegableNamespaces: [],
        })
      }
      if (!account.operable) {
        return jsonError(res, 401, 'UNAUTHENTICATED', 'Account is not active')
      }
      const roleIds = await fetchUserRoleIds(userId)
      const isRbacPlatformAdmin = roleIds.includes(PLATFORM_ADMIN_ROLE_ID)
      const isPlatformAdmin = account.role === PLATFORM_ADMIN_ROLE_ID || isRbacPlatformAdmin
      const delegableNamespaces = isPlatformAdmin
        ? []
        : await filterEnabledDelegationNamespaces(query, userId, deriveDelegableNamespaces(roleIds))
      return jsonOk(res, {
        isPlatformAdmin,
        canManageScope: isPlatformAdmin || delegableNamespaces.length > 0,
        canManagePermissions: isRbacPlatformAdmin,
        ...(isMultiOrgStrict() ? { multiOrgStrict: true } : {}),
        delegableNamespaces,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ACCESS_CAPABILITIES_FAILED', 'Failed to read access capabilities', error)
    }
  })

  r.get('/api/admin/role-delegation/summary', authenticate, async (req: Request, res: Response) => {
    const delegation = await ensureRoleDelegationAdmin(req, res)
    if (!delegation) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const [roleCatalog, scopeAssignments, groupAssignments] = await Promise.all([
        fetchDelegatedRoleCatalog(
          delegation.isPlatformAdmin ? undefined : delegation.delegableNamespaces,
          { authenticatedTenantId: orgId, isAdminRole: delegation.isPlatformAdmin },
        ),
        delegation.isPlatformAdmin
          ? Promise.resolve([])
          : fetchDelegatedScopeAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
        delegation.isPlatformAdmin
          ? Promise.resolve([])
          : fetchDelegatedGroupAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
      ])
      return jsonOk(res, {
        actorId: delegation.actorId,
        isPlatformAdmin: delegation.isPlatformAdmin,
        delegableNamespaces: delegation.delegableNamespaces,
        exactDepartmentScopeAvailable: isDelegatedScopeExactDepartmentEnabled(),
        roleCatalog,
        scopeAssignments,
        groupAssignments,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_SUMMARY_FAILED', 'Failed to load delegated role summary', error)
    }
  })

  r.get('/api/admin/role-delegation/departments', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const q = String(req.query.q || '').trim()
      const items = await fetchDelegatedDepartmentCatalog(orgId, q)
      return jsonOk(res, {
        actorId: adminUserId,
        items,
        query: q,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_DEPARTMENT_LIST_FAILED', 'Failed to list delegation departments', error)
    }
  })

  r.get('/api/admin/role-delegation/member-groups', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const q = String(req.query.q || '').trim()
      const page = listPage(req.query)
      const items = await fetchPlatformMemberGroups(orgId, q, page)
      const bounded = pageOf(items, page)
      return jsonOk(res, {
        actorId: adminUserId,
        ...(orgId ? { items: bounded.rows, hasMore: bounded.hasMore } : { items }),
        query: q,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'PLATFORM_MEMBER_GROUP_LIST_FAILED', 'Failed to list platform member groups', error)
    }
  })

  r.post('/api/admin/role-delegation/member-groups', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const name = sanitizeScopeTemplateText(req.body?.name, 100)
      const description = sanitizeScopeTemplateText(req.body?.description, 255)
      if (!name) return jsonError(res, 400, 'GROUP_NAME_REQUIRED', 'name is required')

      const created = await query<{ id: string }>(
        `INSERT INTO platform_member_groups (
           name, description, created_by, updated_by, created_at, updated_at${orgId ? ', org_id' : ''}
         )
         VALUES ($1, NULLIF($2, ''), $3, $3, NOW(), NOW()${orgId ? ', $4' : ''})
         RETURNING id`,
        orgId ? [name, description, adminUserId, orgId] : [name, description, adminUserId],
      )

      const item = await fetchPlatformMemberGroupDetail(orgId, created.rows[0].id)
      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'create',
        resourceType: 'platform-member-group',
        resourceId: `group:${created.rows[0].id}`,
        meta: {
          name,
        },
      })

      return jsonOk(res, {
        actorId: adminUserId,
        item,
      })
    } catch (error) {
      if (isDatabaseUniqueConstraintError(error)) {
        return jsonError(res, 409, 'PLATFORM_MEMBER_GROUP_NAME_CONFLICT', 'Platform member group name already exists')
      }
      return sendAdminUsersServerFailure(req, res, 'PLATFORM_MEMBER_GROUP_CREATE_FAILED', 'Failed to create platform member group', error)
    }
  })

  r.get('/api/admin/role-delegation/member-groups/:groupId', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const groupId = String(req.params.groupId || '').trim()
      if (!groupId) return jsonError(res, 400, 'GROUP_ID_REQUIRED', 'groupId is required')

      const item = await fetchPlatformMemberGroupDetail(orgId, groupId, listPage(req.query))
      if (!item) return jsonError(res, 404, 'PLATFORM_MEMBER_GROUP_NOT_FOUND', 'Platform member group not found')

      return jsonOk(res, {
        actorId: adminUserId,
        item,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'PLATFORM_MEMBER_GROUP_READ_FAILED', 'Failed to load platform member group', error)
    }
  })

  r.get('/api/admin/role-delegation/scope-templates', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const q = String(req.query.q || '').trim()
      const page = listPage(req.query)
      const items = await fetchDelegatedScopeTemplates(orgId, q, page)
      const bounded = pageOf(items, page)
      return jsonOk(res, {
        actorId: adminUserId,
        ...(orgId ? { items: bounded.rows, hasMore: bounded.hasMore } : { items }),
        query: q,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_SCOPE_TEMPLATE_LIST_FAILED', 'Failed to list scope templates', error)
    }
  })

  r.post('/api/admin/role-delegation/scope-templates', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const name = sanitizeScopeTemplateText(req.body?.name, 100)
      const description = sanitizeScopeTemplateText(req.body?.description, 255)
      if (!name) return jsonError(res, 400, 'TEMPLATE_NAME_REQUIRED', 'name is required')

      const created = await query<{ id: string }>(
        `INSERT INTO delegated_role_scope_templates (
           name, description, created_by, updated_by, created_at, updated_at
         )
         VALUES ($1, NULLIF($2, ''), $3, $3, NOW(), NOW())
         RETURNING id`,
        [name, description, adminUserId],
      )

      const template = await fetchDelegatedScopeTemplateDetail(orgId, created.rows[0].id)
      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'create',
        resourceType: 'delegated-admin-scope-template',
        resourceId: `template:${created.rows[0].id}`,
        meta: {
          name,
        },
      })

      return jsonOk(res, {
        actorId: adminUserId,
        item: template,
      })
    } catch (error) {
      if (isDatabaseUniqueConstraintError(error)) {
        return jsonError(res, 409, 'ROLE_DELEGATION_SCOPE_TEMPLATE_NAME_CONFLICT', 'Scope template name already exists')
      }
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_SCOPE_TEMPLATE_CREATE_FAILED', 'Failed to create scope template', error)
    }
  })

  r.get('/api/admin/role-delegation/scope-templates/:templateId', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const templateId = String(req.params.templateId || '').trim()
      if (!templateId) return jsonError(res, 400, 'TEMPLATE_ID_REQUIRED', 'templateId is required')

      const item = await fetchDelegatedScopeTemplateDetail(orgId, templateId)
      if (!item) return jsonError(res, 404, 'ROLE_DELEGATION_SCOPE_TEMPLATE_NOT_FOUND', 'Scope template not found')

      return jsonOk(res, {
        actorId: adminUserId,
        item,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_SCOPE_TEMPLATE_READ_FAILED', 'Failed to load scope template', error)
    }
  })

  r.post('/api/admin/role-delegation/scope-templates/:templateId/departments/:action(assign|unassign)', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const templateId = String(req.params.templateId || '').trim()
      const action = String(req.params.action || '').trim()
      const directoryDepartmentId = String(req.body?.directoryDepartmentId || '').trim()
      if (!templateId) return jsonError(res, 400, 'TEMPLATE_ID_REQUIRED', 'templateId is required')
      if (!directoryDepartmentId) return jsonError(res, 400, 'DIRECTORY_DEPARTMENT_REQUIRED', 'directoryDepartmentId is required')
      const includeChildrenIntent = action === 'assign' ? readIncludeChildrenIntent(req.body) : { kind: 'omitted' as const }
      if (includeChildrenIntent.kind === 'invalid') {
        return jsonError(res, 400, 'INCLUDE_CHILDREN_INVALID', 'includeChildren must be a boolean')
      }
      if (refuseExplicitExactDepartment(res, action, includeChildrenIntent)) return

      const templateExists = await findDelegatedScopeTemplate(templateId, orgId)
      if (!templateExists.rows.length) {
        return jsonError(res, 404, 'ROLE_DELEGATION_SCOPE_TEMPLATE_NOT_FOUND', 'Scope template not found')
      }

      if (action === 'assign') {
        const department = await query<{ id: string }>(
          `SELECT id
           FROM directory_departments
           WHERE id = $1
             AND is_active = true${orgId ? ' AND integration_id IN (SELECT id FROM directory_integrations WHERE org_id = $2)' : ''}
           LIMIT 1`,
          orgId ? [directoryDepartmentId, orgId] : [directoryDepartmentId],
        )
        if (!department.rows.length) {
          return jsonError(res, 404, 'DIRECTORY_DEPARTMENT_NOT_FOUND', 'Directory department not found')
        }
      }

      const written = await transaction(async (client) => {
        // updated_by references users.id. Lock the actor before the template,
        // matching apply, so the later FK check cannot invert that lock order.
        const subjects = await lockSharedAccessSubjects(client, [adminUserId])
        await assertPlatformActorAuthority(client, subjects.get(adminUserId))
        const templateHeld = await lockDelegatedScopeTemplate(client, templateId, orgId)
        if (!templateHeld) return { missing: true as const }
        const stored = await readStoredTemplateIncludeChildren(client, templateId, directoryDepartmentId)
        let persisted: boolean | null = null
        if (action === 'assign') {
          const decision = resolveDelegatedIncludeChildrenWrite({
            intent: includeChildrenIntent,
            existingIncludeChildren: stored,
            exactDepartmentEnabled: isDelegatedScopeExactDepartmentEnabled(),
          })
          if (decision.outcome === 'refuse') return { missing: false as const, refused: true as const }
          persisted = decision.includeChildren
          await client.query(
            `INSERT INTO delegated_role_scope_template_departments (
               template_id, directory_department_id, include_children, created_at
             )
             VALUES ($1, $2, $3, NOW())
             ON CONFLICT (template_id, directory_department_id)
             DO UPDATE SET include_children = EXCLUDED.include_children`,
            [templateId, directoryDepartmentId, persisted],
          )
        } else {
          persisted = stored
          await client.query(
            `DELETE FROM delegated_role_scope_template_departments
             WHERE template_id = $1
               AND directory_department_id = $2`,
            [templateId, directoryDepartmentId],
          )
        }
        await client.query(
          `UPDATE delegated_role_scope_templates
           SET updated_by = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [templateId, adminUserId],
        )
        return { missing: false as const, refused: false as const, persisted }
      })
      if (written.missing) {
        return jsonError(res, 404, 'ROLE_DELEGATION_SCOPE_TEMPLATE_NOT_FOUND', 'Scope template not found')
      }
      if (written.refused) return exactDepartmentDisabled(res)

      const item = await fetchDelegatedScopeTemplateDetail(orgId, templateId)
      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: action === 'assign' ? 'grant' : 'revoke',
        resourceType: 'delegated-admin-scope-template',
        resourceId: `template:${templateId}:${directoryDepartmentId}`,
        meta: {
          templateId,
          directoryDepartmentId,
          ...includeChildrenAuditFields(written.persisted),
        },
      })

      return jsonOk(res, {
        actorId: adminUserId,
        item,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_SCOPE_TEMPLATE_UPDATE_FAILED', 'Failed to update scope template departments', error)
    }
  })

  r.post('/api/admin/role-delegation/scope-templates/:templateId/member-groups/:action(assign|unassign)', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const templateId = String(req.params.templateId || '').trim()
      const action = String(req.params.action || '').trim()
      const groupId = String(req.body?.groupId || '').trim()
      if (!templateId) return jsonError(res, 400, 'TEMPLATE_ID_REQUIRED', 'templateId is required')
      if (!groupId) return jsonError(res, 400, 'GROUP_ID_REQUIRED', 'groupId is required')

      const [templateExists, groupExists] = await Promise.all([
        findDelegatedScopeTemplate(templateId, orgId),
        findMemberGroup(groupId, orgId),
      ])
      if (!templateExists.rows.length) {
        return jsonError(res, 404, 'ROLE_DELEGATION_SCOPE_TEMPLATE_NOT_FOUND', 'Scope template not found')
      }
      if (!groupExists.rows.length) {
        return jsonError(res, 404, 'PLATFORM_MEMBER_GROUP_NOT_FOUND', 'Platform member group not found')
      }

      const linked = await transaction(async (client) => {
        const subjects = await lockSharedAccessSubjects(client, [adminUserId])
        await assertPlatformActorAuthority(client, subjects.get(adminUserId))
        const templateHeld = await lockDelegatedScopeTemplate(client, templateId, orgId)
        if (!templateHeld) return false
        if (action === 'assign') {
          await client.query(
            `INSERT INTO delegated_role_scope_template_member_groups (
               template_id, group_id, created_at
             )
             VALUES ($1, $2, NOW())
             ON CONFLICT DO NOTHING`,
            [templateId, groupId],
          )
        } else {
          await client.query(
            `DELETE FROM delegated_role_scope_template_member_groups
             WHERE template_id = $1
               AND group_id = $2`,
            [templateId, groupId],
          )
        }
        await client.query(
          `UPDATE delegated_role_scope_templates
           SET updated_by = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [templateId, adminUserId],
        )
        return true
      })
      if (!linked) {
        return jsonError(res, 404, 'ROLE_DELEGATION_SCOPE_TEMPLATE_NOT_FOUND', 'Scope template not found')
      }

      const item = await fetchDelegatedScopeTemplateDetail(orgId, templateId)
      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: action === 'assign' ? 'grant' : 'revoke',
        resourceType: 'delegated-admin-scope-template',
        resourceId: `template:${templateId}:group:${groupId}`,
        meta: {
          templateId,
          groupId,
        },
      })

      return jsonOk(res, {
        actorId: adminUserId,
        item,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_SCOPE_TEMPLATE_GROUP_UPDATE_FAILED', 'Failed to update scope template member groups', error)
    }
  })

  r.get('/api/admin/role-delegation/users/:userId/scopes', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')

      const [profile, roleIds, scopeAssignments, groupAssignments] = await Promise.all([
        fetchUserProfile(userId, orgId),
        fetchUserRoleIds(userId),
        fetchDelegatedScopeAssignments(orgId, userId),
        fetchDelegatedGroupAssignments(orgId, userId),
      ])
      if (!profile) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const adminNamespaces = deriveDelegableNamespaces(roleIds)

      return jsonOk(res, {
        actorId: adminUserId,
        user: profile,
        adminNamespaces,
        scopeAssignments: scopeAssignments.filter((scope) => adminNamespaces.includes(scope.namespace)),
        groupAssignments: groupAssignments.filter((assignment) => adminNamespaces.includes(assignment.namespace)),
        ...(isDelegatedScopeActivationEnabled()
          ? { scopeActivations: await readDelegationActivations(query, adminUserId, userId, adminNamespaces, orgId) }
          : {}),
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_SCOPE_READ_FAILED', 'Failed to load delegated admin scopes', error)
    }
  })

  r.post('/api/admin/role-delegation/users/:userId/scopes/activation', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return
    if (!isDelegatedScopeActivationEnabled()) {
      return jsonError(res, 403, 'ROLE_DELEGATION_ACTIVATION_DISABLED', 'Delegation activation changes are unavailable')
    }

    const userId = String(req.params.userId || '').trim()
    const namespace = typeof req.body?.namespace === 'string' ? req.body.namespace.trim() : ''
    const enabled: unknown = req.body?.enabled
    const expectedVersion: unknown = req.body?.expectedVersion
    if (!userId || !namespace || typeof enabled !== 'boolean' ||
        typeof expectedVersion !== 'string' || !/^v1:[0-9a-f]{64}$/.test(expectedVersion)) {
      return jsonError(res, 400, 'ROLE_DELEGATION_ACTIVATION_INVALID', 'Namespace, boolean enabled and scope version are required')
    }

    try {
      if (orgId && !await fetchUserProfile(userId, orgId)) return jsonError(res, 404, 'NOT_FOUND', 'User not found')
      const updated = await transaction(async (client) => {
        const subjects = await lockSharedAccessSubjects(client, [userId, adminUserId])
        await assertGrantTargets(client.query, orgId, [userId])
        requireWritableTarget(subjects, userId)
        await assertPlatformActorAuthority(client, subjects.get(adminUserId))
        const namespaces = deriveDelegableNamespaces(await fetchUserRoleIds(userId, client))
        if (!namespaces.includes(namespace)) return false
        const [current] = await readDelegationActivations(client.query, adminUserId, userId, [namespace], orgId)
        if (!current || current.version !== expectedVersion) {
          throw new DelegationActivationConflict('ROLE_DELEGATION_ACTIVATION_CONFLICT')
        }
        if (enabled && !current.hasConfiguredScope) {
          throw new DelegationActivationConflict('ROLE_DELEGATION_ACTIVATION_SCOPE_REQUIRED')
        }
        await writeDelegationActivation(client.query, userId, namespace, enabled)
        const audit = await client.query(
          `INSERT INTO audit_logs (
             event_type, event_category, event_severity, resource_type, resource_id, action, action_details, org_id, org_attribution
           ) VALUES (
             'UPDATE', 'SECURITY', 'INFO', 'delegated-admin-activation', $1, $2,
             jsonb_build_object('userId', $3::text, 'namespace', $4::text, 'adminUserId', $5::text, 'enabled', $6::boolean),
             $7, CASE WHEN $7::text IS NULL THEN 'legacy' ELSE 'org' END
           ) RETURNING id`,
          [`${userId}:${namespace}`, enabled ? 'enable' : 'disable', userId, namespace, adminUserId, enabled, sessionAuditOrg()],
        )
        if (audit.rows.length !== 1) throw new Error('DELEGATED_SCOPE_ACTIVATION_AUDIT_NOT_CONFIRMED')
        return true
      })
      if (!updated) {
        return jsonError(res, 409, 'ROLE_DELEGATION_NAMESPACE_NOT_HELD', 'Selected user does not hold that delegated admin namespace')
      }
      return jsonOk(res, { actorId: adminUserId, userId, namespace, enabled })
    } catch (error) {
      if (error instanceof DelegationActivationConflict) return jsonError(res, 409, error.code, error.message)
      if (error instanceof PlatformActorAuthorityLost) return jsonError(res, 403, error.code, error.message)
      if (error instanceof AccessGraphUserUnavailableError) {
        return error.code === 'NOT_FOUND'
          ? jsonError(res, 404, 'NOT_FOUND', 'User not found')
          : jsonError(res, 409, 'USER_IN_RECYCLE_BIN', '账号在回收站中，请先恢复后再修改权限')
      }
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_ACTIVATION_FAILED', 'Failed to update delegated admin activation', error)
    }
  })

  r.post('/api/admin/role-delegation/users/:userId/scopes/:action(assign|unassign)', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      const action = String(req.params.action || '').trim()
      const namespace = String(req.body?.namespace || '').trim()
      const directoryDepartmentId = String(req.body?.directoryDepartmentId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!namespace) return jsonError(res, 400, 'NAMESPACE_REQUIRED', 'namespace is required')
      if (!directoryDepartmentId) return jsonError(res, 400, 'DIRECTORY_DEPARTMENT_REQUIRED', 'directoryDepartmentId is required')
      const includeChildrenIntent = action === 'assign' ? readIncludeChildrenIntent(req.body) : { kind: 'omitted' as const }
      if (includeChildrenIntent.kind === 'invalid') {
        return jsonError(res, 400, 'INCLUDE_CHILDREN_INVALID', 'includeChildren must be a boolean')
      }
      if (refuseExplicitExactDepartment(res, action, includeChildrenIntent)) return

      const [profile, roleIds] = await Promise.all([
        fetchUserProfile(userId, orgId),
        fetchUserRoleIds(userId),
      ])
      if (!profile) return jsonError(res, 404, 'NOT_FOUND', 'User not found')
      await assertGrantTargets(query, orgId, [userId])

      const previewNamespaces = deriveDelegableNamespaces(roleIds)
      if (action === 'assign' && !previewNamespaces.includes(namespace)) {
        return jsonError(res, 409, 'ROLE_DELEGATION_NAMESPACE_NOT_HELD', 'Selected user does not hold that delegated admin namespace')
      }

      if (action === 'assign') {
        const department = await query<{ id: string }>(
          `SELECT id
           FROM directory_departments
           WHERE id = $1
             AND is_active = true${orgId ? ` AND ${directoryDepartmentInOrgSql('id', '$2')}` : ''}
           LIMIT 1`,
          orgId ? [directoryDepartmentId, orgId] : [directoryDepartmentId],
        )
        if (!department.rows.length) {
          return jsonError(res, 404, 'DIRECTORY_DEPARTMENT_NOT_FOUND', 'Directory department not found')
        }
      }

      const locked = await writeDelegatedAdminScopeCommand({
        orgId,
        actorId: adminUserId,
        userId,
        action: action === 'assign' ? 'assign' : 'unassign',
        namespace,
        directoryDepartmentId,
        includeChildrenIntent,
      })
      if (locked.refused === 'namespace') {
        return jsonError(res, 409, 'ROLE_DELEGATION_NAMESPACE_NOT_HELD', 'Selected user does not hold that delegated admin namespace')
      }
      if (locked.refused === 'exact') return exactDepartmentDisabled(res)
      const adminNamespaces = locked.adminNamespaces

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: action === 'assign' ? 'grant' : 'revoke',
        resourceType: 'delegated-admin-scope',
        resourceId: `${userId}:${namespace}:${directoryDepartmentId}`,
        meta: {
          userId,
          namespace,
          directoryDepartmentId,
          ...includeChildrenAuditFields(locked.persisted),
        },
      })

      const [scopeAssignments, groupAssignments] = await Promise.all([
        fetchDelegatedScopeAssignments(orgId, userId),
        fetchDelegatedGroupAssignments(orgId, userId),
      ])
      return jsonOk(res, {
        actorId: adminUserId,
        user: profile,
        adminNamespaces,
        scopeAssignments,
        groupAssignments,
      })
    } catch (error) {
      if (error instanceof DelegationActivationConflict) return jsonError(res, 409, error.code, error.message)
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_SCOPE_UPDATE_FAILED', 'Failed to update delegated admin scope', error)
    }
  })

  r.post('/api/admin/role-delegation/users/:userId/scope-groups/:action(assign|unassign)', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      const action = String(req.params.action || '').trim()
      const namespace = String(req.body?.namespace || '').trim()
      const groupId = String(req.body?.groupId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!namespace) return jsonError(res, 400, 'NAMESPACE_REQUIRED', 'namespace is required')
      if (!groupId) return jsonError(res, 400, 'GROUP_ID_REQUIRED', 'groupId is required')

      const held = action === 'unassign' && orgId !== undefined && await hasGroupScope(query, orgId, userId, groupId, namespace)
      const [profile, roleIds, groupRow] = await Promise.all([
        fetchUserProfile(userId, held ? undefined : orgId),
        fetchUserRoleIds(userId),
        findMemberGroup(groupId, orgId),
      ])
      if (!profile) return jsonError(res, 404, 'NOT_FOUND', 'User not found')
      if (!held) await assertGrantTargets(query, orgId, [userId])
      if (!groupRow.rows.length) return jsonError(res, 404, 'PLATFORM_MEMBER_GROUP_NOT_FOUND', 'Platform member group not found')

      const previewNamespaces = deriveDelegableNamespaces(roleIds)
      if (action === 'assign' && !previewNamespaces.includes(namespace)) {
        return jsonError(res, 409, 'ROLE_DELEGATION_NAMESPACE_NOT_HELD', 'Selected user does not hold that delegated admin namespace')
      }

      const locked = await writeDelegatedAdminMemberGroupsCommand({
        orgId,
        actorId: adminUserId,
        userId,
        action: action === 'assign' ? 'assign' : 'unassign',
        namespace,
        groupId,
      })
      if (locked.refused === 'missing-group') {
        return jsonError(res, 404, 'PLATFORM_MEMBER_GROUP_NOT_FOUND', 'Platform member group not found')
      }
      if (locked.refused) {
        return jsonError(res, 409, 'ROLE_DELEGATION_NAMESPACE_NOT_HELD', 'Selected user does not hold that delegated admin namespace')
      }
      const adminNamespaces = locked.adminNamespaces

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: action === 'assign' ? 'grant' : 'revoke',
        resourceType: 'delegated-admin-group-scope',
        resourceId: `${userId}:${namespace}:group:${groupId}`,
        meta: {
          userId,
          namespace,
          groupId,
        },
      })

      // Of somebody at home elsewhere the answer says nothing.
      const atHome = (await keepGrantTargets(query, orgId, [userId])).length > 0
      const [scopeAssignments, groupAssignments] = await Promise.all([
        atHome ? fetchDelegatedScopeAssignments(orgId, userId) : [],
        fetchDelegatedGroupAssignments(orgId, userId),
      ])

      return jsonOk(res, {
        actorId: adminUserId,
        user: atHome ? profile : { id: userId },
        adminNamespaces: atHome ? adminNamespaces : [],
        scopeAssignments,
        groupAssignments,
      })
    } catch (error) {
      if (error instanceof DelegationActivationConflict) return jsonError(res, 409, error.code, error.message)
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_GROUP_SCOPE_UPDATE_FAILED', 'Failed to update delegated admin member-group scope', error)
    }
  })

  r.post('/api/admin/role-delegation/users/:userId/member-groups/:action(assign|unassign)', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      const action = String(req.params.action || '').trim()
      const groupId = String(req.body?.groupId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!groupId) return jsonError(res, 400, 'GROUP_ID_REQUIRED', 'groupId is required')

      const held = action === 'unassign' && orgId !== undefined && await isInMemberGroup(query, orgId, userId, groupId)
      const [profile, groupRow] = await Promise.all([
        fetchUserProfile(userId, held ? undefined : orgId),
        findMemberGroup(groupId, orgId),
      ])
      if (!profile) return jsonError(res, 404, 'NOT_FOUND', 'User not found')
      if (!held) await assertGrantTargets(query, orgId, [userId])
      if (!groupRow.rows.length) return jsonError(res, 404, 'PLATFORM_MEMBER_GROUP_NOT_FOUND', 'Platform member group not found')

      await transaction(async (client) => {
        const subjects = await lockSharedAccessSubjects(client, [userId, adminUserId])
        requireWritableTarget(subjects, userId)
        await assertPlatformActorAuthority(client, subjects.get(adminUserId))
        if (orgId && (action === 'assign' || !await isInMemberGroup(client.query, orgId, userId, groupId))) {
          if (!await isActiveMember(client.query, userId, orgId)) throw new AccessGraphUserUnavailableError('NOT_FOUND')
          await assertGrantTargets(client.query, orgId, [userId])
        }
        if (action === 'assign') {
          await client.query(
            `INSERT INTO platform_member_group_members (group_id, user_id, created_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT DO NOTHING`,
            [groupId, userId],
          )
        } else {
          await client.query(
            `DELETE FROM platform_member_group_members
             WHERE group_id = $1
               AND user_id = $2`,
            [groupId, userId],
          )
        }
      })

      // Of somebody at home elsewhere the answer says nothing.
      const atHome = (await keepGrantTargets(query, orgId, [userId])).length > 0
      const [snapshot, memberGroups] = await Promise.all([
        atHome ? fetchUserAccessSnapshot(userId) : null,
        fetchPlatformMemberGroupMembershipsForUser(orgId, userId),
      ])

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: action === 'assign' ? 'grant' : 'revoke',
        resourceType: 'platform-member-group',
        resourceId: `${groupId}:${userId}`,
        meta: {
          groupId,
          userId,
        },
      })

      return jsonOk(res, {
        actorId: adminUserId,
        user: snapshot?.user ?? (atHome ? profile : { id: userId }),
        roles: snapshot?.roles ?? [],
        permissions: snapshot?.permissions ?? [],
        isAdmin: snapshot?.isAdmin ?? false,
        memberGroups,
      })
    } catch (error) {
      if (sendIfRecoveryAuthorityBusy(res, error)) return
      return sendAdminUsersServerFailure(req, res, 'PLATFORM_MEMBER_GROUP_MEMBER_UPDATE_FAILED', 'Failed to update platform member group membership', error)
    }
  })

  r.post('/api/admin/role-delegation/users/:userId/scope-templates/apply', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      const namespace = String(req.body?.namespace || '').trim()
      const templateId = String(req.body?.templateId || '').trim()
      const mode = String(req.body?.mode || 'replace').trim().toLowerCase()
      const expectedScopeVersion = req.body?.expectedScopeVersion
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!namespace) return jsonError(res, 400, 'NAMESPACE_REQUIRED', 'namespace is required')
      if (!templateId) return jsonError(res, 400, 'TEMPLATE_ID_REQUIRED', 'templateId is required')
      if (mode !== 'replace' && mode !== 'merge') return jsonError(res, 400, 'ROLE_DELEGATION_SCOPE_TEMPLATE_MODE_INVALID', 'mode must be replace or merge')
      if (expectedScopeVersion !== undefined && (typeof expectedScopeVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedScopeVersion))) {
        return jsonError(res, 400, 'ROLE_DELEGATION_SCOPE_TEMPLATE_VERSION_INVALID', 'Invalid scope template version')
      }

      const [profile, roleIds] = await Promise.all([
        fetchUserProfile(userId, orgId),
        fetchUserRoleIds(userId),
      ])
      if (!profile) return jsonError(res, 404, 'NOT_FOUND', 'User not found')
      await assertGrantTargets(query, orgId, [userId])

      const previewNamespaces = deriveDelegableNamespaces(roleIds)
      if (!previewNamespaces.includes(namespace)) {
        return jsonError(res, 409, 'ROLE_DELEGATION_NAMESPACE_NOT_HELD', 'Selected user does not hold that delegated admin namespace')
      }

      const locked = await applyDelegatedScopeTemplateCommand({
        orgId,
        actorId: adminUserId,
        userId,
        namespace,
        templateId,
        mode,
        expectedScopeVersion,
      })
      if (locked.refused === 'namespace') {
        return jsonError(res, 409, 'ROLE_DELEGATION_NAMESPACE_NOT_HELD', 'Selected user does not hold that delegated admin namespace')
      }
      if (locked.refused === 'missing-template') {
        return jsonError(res, 404, 'ROLE_DELEGATION_SCOPE_TEMPLATE_NOT_FOUND', 'Scope template not found')
      }
      if (locked.refused === 'template-changed') {
        return jsonError(res, 409, 'ROLE_DELEGATION_SCOPE_TEMPLATE_CHANGED', 'Scope template changed. Reload the template before applying it.')
      }
      if (locked.refused === 'empty') {
        return jsonError(res, 409, 'ROLE_DELEGATION_SCOPE_TEMPLATE_EMPTY', 'Scope template has no departments or member groups to apply')
      }
      if (locked.refused === 'exact') return exactDepartmentDisabled(res)
      const adminNamespaces = locked.adminNamespaces

      const [scopeAssignments, groupAssignments] = await Promise.all([
        fetchDelegatedScopeAssignments(orgId, userId),
        fetchDelegatedGroupAssignments(orgId, userId),
      ])
      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'grant',
        resourceType: 'delegated-admin-scope-template',
        resourceId: `${userId}:${namespace}:template:${templateId}`,
        meta: {
          userId,
          namespace,
          templateId,
          mode,
          departmentCount: locked.departments.length,
          memberGroupCount: locked.memberGroups.length,
          includeChildrenSemantics: locked.departments.map((department) => ({
            directoryDepartmentId: department.directoryDepartmentId,
            includeChildren: department.includeChildren,
            semantics: describeIncludeChildren(department.includeChildren),
          })),
        },
      })

      return jsonOk(res, {
        actorId: adminUserId,
        user: profile,
        adminNamespaces,
        scopeAssignments: scopeAssignments.filter((scope) => adminNamespaces.includes(scope.namespace)),
        groupAssignments: groupAssignments.filter((assignment) => adminNamespaces.includes(assignment.namespace)),
      })
    } catch (error) {
      if (error instanceof DelegationActivationConflict) return jsonError(res, 409, error.code, error.message)
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_SCOPE_TEMPLATE_APPLY_FAILED', 'Failed to apply scope template', error)
    }
  })

  r.get('/api/admin/role-delegation/users', authenticate, async (req: Request, res: Response) => {
    const delegation = await ensureRoleDelegationAdmin(req, res)
    if (!delegation) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const q = String(req.query.q || '').trim()
      const includeIneligible = String(req.query.includeIneligible || '') === 'true'
      const { page, pageSize, offset } = parsePagination(req.query as Record<string, unknown>, {
        defaultPage: 1,
        defaultPageSize: 20,
        maxPageSize: 100,
      })

      const [scopeAssignments, groupAssignments, scopedList] = delegation.isPlatformAdmin
        ? await Promise.all([
          Promise.resolve([]),
          Promise.resolve([]),
          (async () => {
            const term = q ? `%${q}%` : '%'
            const filter = q
              ? 'WHERE deleted_at IS NULL AND (COALESCE(email, \'\') ILIKE $1 OR COALESCE(username, \'\') ILIKE $1 OR name ILIKE $1 OR COALESCE(mobile, \'\') ILIKE $1 OR COALESCE(employee_no, \'\') ILIKE $1 OR COALESCE(department, \'\') ILIKE $1 OR id ILIKE $1)'
              : 'WHERE deleted_at IS NULL'
            const params: unknown[] = q ? [term] : []
            const where = filter + orgRosterCondition(req, 'users.id', params)
            const countSql = `SELECT COUNT(*)::int AS c FROM users ${where}`
            const listSql = `
              SELECT ${ADMIN_USER_PROFILE_SELECT}
              FROM users
              ${where}
              ORDER BY created_at DESC, id ASC
              LIMIT $${params.length + 1} OFFSET $${params.length + 2}
            `

            const count = await query<{ c: number }>(countSql, params.length ? params : undefined)
            const list = await query<AdminUserProfile>(listSql, [...params, pageSize, offset])
            return {
              total: count.rows[0]?.c ?? 0,
              items: list.rows,
            }
          })(),
        ])
        : await Promise.all([
          fetchDelegatedScopeAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
          fetchDelegatedGroupAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
          fetchScopedDelegationUsers(orgId, delegation.actorId, delegation.delegableNamespaces, q, pageSize, offset),
        ])

      // Platform admin already lists the directory. The flag does not add grey rows
      // or a selectable marker there. A grey-query failure keeps the authorized page.
      let items: Array<AdminUserProfile & { selectable?: true } | IneligibleDelegationUser> = scopedList.items
      if (includeIneligible && !delegation.isPlatformAdmin) {
        const authorized = scopedList.items.map((item) => ({ ...item, selectable: true as const }))
        items = authorized
        // Member-only scopes have no department integration to prove. Leave the
        // authorized page alone instead of guessing a directory bound.
        if (scopeAssignments.length > 0) {
          try {
            const grey = await fetchIneligibleDelegationUsers(
              delegation.actorId,
              delegation.delegableNamespaces,
              orgId ?? readAuthenticatedTenantId(req),
              q,
              pageSize,
            )
            items = [...authorized, ...grey]
          } catch {
            items = authorized
          }
        }
      }

      return jsonOk(res, {
        items,
        page,
        pageSize,
        total: scopedList.total,
        actorId: delegation.actorId,
        isPlatformAdmin: delegation.isPlatformAdmin,
        delegableNamespaces: delegation.delegableNamespaces,
        scopeAssignments,
        groupAssignments,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_USER_LIST_FAILED', 'Failed to list delegation users', error)
    }
  })

  r.get('/api/admin/role-delegation/users/:userId/access', authenticate, async (req: Request, res: Response) => {
    const delegation = await ensureRoleDelegationAdmin(req, res)
    if (!delegation) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      // Strict mode: a person of another organization is answered like nobody, before the scope is looked at.
      if (orgId && !await fetchUserProfile(userId, orgId)) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const [scopeAssignments, groupAssignments] = delegation.isPlatformAdmin
        ? await Promise.all([Promise.resolve([]), Promise.resolve([])])
        : await Promise.all([
          fetchDelegatedScopeAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
          fetchDelegatedGroupAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
        ])
      if (!delegation.isPlatformAdmin && !hasDelegatedAudienceAssignments(scopeAssignments, groupAssignments)) {
        return jsonError(res, 403, 'ROLE_DELEGATION_SCOPE_REQUIRED', 'No delegated department or member-group scope is configured for your plugin admin role')
      }
      if (!delegation.isPlatformAdmin) {
        const allowed = await isUserWithinDelegatedScope(delegation.actorId, delegation.delegableNamespaces, userId, query, orgId)
        if (!allowed) {
          return jsonError(res, 403, 'ROLE_DELEGATION_USER_OUT_OF_SCOPE', 'User is outside your delegated department or member-group scope')
        }
      }

      const visibleMemberGroupIds = delegation.isPlatformAdmin
        ? undefined
        : deriveVisibleDelegatedMemberGroupIds(groupAssignments)
      const [snapshot, memberGroups, namespaceAdmissions] = await Promise.all([
        fetchUserAccessSnapshot(userId, orgId),
        fetchPlatformMemberGroupMembershipsForUser(orgId, userId, visibleMemberGroupIds),
        fetchVisibleNamespaceAdmissions(
          userId,
          delegation.isPlatformAdmin ? undefined : delegation.delegableNamespaces,
        ),
      ])
      if (!snapshot && orgId && !delegation.isPlatformAdmin) {
        return jsonError(res, 403, 'ROLE_DELEGATION_USER_OUT_OF_SCOPE', 'User is outside your delegated department or member-group scope')
      }
      if (!snapshot) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const { roleCatalog, revocable, manageableNamespaces } = await loadTargetRoleCatalog(delegation, userId, orgId)

      return jsonOk(res, {
        actorId: delegation.actorId,
        isPlatformAdmin: delegation.isPlatformAdmin,
        delegableNamespaces: delegation.delegableNamespaces,
        manageableNamespaces,
        scopeAssignments,
        groupAssignments,
        roleCatalog,
        user: snapshot.user,
        roles: snapshot.roles,
        roleAssignments: delegation.isPlatformAdmin ? snapshot.roleAssignments : snapshot.roleAssignments.filter(assignment => revocable.some(role => role.id === assignment.roleId)),
        memberGroups,
        namespaceAdmissions,
        // Both arms are cut to the revocable catalog. For a platform admin that catalog is every
        // EXISTING role, so a membership whose role row is gone (no user_roles -> roles FK on the
        // migrated schema) is not offered for a revoke the unassign route answers 404 ROLE_NOT_FOUND.
        delegableRoles: filterRoleIdsToCatalog(snapshot.roles, revocable),
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_ACCESS_FAILED', 'Failed to load delegated user access', error)
    }
  })

  r.patch('/api/admin/role-delegation/users/:userId/namespaces/:namespace/admission', authenticate, async (req: Request, res: Response) => {
    const delegation = await ensureRoleDelegationAdmin(req, res)
    if (!delegation) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      const namespace = normalizeNamespace(req.params.namespace)
      const enabled = req.body?.enabled
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!namespace) return jsonError(res, 400, 'NAMESPACE_REQUIRED', 'namespace is required')
      if (typeof enabled !== 'boolean') return jsonError(res, 400, 'ENABLED_REQUIRED', 'enabled boolean is required')
      if (!isNamespaceAdmissionControlledResource(namespace)) {
        return jsonError(res, 400, 'NAMESPACE_NOT_SUPPORTED', 'namespace is not managed by plugin admission controls')
      }
      if (!delegation.isPlatformAdmin && !delegation.delegableNamespaces.includes(namespace)) {
        return jsonError(res, 403, 'ROLE_DELEGATION_FORBIDDEN', 'Namespace is outside your delegated admin scope')
      }

      const [profile, scopeAssignments, groupAssignments] = await Promise.all([
        fetchUserProfile(userId, orgId),
        delegation.isPlatformAdmin
          ? Promise.resolve([])
          : fetchDelegatedScopeAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
        delegation.isPlatformAdmin
          ? Promise.resolve([])
          : fetchDelegatedGroupAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
      ])
      if (!profile) return jsonError(res, 404, 'NOT_FOUND', 'User not found')
      await assertGrantTargets(query, orgId, [userId])
      if (!delegation.isPlatformAdmin && !hasDelegatedAudienceAssignments(scopeAssignments, groupAssignments)) {
        return jsonError(res, 403, 'ROLE_DELEGATION_SCOPE_REQUIRED', 'No delegated department or member-group scope is configured for your plugin admin role')
      }
      if (!delegation.isPlatformAdmin) {
        const allowed = await isUserWithinDelegatedScope(delegation.actorId, [namespace], userId, query, orgId)
        if (!allowed) {
          return jsonError(res, 403, 'ROLE_DELEGATION_USER_OUT_OF_SCOPE', 'User is outside your delegated department or member-group scope')
        }
      }

      await writeRoleDelegationNamespaceAdmissionCommand({
        orgId,
        actorId: delegation.actorId,
        userId,
        namespace,
        enabled,
        isPlatformAdmin: delegation.isPlatformAdmin,
      })
      const namespaceAdmissions = await listUserNamespaceAdmissionSnapshots(userId)
      invalidateUserPerms(userId)

      await auditLog({
        actorId: delegation.actorId,
        actorType: 'user',
        action: enabled ? 'grant' : 'revoke',
        resourceType: 'user-namespace-admission',
        resourceId: `${userId}:${namespace}`,
        meta: {
          adminUserId: delegation.actorId,
          userId,
          namespace,
          enabled,
          delegated: !delegation.isPlatformAdmin,
          delegableNamespaces: delegation.delegableNamespaces,
        },
      })

      return jsonOk(res, {
        actorId: delegation.actorId,
        isPlatformAdmin: delegation.isPlatformAdmin,
        delegableNamespaces: delegation.delegableNamespaces,
        scopeAssignments,
        groupAssignments,
        namespaceAdmissions: delegation.isPlatformAdmin
          ? namespaceAdmissions
          : namespaceAdmissions.filter((admission) => delegation.delegableNamespaces.includes(admission.namespace)),
      })
    } catch (error) {
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_ADMISSION_FAILED', 'Failed to update delegated namespace admission', error)
    }
  })

  r.post('/api/admin/role-delegation/users/:userId/roles/:action(assign|unassign)', authenticate, async (req: Request, res: Response) => {
    const delegation = await ensureRoleDelegationAdmin(req, res)
    if (!delegation) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      // One budget for the request: it covers the membership transaction.
      const deadlineAt = requestWriteDeadlineAt()
      const userId = String(req.params.userId || '').trim()
      const action = String(req.params.action || '').trim()
      const roleId = String(req.body?.roleId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!roleId) return jsonError(res, 400, 'ROLE_REQUIRED', 'roleId is required')
      // Unassign ignores expectedUpdatedAt. Assign compares it under the role share.
      let expectedUpdatedAt: number | null = null
      if (action === 'assign') {
        try {
          expectedUpdatedAt = readOptionalExpectedUpdatedAt(req.body)
        } catch (error) {
          if (error instanceof ExpectedUpdatedAtInvalidError) {
            return jsonError(res, 400, error.code, error.message)
          }
          throw error
        }
      }

      const roleParams: unknown[] = [roleId]
      const roleOfOrg = orgRoleCondition({ authenticatedTenantId: orgId, isAdminRole: delegation.isPlatformAdmin }, 'id', roleParams)
      const [profile, roleRow] = await Promise.all([
        fetchUserProfile(userId, orgId),
        query<{ id: string }>(`SELECT id FROM roles WHERE id = $1${roleOfOrg}`, roleParams),
      ])
      if (!profile) return jsonError(res, 404, 'NOT_FOUND', 'User not found')
      await assertGrantTargets(query, orgId, [userId])
      if (!roleRow.rows.length) return sendNamedRoleNotFound(res)
      if (!delegation.isPlatformAdmin && !roleIdMatchesNamespaces(roleId, delegation.delegableNamespaces)) {
        return jsonError(res, 403, 'ROLE_DELEGATION_FORBIDDEN', 'Role is outside your delegated namespaces')
      }
      // After body validation and the existence checks, so an empty or invalid body still
      // answers its 400 and an unknown id its 404; before the audience reads, because the
      // answer does not depend on the target user. Both directions: a delegate must not
      // appoint a peer main admin, and must not demote one.
      if (!delegation.isPlatformAdmin && isNamespaceMainAdminRoleId(roleId)) {
        const refusal = new DelegatedRoleRefusal('ROLE_DELEGATION_ADMIN_ROLE_FORBIDDEN')
        await auditDelegatedRoleRefusal({
          actorId: delegation.actorId,
          userId,
          roleId,
          action,
          delegableNamespaces: delegation.delegableNamespaces,
          refusal,
        })
        return sendDelegatedRoleRefusal(res, refusal)
      }

      const [scopeAssignments, groupAssignments] = delegation.isPlatformAdmin
        ? await Promise.all([Promise.resolve([]), Promise.resolve([])])
        : await Promise.all([
          fetchDelegatedScopeAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
          fetchDelegatedGroupAssignments(orgId, delegation.actorId, delegation.delegableNamespaces),
        ])
      if (!delegation.isPlatformAdmin && !hasDelegatedAudienceAssignments(scopeAssignments, groupAssignments)) {
        return jsonError(res, 403, 'ROLE_DELEGATION_SCOPE_REQUIRED', 'No delegated department or member-group scope is configured for your plugin admin role')
      }
      if (!delegation.isPlatformAdmin) {
        const scopedNamespaces = deriveMatchingNamespacesForRole(roleId, delegation.delegableNamespaces)
        const allowed = await isUserWithinDelegatedScope(delegation.actorId, scopedNamespaces, userId, query, orgId)
        if (!allowed) {
          return jsonError(res, 403, 'ROLE_DELEGATION_USER_OUT_OF_SCOPE', 'User is outside your delegated department or member-group scope')
        }
      }

      // Scope is rebuilt inside the transaction from the actor's locked authority.
      let membership: RoleAssignmentResult
      let disabledNamespaces: string[] = []
      try {
        membership = await transaction(async (client) => {
          const runQuery = (sql: string, params?: unknown[]) => client.query(sql, params)
          // The subject and the actor are declared before any other lock. The subject is written;
          // the actor is only read as the basis of the decision, so the actor is taken shared.
          await declareUsersForAccessGraphWrite(client, [userId], { shared: [delegation.actorId], deadlineAt })
          // Last-admin refusal stays before admission and user locks.
          if (action === 'unassign' && roleId === PLATFORM_ADMIN_ROLE_ID) {
            await lockPlatformAdminInvariant(client)
            if (await isLastSignInPlatformAdmin(client, userId)) throw new LastPlatformAdminConflict()
          }
          // Role share before subject locks. INSERT user_roles takes a key share on roles,
          // and a platform unassign still removes an orphan membership when the row is gone.
          const roleHeld = await lockRoleRowForShare(
            client,
            roleId,
            action === 'assign' ? expectedUpdatedAt : null,
          )
          if (!roleHeld && !(action === 'unassign' && delegation.isPlatformAdmin)) {
            if (delegation.isPlatformAdmin) throw new RoleRowMissingError()
            throw new DelegatedRoleRefusal('ROLE_NOT_FOUND')
          }
          const subjects = await lockSharedAccessSubjects(client, [userId, delegation.actorId])
          await assertGrantTargets(client.query, orgId, [userId])
          requireWritableTarget(subjects, userId)
          let activeScope: RoleAssignmentScope
          if (delegation.isPlatformAdmin) {
            await assertPlatformActorAuthority(client, subjects.get(delegation.actorId))
            activeScope = { kind: 'platform-admin' }
          } else {
            const namespaces = await recheckDelegatedAuthority(
              client,
              delegation.actorId,
              userId,
              deriveMatchingNamespacesForRole(roleId, delegation.delegableNamespaces),
              subjects.get(delegation.actorId),
              orgId,
            )
            if (roleHeld) {
              const codes = await client.query(
                'SELECT permission_code FROM role_permissions WHERE role_id = $1',
                [roleId],
              )
              const permissionCodes = (codes.rows as Array<{ permission_code: string | null }>)
                .map((row) => (typeof row.permission_code === 'string' ? row.permission_code : ''))
              const refusal = delegatedRoleCodeRefusalFor(
                roleId,
                permissionCodes,
                namespaces,
                action === 'assign' ? 'assign' : 'unassign',
              )
              if (refusal) throw refusal
            }
            activeScope = { kind: 'namespaces', namespaces }
          }
          if (action === 'assign') {
            const assigned = await assignUserRoles({ userIds: [userId], roleId, assignmentSource: 'manual', scope: activeScope, executor: client })
            if (roleId === PLATFORM_ADMIN_ROLE_ID) await syncLegacyAdminProfile(userId, true, runQuery)
            return assigned
          }
          const removed = await unassignUserRoles({ userIds: [userId], roleId, scope: activeScope, executor: client })
          disabledNamespaces = await disableNamespaceAdmissionsWithoutRoles({
            userId,
            namespaces: await listRoleNamespaces(roleId, client.query),
            actorId: delegation.actorId,
            source: 'role_unassigned',
            revokedRoleId: roleId,
          }, client.query)
          if (roleId === PLATFORM_ADMIN_ROLE_ID) await syncLegacyAdminProfile(userId, false, runQuery)
          return removed
        })
      } catch (error) {
        if (error instanceof LastPlatformAdminConflict) {
          return jsonError(res, 409, 'LAST_PLATFORM_ADMIN', error.message)
        }
        if (error instanceof UserAccessOutcomeUnknownError) invalidateUserPerms(userId)
        if (!(error instanceof DelegatedRoleRefusal)) throw error
        if (error.code !== 'ROLE_NOT_FOUND') {
          await auditDelegatedRoleRefusal({
            actorId: delegation.actorId,
            userId,
            roleId,
            action,
            delegableNamespaces: delegation.delegableNamespaces,
            refusal: error,
          })
        }
        return sendDelegatedRoleRefusal(res, error)
      }
      await auditDelegatedAdminScopeCleanup({
        actorId: delegation.actorId,
        roleId,
        trigger: action === 'assign' ? 'role_appointed' : 'role_unassigned',
        cleanup: membership?.delegatedAdminScopeCleanup,
      })
      invalidateUserPerms(userId)

      await auditLog({
        actorId: delegation.actorId,
        actorType: 'user',
        action: action === 'assign' ? 'grant' : 'revoke',
        resourceType: 'user-role',
        resourceId: `${userId}:${roleId}`,
        meta: {
          adminUserId: delegation.actorId,
          userId,
          roleId,
          delegated: !delegation.isPlatformAdmin,
          delegableNamespaces: delegation.delegableNamespaces,
          disabledNamespaces,
        },
      })

      const [snapshot, memberGroups, namespaceAdmissions] = await Promise.all([
        fetchUserAccessSnapshot(userId),
        fetchPlatformMemberGroupMembershipsForUser(orgId, userId),
        fetchVisibleNamespaceAdmissions(
          userId,
          delegation.isPlatformAdmin ? undefined : delegation.delegableNamespaces,
        ),
      ])
      const { roleCatalog, revocable, manageableNamespaces } = await loadTargetRoleCatalog(delegation, userId, orgId)

      return jsonOk(res, {
        actorId: delegation.actorId,
        isPlatformAdmin: delegation.isPlatformAdmin,
        delegableNamespaces: delegation.delegableNamespaces,
        manageableNamespaces,
        scopeAssignments,
        groupAssignments,
        roleCatalog,
        user: snapshot?.user ?? profile,
        roles: snapshot?.roles ?? [],
        memberGroups,
        namespaceAdmissions,
        // Both arms are cut to the revocable catalog. For a platform admin that catalog is every
        // EXISTING role, so a membership whose role row is gone (no user_roles -> roles FK on the
        // migrated schema) is not offered for a revoke the unassign route answers 404 ROLE_NOT_FOUND.
        delegableRoles: filterRoleIdsToCatalog(snapshot?.roles ?? [], revocable),
      })
    } catch (error) {
      // Stale assign token. Not a delegated-role refusal, so it is not audited as one.
      if (error instanceof RoleModifiedError) {
        return jsonError(res, 409, 'ROLE_MODIFIED', error.message, { retryable: true })
      }
      // A boundary refusal is a permission outcome, so it answers with its own status and code
      // rather than reaching the generic handler below. The route's pre-check and the boundary
      // do not compute the same set — the boundary drops namespaces that are not
      // admission-controlled — so this arm is reachable and is the seam's real answer for it.
      if (sendIfRoleAssignmentRefused(res, error)) return
      if (sendIfRecoveryAuthorityBusy(res, error)) return
      return sendAdminUsersServerFailure(req, res, 'ROLE_DELEGATION_UPDATE_FAILED', 'Failed to update delegated role', error)
    }
  })

  r.get('/api/admin/users', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return

    try {
      const q = String(req.query.q || '').trim()
      const pinUserId = String(req.query.userId || '').trim()
      const role = String(req.query.role || '').trim()
      const accountStatus = String(req.query.accountStatus || '').trim()
      const listFilter = String(req.query.listFilter || '').trim()
      const sort = String(req.query.sort || '').trim()
      const dir = String(req.query.dir || '').trim()
      const includeMeta = String(req.query.meta || '').trim() === '1'
      const includeAdmissionSummary = req.query.includeAdmissionSummary === '1'
      const namespaceInput = req.query.admissionNamespace
      const statusInput = req.query.admissionStatus
      const hasAdmissionFilter = namespaceInput !== undefined || statusInput !== undefined
      let admissionNamespace = ''
      let admissionStatus: 'enabled' | 'disabled' | null = null
      if (hasAdmissionFilter) {
        if (typeof namespaceInput !== 'string' || typeof statusInput !== 'string') {
          return jsonError(res, 400, 'ADMISSION_FILTER_INVALID', 'admissionNamespace and admissionStatus are required together')
        }
        admissionNamespace = normalizeNamespace(namespaceInput)
        if (admissionNamespace.length > 255 || !isNamespaceAdmissionControlledResource(admissionNamespace) || (statusInput !== 'enabled' && statusInput !== 'disabled')) {
          return jsonError(res, 400, 'ADMISSION_FILTER_INVALID', 'Invalid admission filter')
        }
        admissionStatus = statusInput
      }
      const admissionPredicate = (parameterIndex: number) => `${admissionStatus === 'disabled' ? 'NOT ' : ''}EXISTS (SELECT 1 FROM user_namespace_admissions admission WHERE admission.user_id = users.id AND admission.namespace = $${parameterIndex} AND admission.enabled IS TRUE)`
      const { page, pageSize, offset } = parsePagination(req.query as Record<string, unknown>, {
        defaultPage: 1,
        defaultPageSize: 20,
        maxPageSize: 100,
      })

      const params: unknown[] = []
      const clauses = ['deleted_at IS NULL']
      if (q) {
        params.push(`%${q}%`)
        const index = params.length
        clauses.push(`(COALESCE(email, '') ILIKE $${index} OR COALESCE(username, '') ILIKE $${index} OR name ILIKE $${index} OR COALESCE(mobile, '') ILIKE $${index} OR COALESCE(employee_no, '') ILIKE $${index} OR COALESCE(department, '') ILIKE $${index} OR id ILIKE $${index})`)
      }
      if (role) {
        params.push(role)
        clauses.push(`role = $${params.length}`)
      }
      if (accountStatus === 'active') clauses.push('is_active IS TRUE')
      if (accountStatus === 'inactive') clauses.push('is_active IS NOT TRUE')
      const listFilterSql = adminUserListFilterSql(listFilter)
      if (listFilterSql) clauses.push(listFilterSql)
      if (admissionStatus) {
        params.push(admissionNamespace)
        clauses.push(admissionPredicate(params.length))
      }
      const where = `WHERE ${clauses.join(' AND ')}${orgRosterCondition(req, 'users.id', params)}`
      const countSql = `SELECT COUNT(*)::int AS c FROM users ${where}`
      const limitIndex = params.length + 1
      const offsetIndex = params.length + 2
      const listSql = `
        SELECT ${ADMIN_USER_LIST_SELECT}
        FROM users
        ${where}
        ORDER BY ${adminUserListOrder(sort, dir)}
        LIMIT $${limitIndex} OFFSET $${offsetIndex}
      `

      const count = await query<{ c: number }>(countSql, params.length ? params : undefined)
      const total = count.rows[0]?.c ?? 0
      const list = await query<AdminUserProfile & { roleIds?: string[] | null }>(listSql, [...params, pageSize, offset])

      const items = list.rows
      let pinnedUserIncluded = true
      if (pinUserId && !items.some((row) => row.id === pinUserId)) {
        // Deep-link target was not in the paginated window — fetch the single
        // row so the caller can focus it without a second round-trip.
        const pinnedParams = admissionStatus ? [pinUserId, admissionNamespace] : [pinUserId]
        const pinned = await query<AdminUserProfile & { roleIds?: string[] | null }>(
          `SELECT ${ADMIN_USER_LIST_SELECT}
           FROM users
           WHERE id = $1 AND deleted_at IS NULL${admissionStatus ? ` AND ${admissionPredicate(2)}` : ''}${orgRosterCondition(req, 'users.id', pinnedParams)}`,
          pinnedParams,
        )
        if (pinned.rows[0]) {
          items.unshift(pinned.rows[0])
          if (items.length > pageSize) items.length = pageSize
        } else {
          pinnedUserIncluded = false
        }
      }

      const userSignals = await fetchAdminUserListSignals(items.map((row) => row.id))
      const admissionSummary = new Map<string, { enabledAdmissionNamespaces: string[]; lastAdmissionChangedAt: string | null }>()
      if (includeAdmissionSummary && items.length > 0) {
        const summary = await query<{ user_id: string; enabled_namespaces: string[]; last_changed_at: Date | string | null }>(
          `SELECT user_id,
                  COALESCE(array_agg(namespace ORDER BY namespace) FILTER (WHERE enabled IS TRUE), ARRAY[]::text[]) AS enabled_namespaces,
                  MAX(updated_at) AS last_changed_at
             FROM user_namespace_admissions
            WHERE user_id = ANY($1::text[])
            GROUP BY user_id`,
          [items.map((row) => row.id)],
        )
        for (const row of summary.rows) {
          admissionSummary.set(row.user_id, {
            enabledAdmissionNamespaces: row.enabled_namespaces,
            lastAdmissionChangedAt: row.last_changed_at === null ? null : new Date(row.last_changed_at).toISOString(),
          })
        }
      }
      const listMeta = includeMeta ? await fetchAdminUserListMeta(req, q) : null

      return jsonOk(res, {
        items: items.map((row) => {
          const signals = userSignals.get(row.id)
          const roleIds = Array.isArray(row.roleIds)
            ? row.roleIds.filter((roleId): roleId is string => typeof roleId === 'string' && roleId.trim().length > 0)
            : []
          return {
            ...row,
            roleIds,
            ...(includeAdmissionSummary ? (admissionSummary.get(row.id) ?? { enabledAdmissionNamespaces: [], lastAdmissionChangedAt: null }) : {}),
            dingtalkLoginEnabled: signals?.dingtalkLoginEnabled ?? false,
            dingtalkGrantUpdatedAt: signals?.dingtalkGrantUpdatedAt ?? null,
            dingtalkGrantUpdatedBy: signals?.dingtalkGrantUpdatedBy ?? null,
            directoryLinked: signals?.directoryLinked ?? false,
            dingtalkIdentityExists: signals?.dingtalkIdentityExists ?? false,
            dingtalkHasUnionId: signals?.dingtalkHasUnionId ?? false,
            dingtalkHasOpenId: signals?.dingtalkHasOpenId ?? false,
            dingtalkOpenIdMissing: signals?.dingtalkOpenIdMissing ?? false,
            dingtalkCorpId: signals?.dingtalkCorpId ?? null,
            lastDirectorySyncAt: signals?.lastDirectorySyncAt ?? null,
          }
        }),
        page,
        pageSize,
        total,
        ...(listMeta ?? {}),
        query: q,
        appliedAdmissionFilter: admissionStatus ? { namespace: admissionNamespace, status: admissionStatus } : null,
        pinUserId: pinUserId || '',
        pinUserIncluded: pinUserId ? pinnedUserIncluded : null,
        actorId: adminUserId,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'USER_LIST_FAILED', 'Failed to list users', error)
    }
  })

  r.get('/api/admin/access-presets', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return

    const mode = String(req.query.mode || '').trim()
    const items = listAccessPresets()
      .filter((preset) => !mode || preset.productMode === mode)
      .map((preset) => ({
        ...preset,
        admissionNamespaces: deriveGrantNamespaces({
          roleId: preset.roleId,
          permissionCodes: preset.permissions,
        }),
      }))

    return jsonOk(res, {
      items,
      capabilities: { explicitNamespaceAdmission: true, ...(openIdReviewEnabled() ? { dingTalkOpenIdReview: true } : {}) },
      actorId: adminUserId,
    })
  })

  r.get('/api/admin/invites', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return

    try {
      const q = String(req.query.q || '').trim()
      const status = String(req.query.status || '').trim()
      const userId = String(req.query.userId || '').trim()
      const { page, pageSize, offset } = parsePagination(req.query as Record<string, unknown>, {
        defaultPage: 1,
        defaultPageSize: 20,
        maxPageSize: 100,
      })

      const where: string[] = []
      const values: unknown[] = []

      if (userId) {
        values.push(userId)
        where.push(`inv.user_id = $${values.length}`)
      }

      if (status) {
        values.push(status)
        where.push(`inv.status = $${values.length}`)
      }

      if (q) {
        values.push(`%${q}%`)
        where.push(
          `(inv.email ILIKE $${values.length}
            OR COALESCE(u.name, '') ILIKE $${values.length}
            OR COALESCE(inv.preset_id, '') ILIKE $${values.length}
            OR COALESCE(inv.product_mode, '') ILIKE $${values.length})`,
        )
      }

      // Strict mode: the page shows the invitations the acting organization sent to accounts that are on its roster.
      const filters = values.length
      const listed = await writeNamingRowOrg(async (owned) => {
        values.length = filters
        const roster = `${owned ? orgGroupCondition(req, 'inv.org_id', values) : ''}${orgRosterCondition(req, 'inv.user_id', values)}`
        const whereSql = where.length || roster ? `WHERE ${where.join(' AND ') || 'TRUE'}${roster}` : ''
        const countResult = await query<{ c: number }>(
          `SELECT COUNT(*)::int AS c
         FROM user_invites inv
         LEFT JOIN users u ON u.id = inv.user_id
         ${whereSql}`,
          values,
        )

        // An account can come from another organization with its invitations: their sender is named when on the roster too.
        const sender = orgRosterCondition(req, 'inviter.id', values)
        values.push(pageSize, offset)
        const rows = await query<AdminInviteLedgerRow>(
          `SELECT
            inv.id,
            inv.user_id,
            inv.email,
            inv.preset_id,
            inv.product_mode,
            inv.role_id,
            inv.invited_by,
            inv.invite_token,
            inv.status,
            inv.accepted_at,
            inv.consumed_by,
            inv.last_sent_at,
            inv.created_at,
            inv.updated_at,
            u.name AS user_name,
            inviter.email AS invited_by_email,
            inviter.name AS invited_by_name
         FROM user_invites inv
         LEFT JOIN users u ON u.id = inv.user_id
         LEFT JOIN users inviter ON inviter.id = inv.invited_by${sender}
         ${whereSql}
         ORDER BY inv.created_at DESC, inv.id DESC
         LIMIT $${values.length - 1} OFFSET $${values.length}`,
          values,
        )
        return { countResult, rows }
      })
      const { countResult, rows } = listed

      return jsonOk(res, {
        items: rows.rows.map(normalizeInviteLedgerRow),
        page,
        pageSize,
        total: countResult.rows[0]?.c ?? 0,
        actorId: adminUserId,
      })
    } catch (error) {
      if (isDatabaseSchemaError(error)) {
        return jsonOk(res, {
          items: [],
          page: 1,
          pageSize: 20,
          total: 0,
          actorId: adminUserId,
          degraded: true,
        })
      }
      return sendAdminUsersServerFailure(req, res, 'INVITE_LEDGER_LIST_FAILED', 'Failed to load invite ledger', error)
    }
  })

  r.post('/api/admin/invites/:inviteId/revoke', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return

    try {
      const inviteId = String(req.params.inviteId || '').trim()
      if (!inviteId) return jsonError(res, 400, 'INVITE_ID_REQUIRED', 'inviteId is required')

      const result = await writeNamingRowOrg((owned) => {
        const params: unknown[] = [inviteId]
        return query<AdminInviteLedgerRow>(
          `UPDATE user_invites
         SET status = 'revoked',
             updated_at = NOW()
         WHERE id = $1
           AND status = 'pending'${owned ? orgGroupCondition(req, 'org_id', params) : ''}${orgRosterCondition(req, 'user_id', params)}
         RETURNING id, user_id, email, preset_id, product_mode, role_id, invited_by, invite_token, status, accepted_at, consumed_by, last_sent_at, created_at, updated_at,
                   NULL::text AS user_name,
                   NULL::text AS invited_by_email,
                   NULL::text AS invited_by_name`,
          params,
        )
      })

      const invite = result.rows[0]
      if (!invite) {
        return jsonError(res, 404, 'INVITE_NOT_FOUND', 'Pending invite not found')
      }

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'revoke',
        resourceType: 'user-invite',
        resourceId: inviteId,
        meta: {
          adminUserId,
          inviteId,
          userId: invite.user_id,
          email: invite.email,
          status: invite.status,
          productMode: invite.product_mode,
        },
      })

      return jsonOk(res, {
        item: invite,
        actorId: adminUserId,
      })
    } catch (error) {
      if (isDatabaseSchemaError(error)) {
        return jsonError(res, 503, 'INVITE_LEDGER_UNAVAILABLE', 'Invite ledger is not available until migrations are applied')
      }
      return sendAdminUsersServerFailure(req, res, 'INVITE_REVOKE_FAILED', 'Failed to revoke invite', error)
    }
  })

  r.post('/api/admin/invites/:inviteId/resend', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return

    try {
      const inviteId = String(req.params.inviteId || '').trim()
      if (!inviteId) return jsonError(res, 400, 'INVITE_ID_REQUIRED', 'inviteId is required')

      await namesInviteEndWithin((sql, params) => query(sql, params))
      const currentResult = await writeNamingRowOrg((owned) => {
        const readParams: unknown[] = [inviteId]
        return query<AdminInviteLedgerRow & { ended_by_move_at?: string | null }>(
          `SELECT
            inv.id,
            inv.user_id,
            inv.email,
            inv.preset_id,
            inv.product_mode,
            inv.role_id,
            inv.invited_by,
            inv.invite_token,
            inv.status,
            inv.accepted_at,
            inv.consumed_by,
            inv.last_sent_at,
            inv.created_at,
            inv.updated_at,
            u.name AS user_name,
            inviter.email AS invited_by_email,
            inviter.name AS invited_by_name,
            ${inviteAccountOnboardedSql('inv')} AS account_onboarded,
            to_jsonb(inv) ->> 'ended_by_move_at' AS ended_by_move_at
         FROM user_invites inv
         LEFT JOIN users u ON u.id = inv.user_id
         LEFT JOIN users inviter ON inviter.id = inv.invited_by
         WHERE inv.id = $1${owned ? orgGroupCondition(req, 'inv.org_id', readParams) : ''}${orgRosterCondition(req, 'inv.user_id', readParams)}`,
          readParams,
        )
      })

      const current = currentResult.rows[0]
      if (!current) {
        return jsonError(res, 404, 'INVITE_NOT_FOUND', 'Invite not found')
      }
      if (current.ended_by_move_at) {
        return jsonError(res, 409, INVITE_ENDED_BY_MOVE, 'This invitation ended when the account left the organization; send a new one')
      }

      const normalized = normalizeInviteLedgerRow(current)
      if (normalized.status === 'accepted') {
        return jsonError(res, 409, 'INVITE_ALREADY_ACCEPTED', 'Accepted invite cannot be resent')
      }
      // An account that has completed its first sign-in is not sent another invite. Decided before a
      // token is issued, so a refusal writes nothing.
      if (current.account_onboarded === true) {
        return jsonError(
          res,
          409,
          INVITE_ACCOUNT_ALREADY_ONBOARDED,
          'This account has already been set up; an invite cannot be resent',
        )
      }

      const inviteToken = issueInviteToken({
        userId: current.user_id,
        email: current.email,
        presetId: current.preset_id,
      })

      // The write states its own conditions rather than relying on the read above: the row is not
      // accepted and has not ended for good (in either mode, and on a schema without the mark too), its account has not
      // completed its first sign-in and is on the page's roster.
      const updateResult = await writeNamingRowOrg((owned) => {
        const writeParams: unknown[] = [inviteId, inviteToken, adminUserId]
        return query<AdminInviteLedgerRow>(
          `UPDATE user_invites
         SET invite_token = $2,
             status = 'pending',
             accepted_at = NULL,
             consumed_by = NULL,
             invited_by = $3,
             last_sent_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
           AND status <> 'accepted'
           AND to_jsonb(user_invites) ->> 'ended_by_move_at' IS NULL
           AND NOT ${inviteAccountOnboardedSql('user_invites')}${owned ? orgGroupCondition(req, 'org_id', writeParams) : ''}${orgRosterCondition(req, 'user_id', writeParams)}
         RETURNING id, user_id, email, preset_id, product_mode, role_id, invited_by, invite_token, status, accepted_at, consumed_by, last_sent_at, created_at, updated_at,
                   NULL::text AS user_name,
                   NULL::text AS invited_by_email,
                   NULL::text AS invited_by_name`,
          writeParams,
        )
      })

      // No row means the invite or its account changed after the read; nothing was written and the
      // token issued above is stored nowhere, so it cannot be used.
      const invite = updateResult.rows[0]
      if (!invite) {
        return jsonError(
          res,
          409,
          INVITE_RESEND_CONFLICT,
          'The invite or its account changed while it was being resent; reload and try again',
        )
      }

      const preset = getAccessPreset(invite.preset_id)
      const onboarding = buildOnboardingPacket({
        email: invite.email,
        temporaryPassword: null,
        preset,
        inviteToken,
      })

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'update',
        resourceType: 'user-invite',
        resourceId: invite.id,
        meta: {
          adminUserId,
          inviteId: invite.id,
          userId: invite.user_id,
          email: invite.email,
          previousStatus: normalized.status,
          status: 'pending',
          productMode: invite.product_mode,
          presetId: invite.preset_id,
          reissued: true,
        },
      })

      return jsonOk(res, {
        item: invite,
        inviteToken,
        onboarding,
        actorId: adminUserId,
      })
    } catch (error) {
      if (isDatabaseSchemaError(error)) {
        return jsonError(res, 503, 'INVITE_LEDGER_UNAVAILABLE', 'Invite ledger is not available until migrations are applied')
      }
      if (error instanceof InviteLedgerIncomplete) {
        return jsonError(res, 503, 'INVITE_LEDGER_UNAVAILABLE', 'Invite ledger is not available until migrations are applied')
      }
      return sendAdminUsersServerFailure(req, res, 'INVITE_RESEND_FAILED', 'Failed to resend invite', error)
    }
  })

  // Strict mode: a new invitation of the acting organization for an account of its roster. No invite id is needed and
  // nothing of another invitation is taken: the product is the preset chosen here, or the platform's as for a new account.
  r.post('/api/admin/users/:userId/invite', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return

    try {
      // Compatibility mode has no such entry.
      const orgId = fenceOrgOf(req)
      if (orgId === undefined) return jsonError(res, 404, 'NOT_FOUND', 'Not found')
      const userId = String(req.params.userId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      const presetId = typeof req.body?.presetId === 'string' ? req.body.presetId.trim() : ''
      const preset = presetId ? getAccessPreset(presetId) : null
      if (presetId && !preset) return jsonError(res, 400, 'PRESET_NOT_FOUND', 'Access preset not found')
      const deadlineAt = requestWriteDeadlineAt()

      // One transaction: the sender, the roster, the account and the invitations are read under the locks of both
      // accounts (an acceptance takes the same one), and the earlier invitation ends only if the new one is written.
      const sent = await transaction(async (client): Promise<InviteSent> => {
        await declareUsersForAccessGraphWrite(client, [userId], { shared: [adminUserId], deadlineAt })
        // Lock only: no fact of either account is written.
        const subjects = await lockSharedAccessSubjects(client, [userId, adminUserId], { lockOnly: true })
        // The sender is asked again: the role and the membership may have gone while the locks were waited for.
        await assertPlatformActorAuthority(client, subjects.get(adminUserId))
        const runQuery = (sql: string, params?: unknown[]) => client.query(sql, params)
        if (orgId === null || await readSessionOrgState(runQuery, adminUserId, orgId) !== 'active') return { refused: 'sender' }
        const target = subjects.get(userId)
        const params: unknown[] = [userId, orgId]
        const found = target
          ? await client.query(
            `SELECT u.email, ${accountOfOrgSql('u.id', '$2::text')} AS of_org, ${accountOnboardedSql('u.id')} AS onboarded
               FROM users u
              WHERE u.id = $1${orgRosterCondition(req, 'u.id', params)}`,
            params,
          )
          : { rows: [] }
        const account = found.rows[0] as { email: string | null; of_org: boolean; onboarded: boolean } | undefined
        if (!account) return { refused: 'unknown' }
        if (!account.of_org) return { refused: 'otherOrg' }
        // After the roster, so that nothing is said about an account of another organization.
        if (target?.deletedAt || target?.purgedAt) return { refused: 'recycled' }
        if (target?.activationStatus !== 'activated' || !target.isActive) return { refused: 'inactive' }
        if (account.onboarded) return { refused: 'onboarded' }
        if (!account.email) return { refused: 'noEmail' }

        const inviteToken = issueInviteToken({ userId, email: account.email, presetId: preset?.id || null })
        await client.query(
          `UPDATE user_invites SET status = 'revoked', updated_at = NOW()
            WHERE user_id = $1 AND org_id = $2 AND status = 'pending'`,
          [userId, orgId],
        )
        const made = await recordInvite({
          userId,
          email: account.email,
          presetId: preset?.id || null,
          productMode: preset?.productMode || 'platform',
          invitedBy: adminUserId,
          inviteToken,
          orgId,
          client,
        })
        if (!made) throw new InviteNotRecorded()
        return { invite: inviteLedgerRowOf(made), inviteToken }
      })
      if ('refused' in sent) {
        const [status, code, sentence] = INVITE_SEND_REFUSALS[sent.refused]
        return jsonError(res, status, code, sentence)
      }
      const { invite, inviteToken } = sent

      const onboarding = buildOnboardingPacket({
        email: invite.email,
        temporaryPassword: null,
        preset: getAccessPreset(invite.preset_id),
        inviteToken,
      })

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'create',
        resourceType: 'user-invite',
        resourceId: invite.id,
        meta: {
          adminUserId,
          inviteId: invite.id,
          userId: invite.user_id,
          email: invite.email,
          status: invite.status,
          productMode: invite.product_mode,
          presetId: invite.preset_id,
        },
      })

      return jsonOk(res, { item: invite, inviteToken, onboarding, actorId: adminUserId })
    } catch (error) {
      if (error instanceof InviteNotRecorded) {
        return jsonError(res, 409, INVITE_RESEND_CONFLICT, 'The invite was not recorded; try again')
      }
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      if (isDatabaseSchemaError(error)) {
        return jsonError(res, 503, 'INVITE_LEDGER_UNAVAILABLE', 'Invite ledger is not available until migrations are applied')
      }
      return sendAdminUsersServerFailure(req, res, 'INVITE_SEND_FAILED', 'Failed to send invite', error)
    }
  })

  r.get('/api/admin/users/profile-options', authenticate, async (req: Request, res: Response) => {
    if (!await ensurePlatformAdmin(req, res)) return
    try {
      // Suggestions come from the same active members as the picker of people.
      const params: unknown[] = []
      const { rows } = await query(`SELECT
        array_agg(DISTINCT department ORDER BY department) FILTER (WHERE trim(department) <> '') AS departments,
        array_agg(DISTINCT position ORDER BY position) FILTER (WHERE trim(position) <> '') AS positions
        FROM users WHERE deleted_at IS NULL${orgPeopleCondition(req, 'users.id', params)}`, params)
      return jsonOk(res, { departments: rows[0]?.departments || [], positions: rows[0]?.positions || [] })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'USER_PROFILE_OPTIONS_FAILED', 'Failed to load profile options', error)
    }
  })

  r.post('/api/admin/users', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return

    try {
      const body = (req.body || {}) as CreateUserRequestBody
      const cleanEmail = typeof body.email === 'string' ? sanitizeEmail(body.email) : ''
      if (body.onboardingMode !== undefined && body.onboardingMode !== 'create' && body.onboardingMode !== 'invite') {
        return jsonError(res, 400, 'INVALID_ONBOARDING_MODE', 'Invalid onboarding mode')
      }
      if (body.onboardingMode === 'invite' && !cleanEmail) {
        return jsonError(res, 400, 'INVITE_EMAIL_REQUIRED', 'An invitation requires an email address')
      }
      const cleanUsername = typeof body.username === 'string' ? sanitizeUsername(body.username) : null
      const cleanMobile = typeof body.mobile === 'string' ? sanitizeMobile(body.mobile) : null
      const cleanEmployeeNo = typeof body.employeeNo === 'string' ? sanitizeOptionalProfileText(body.employeeNo, 64) : null
      const cleanDepartment = typeof body.department === 'string' ? sanitizeOptionalProfileText(body.department, 100) : null
      const cleanPosition = typeof body.position === 'string' ? sanitizeOptionalProfileText(body.position, 100) : null
      const cleanHireDate = typeof body.hireDate === 'string' ? sanitizeHireDate(body.hireDate) : null
      const cleanAttendanceGroupId = sanitizeOptionalUuid(body.attendanceGroupId)
      const cleanDefaultShiftId = sanitizeOptionalUuid(body.defaultShiftId)
      const cleanExplicitAttendanceOrgId = sanitizeOptionalOrgId(body.attendanceOrgId)
      const cleanDefaultShiftStartDate = typeof body.defaultShiftStartDate === 'string' ? sanitizeHireDate(body.defaultShiftStartDate) : null
      const cleanName = typeof body.name === 'string' ? sanitizeName(body.name) : ''
      const preset = getAccessPreset(typeof body.presetId === 'string' ? body.presetId.trim() : '')
      const cleanRole = typeof body.role === 'string' && body.role.trim()
        ? body.role.trim().slice(0, 100)
        : preset?.role || 'user'
      const roleId = typeof body.roleId === 'string' && body.roleId.trim()
        ? body.roleId.trim()
        : preset?.roleId || ''
      const effectiveRole = roleId === PLATFORM_ADMIN_ROLE_ID || cleanRole === 'admin' ? 'admin' : cleanRole
      const isActive = typeof body.isActive === 'boolean' ? body.isActive : true
      const requestedPassword = typeof body.password === 'string' ? body.password.trim() : ''
      const mustChangePassword = requestedPassword.length === 0
      const directPermissions = Array.from(new Set(preset?.permissions || []))
      const parsedAdmissionNamespaces = parseExplicitAdmissionNamespaces(body.admissionNamespaces)
      if (parsedAdmissionNamespaces instanceof AdmissionNamespacesRequestError) {
        return jsonError(res, 400, parsedAdmissionNamespaces.code, parsedAdmissionNamespaces.message)
      }

      if (!cleanName || (!cleanEmail && !cleanUsername && !cleanMobile)) {
        return jsonError(res, 400, 'USER_FIELDS_REQUIRED', 'name and at least one account identifier (email, username, or mobile) are required')
      }

      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
      if (cleanEmail && !emailRegex.test(cleanEmail)) {
        return jsonError(res, 400, 'INVALID_EMAIL', 'Invalid email format')
      }

      const usernameValidationError = validateUsername(cleanUsername)
      if (usernameValidationError) {
        // `details.rule` is the stable machine-readable code clients localise by; the English
        // message stays as-is for existing callers.
        return jsonError(res, 400, 'INVALID_USERNAME', usernameValidationError, {
          rule: LOGIN_NAME_RULE_CODE,
        })
      }

      if (cleanName.length < 2 || cleanName.length > 100) {
        return jsonError(res, 400, 'INVALID_NAME', 'Name must be between 2 and 100 characters')
      }
      if (cleanHireDate === undefined) {
        return jsonError(res, 400, 'INVALID_HIRE_DATE', 'hireDate must be YYYY-MM-DD or blank')
      }
      if (cleanAttendanceGroupId === undefined) {
        return jsonError(res, 400, 'INVALID_ATTENDANCE_GROUP_ID', 'attendanceGroupId must be a UUID or blank')
      }
      if (cleanDefaultShiftId === undefined) {
        return jsonError(res, 400, 'INVALID_DEFAULT_SHIFT_ID', 'defaultShiftId must be a UUID or blank')
      }
      if (cleanExplicitAttendanceOrgId === undefined) {
        return jsonError(res, 400, 'INVALID_ATTENDANCE_ORG_ID', 'attendanceOrgId must be a string or blank')
      }
      if (cleanDefaultShiftStartDate === undefined) {
        return jsonError(res, 400, 'INVALID_DEFAULT_SHIFT_START_DATE', 'defaultShiftStartDate must be YYYY-MM-DD or blank')
      }

      const password = requestedPassword || generateTemporaryPassword()
      const passwordValidation = validatePassword(password)
      if (!passwordValidation.valid) {
        return jsonError(res, 400, 'PASSWORD_POLICY_FAILED', 'Password does not meet requirements', {
          details: passwordValidation.errors,
          reasons: passwordValidation.reasons,
        })
      }

      if (cleanEmail) {
        const existing = await query<{ id: string }>('SELECT id FROM users WHERE email = $1', [cleanEmail])
        if (existing.rows.length > 0) {
          return jsonError(res, 409, 'USER_ALREADY_EXISTS', 'User with this email already exists')
        }
      }
      if (cleanUsername) {
        const existingUsername = await query<{ id: string }>(
          'SELECT id FROM users WHERE lower(username) = lower($1)',
          [cleanUsername],
        )
        if (existingUsername.rows.length > 0) {
          return jsonError(res, 409, 'USERNAME_ALREADY_EXISTS', 'User with this username already exists')
        }
      }
      if (cleanMobile) {
        const existingMobile = await query<{ id: string }>(
          'SELECT id FROM users WHERE mobile = $1',
          [cleanMobile],
        )
        if (existingMobile.rows.length > 0) {
          return jsonError(res, 409, 'MOBILE_ALREADY_EXISTS', 'User with this mobile already exists')
        }
      }

      const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
      if (orgId === null) return
      const namedOrg = cleanExplicitAttendanceOrgId
      let rolePermissionCodes: string[] = []
      if (roleId) {
        // Strict mode: a role made by another organization than the one the account is made in is unknown, its codes included.
        const roleParams: unknown[] = [roleId]
        const ofOrg = orgRoleCondition({ actingOrgId: namedOrg ?? orgId, isAdminRole: true }, 'r.id', roleParams)
        const roleRow = await query<{ id: string; permissions?: unknown }>(
          `SELECT r.id,
                  COALESCE(array_remove(array_agg(DISTINCT rp.permission_code), NULL), ARRAY[]::text[]) AS permissions
             FROM roles r
             LEFT JOIN role_permissions rp ON rp.role_id = r.id
            WHERE r.id = $1${ofOrg}
            GROUP BY r.id`,
          roleParams,
        )
        if (!roleRow.rows.length) {
          return sendNamedRoleNotFound(res)
        }
        const storedCodes = roleRow.rows[0]?.permissions
        rolePermissionCodes = Array.isArray(storedCodes)
          ? storedCodes.filter((code): code is string => typeof code === 'string' && code.trim().length > 0)
          : []
      }
      if (parsedAdmissionNamespaces.length > 0) {
        const derivedNamespaces = deriveGrantNamespaces({
          roleId,
          permissionCodes: [...directPermissions, ...rolePermissionCodes],
        })
        for (const namespace of parsedAdmissionNamespaces) {
          if (!isNamespaceAdmissionControlledResource(namespace)) {
            return jsonError(res, 400, 'NAMESPACE_NOT_SUPPORTED', 'namespace is not managed by plugin admission controls')
          }
          if (!derivedNamespaces.includes(namespace)) {
            return jsonError(
              res,
              400,
              'ADMISSION_NAMESPACE_NOT_DERIVED',
              'admissionNamespaces must be derived from the selected role and preset',
            )
          }
        }
      }

      // Group and shift onboarding follows the session under enforce. An explicit org alone
      // is a platform-admin membership grant and keeps its independent authority below.
      // In strict mode every account has a home from the start: the session's organization, unless another one is named.
      // Naming one is a platform command, like a move of the home organization: the first administrator of a new
      // organization has to be made somewhere.
      const strict = isMultiOrgStrict()
      let attendanceOrgId: string | null = null
      if (cleanAttendanceGroupId || cleanDefaultShiftId || strict) {
        attendanceOrgId = strict || readAttendanceSessionOrgEnforceFlagV1()
          ? readAuthenticatedTenantId(req)
          : resolveAttendanceOnboardingOrgId(req)
        if (!attendanceOrgId) {
          return jsonError(res, 403, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required')
        }
      }

      if (cleanExplicitAttendanceOrgId) {
        // The owner's item-D text is "支持显式 attendanceOrgId（不依赖考勤组/班次）⇒ canonical
        // surface 变为真无条件" — it does not itself say how an unrecognized org id should be
        // handled, which is this PR's own open adjudication point (see the PR body's
        // explicit-org-path deviation note). Validated here against `directory_integrations` —
        // the org anchor every org acquires today (a `provider='local'` row via
        // `getOrCreateLocalIntegration`, or a `provider='dingtalk'` integration). Deliberately
        // does NOT auto-create an anchor for an unrecognized org id — that is the alternate
        // (auto-vivify) reading the PR body flags as NOT shipped; this one ships fail-closed
        // ("静默 fallback = 契约 bug").
        // MO-A2b: an organization exists when the registry (MO-A2a) holds it and it is not closed. An image that runs
        // before the MO-A2a migration has no registry (42P01): there it exists, as before, when it has a directory
        // integration (round 6 A2B-3b).
        const orgAnchorParams = [cleanExplicitAttendanceOrgId]
        let orgAnchor: { rows: { found: number }[] }
        try {
          orgAnchor = await query<{ found: number }>(
            `SELECT 1 AS found FROM orgs WHERE org_id = $1 AND status <> 'closed'`,
            orgAnchorParams,
          )
        } catch (error) {
          if ((error as { code?: unknown })?.code !== '42P01') throw error
          orgAnchor = await query<{ found: number }>(
            'SELECT 1 AS found FROM directory_integrations WHERE org_id = $1 LIMIT 1',
            orgAnchorParams,
          )
        }
        if (orgAnchor.rows.length === 0) {
          return jsonError(res, 404, 'ATTENDANCE_ORG_NOT_FOUND', 'attendanceOrgId does not match a known org')
        }
        if ((cleanAttendanceGroupId || cleanDefaultShiftId) && attendanceOrgId !== cleanExplicitAttendanceOrgId) {
          return jsonError(
            res,
            400,
            'ATTENDANCE_ORG_CONFLICT',
            'attendanceOrgId conflicts with the org resolved from attendanceGroupId/defaultShiftId',
          )
        }
        attendanceOrgId = namedOrg
      }

      const defaultShiftStartDate = cleanDefaultShiftId
        ? (cleanDefaultShiftStartDate || cleanHireDate || todayUtcDate())
        : null
      let attendanceGroupName: string | null = null
      let defaultShiftName: string | null = null
      if (attendanceOrgId && cleanAttendanceGroupId) {
        const groupRow = await query<{ id: string; name: string | null }>(
          `SELECT id, name
           FROM attendance_groups
           WHERE id = $1 AND org_id = $2`,
          [cleanAttendanceGroupId, attendanceOrgId],
        )
        if (!groupRow.rows.length) {
          return jsonError(res, 404, 'ATTENDANCE_GROUP_NOT_FOUND', 'Attendance group not found')
        }
        attendanceGroupName = groupRow.rows[0]?.name ?? null
      }
      if (attendanceOrgId && cleanDefaultShiftId) {
        const shiftRow = await query<{ id: string; name: string | null }>(
          `SELECT id, name
           FROM attendance_shifts
           WHERE id = $1 AND org_id = $2`,
          [cleanDefaultShiftId, attendanceOrgId],
        )
        if (!shiftRow.rows.length) {
          return jsonError(res, 404, 'DEFAULT_SHIFT_NOT_FOUND', 'Default shift not found')
        }
        defaultShiftName = shiftRow.rows[0]?.name ?? null
      }

      const userId = crypto.randomUUID()
      const passwordHash = await bcrypt.hash(password, getBcryptSaltRounds())
      const accountLabel = resolveUserAccountLabel({
        email: cleanEmail || null,
        username: cleanUsername,
        mobile: cleanMobile,
        userId,
      })

      const attendanceOnboarding = await createAdminUserBirthCommand({
        actorId: adminUserId,
        userId,
        email: cleanEmail || null,
        username: cleanUsername,
        name: cleanName,
        mobile: cleanMobile,
        employeeNo: cleanEmployeeNo,
        department: cleanDepartment,
        position: cleanPosition,
        hireDate: cleanHireDate,
        passwordHash,
        mustChangePassword,
        role: effectiveRole,
        directPermissions,
        isActive,
        roleId,
        admissionNamespaces: parsedAdmissionNamespaces,
        attendanceOrgId,
        attendanceGroupId: cleanAttendanceGroupId,
        attendanceGroupName,
        defaultShiftId: cleanDefaultShiftId,
        defaultShiftName,
        defaultShiftStartDate,
      })

      // Cache invalidation is a post-commit side effect, not part of the atomic write set.
      if (roleId) invalidateUserPerms(userId)
      if (directPermissions.length > 0) invalidateUserPerms(userId)

      const madeElsewhere = strict && attendanceOrgId !== actingOrgOf(req)
      await auditLog({
        ...(madeElsewhere ? { orgId: null } : {}),
        actorId: adminUserId,
        actorType: 'user',
        action: 'create',
        resourceType: 'user',
        resourceId: userId,
        meta: {
          ...(madeElsewhere ? { orgId: attendanceOnboarding?.orgId, actingOrgId: actingOrgOf(req) } : {}),
          email: cleanEmail,
          username: cleanUsername,
          mobile: cleanMobile,
          accountLabel,
          name: cleanName,
          adminUserId,
          role: effectiveRole,
          presetId: preset?.id || null,
          roleId: roleId || null,
          is_active: isActive,
          must_change_password: mustChangePassword,
          permissions: directPermissions,
          generatedPassword: requestedPassword.length === 0,
          attendanceOnboarding,
        },
      })

      const snapshot = await fetchUserAccessSnapshot(userId)
      if (!snapshot) {
        return jsonError(res, 500, 'USER_CREATE_FAILED', 'User created but failed to load access snapshot')
      }

      // Account creation has already committed. Explicit invites keep the login packet
      // if signing or recording fails, without handing out an unusable link.
      let issuedInvite: string | null = null
      if (cleanEmail && body.onboardingMode !== 'create') {
        try {
          const inviteToken = issueInviteToken({ userId, email: cleanEmail, presetId: preset?.id || null })
          const entry = await recordInvite({
            userId,
            email: cleanEmail,
            presetId: preset?.id || null,
            productMode: preset?.productMode || 'platform',
            roleId: roleId || preset?.roleId || null,
            invitedBy: adminUserId,
            inviteToken,
          })
          if (entry || body.onboardingMode === undefined) issuedInvite = inviteToken
        } catch (error) {
          if (body.onboardingMode !== 'invite') throw error
        }
      }

      return jsonOk(res, {
        ...snapshot,
        actorId: adminUserId,
        temporaryPassword: requestedPassword.length === 0 ? password : undefined,
        inviteToken: issuedInvite,
        onboarding: buildOnboardingPacket({
          email: cleanEmail || null,
          accountLabel,
          temporaryPassword: requestedPassword.length === 0 ? password : null,
          preset,
          inviteToken: issuedInvite,
        }),
        attendanceOnboarding,
      })
    } catch (error) {
      if (error instanceof AttendanceShiftReferenceUnavailableError) {
        return jsonError(res, error.status, error.code, error.message, error.details)
      }
      if (error instanceof AttendanceDefaultShiftNotFoundError) {
        return jsonError(res, error.status, error.code, error.message)
      }
      if (error instanceof AdminUserBirthAdmissionError) {
        if (error.code === 'NAMESPACE_NOT_SUPPORTED') {
          return jsonError(res, 400, 'NAMESPACE_NOT_SUPPORTED', 'namespace is not managed by plugin admission controls')
        }
        return jsonError(res, 400, 'ADMISSION_NAMESPACE_NOT_DERIVED', 'admissionNamespaces must be derived from the selected role and preset')
      }
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      if (error instanceof AttendanceW4OperationError && error.code === 'ATTENDANCE_CALCULATION_ROLLOUT_BUSY') {
        return jsonError(res, 503, 'ATTENDANCE_CALCULATION_ROLLOUT_BUSY', 'ATTENDANCE_CALCULATION_ROLLOUT_BUSY')
      }
      if (error instanceof LoginAliasClaimError) {
        // Fixed safe messages only — never echo error.stack / PG detail from nested drivers.
        if (error.code === 'ALIAS_CONFLICT') {
          return jsonError(res, 409, 'LOGIN_ALIAS_CONFLICT', error.message)
        }
        return jsonError(res, 500, 'LOGIN_ALIAS_FAILED', error.message)
      }
      if (isDatabaseSchemaError(error)) {
        return jsonError(res, 503, 'USER_CREATE_SCHEMA_UNAVAILABLE', 'Required user or attendance tables are not available until migrations are applied')
      }
      if (sendIfRecoveryAuthorityBusy(res, error)) return
      return sendAdminUsersServerFailure(req, res, 'USER_CREATE_FAILED', 'Failed to create user', error)
    }
  })

  r.patch('/api/admin/users/:userId/profile', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      // One budget for the request: it covers the profile transaction.
      const deadlineAt = requestWriteDeadlineAt()
      const userId = String(req.params.userId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')

      const hasName = typeof req.body?.name === 'string'
      const hasMobile = typeof req.body?.mobile === 'string'
      const hasEmployeeNo = typeof req.body?.employeeNo === 'string'
      const hasDepartment = typeof req.body?.department === 'string'
      const hasPosition = typeof req.body?.position === 'string'
      const hasHireDate = typeof req.body?.hireDate === 'string'
      const hasExpectedMobile = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'expectedMobile')
      if (!hasName && !hasMobile && !hasEmployeeNo && !hasDepartment && !hasPosition && !hasHireDate) {
        return jsonError(res, 400, 'PROFILE_FIELDS_REQUIRED', 'At least one profile field is required')
      }

      const profile = await fetchUserProfile(userId)
      if (!profile || (await keepOwnAccounts(query, orgId, [userId])).length === 0) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const nextName = hasName ? sanitizeName(String(req.body.name)) : profile.name
      const nextMobile = hasMobile ? sanitizeMobile(String(req.body.mobile)) : profile.mobile
      const nextEmployeeNo = hasEmployeeNo ? sanitizeOptionalProfileText(String(req.body.employeeNo), 64) : profile.employeeNo
      const nextDepartment = hasDepartment ? sanitizeOptionalProfileText(String(req.body.department), 100) : profile.department
      const nextPosition = hasPosition ? sanitizeOptionalProfileText(String(req.body.position), 100) : profile.position
      const nextHireDate = hasHireDate ? sanitizeHireDate(String(req.body.hireDate)) : profile.hireDate
      const expectedMobile = hasExpectedMobile
        ? req.body?.expectedMobile === null
          ? null
          : typeof req.body?.expectedMobile === 'string'
            ? sanitizeMobile(String(req.body.expectedMobile))
            : undefined
        : undefined

      if (hasName && (!nextName || nextName.length < 2 || nextName.length > 100)) {
        return jsonError(res, 400, 'INVALID_NAME', 'Name must be between 2 and 100 characters')
      }
      if (hasExpectedMobile && expectedMobile === undefined) {
        return jsonError(res, 400, 'INVALID_EXPECTED_MOBILE', 'expectedMobile must be string or null')
      }
      if (nextHireDate === undefined) {
        return jsonError(res, 400, 'INVALID_HIRE_DATE', 'hireDate must be YYYY-MM-DD or blank')
      }

      // Both the stored value and the witness are normalised the same way
      // (strip all whitespace, map empty to NULL) before comparison so legacy
      // rows like "138 0013 8000" don't spuriously fail CAS when the client
      // sends the already-sanitised "13800138000" witness.
      //
      // Mobile path TOCTOU fix: do NOT retire aliases from the pre-transaction
      // profile.mobile snapshot. Lock the users row FOR UPDATE, derive the
      // authoritative previous mobile from that locked row, then claim → update
      // → retire in the same transaction. A concurrent mobile writer cannot make
      // this route delete a stale prior alias.
      // Load-bearing alias writer hook: removing applyMobileLoginAliasChangeOrThrow
      // or the FOR UPDATE load must fail the admin_profile_mobile route/unit tests.
      type ProfileTxnClient = {
        query: <T extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: unknown[],
        ) => Promise<{ rows: T[] }>
      }

      const runProfileUpdate = async (
        client: ProfileTxnClient,
        fields: {
          name: string
          mobile: string | null
          employeeNo: string | null
          department: string | null
          position: string | null
          hireDate: string | null
        },
      ) => {
        const updateResult = await client.query<{ id: string }>(
          `UPDATE users
           SET name = $1,
               mobile = $2,
               employee_no = $3,
               department = $4,
               position = $5,
               hire_date = $6::date,
               updated_at = NOW()
           WHERE id = $7
             AND (
               $8::boolean = FALSE
               OR NULLIF(regexp_replace(COALESCE(mobile, ''), '\\s+', '', 'g'), '')
                  IS NOT DISTINCT FROM
                  NULLIF(regexp_replace(COALESCE($9::text, ''), '\\s+', '', 'g'), '')
             )
           RETURNING id`,
          [
            fields.name,
            fields.mobile,
            fields.employeeNo,
            fields.department,
            fields.position,
            fields.hireDate,
            userId,
            hasExpectedMobile,
            expectedMobile ?? null,
          ],
        )
        if (updateResult.rows.length === 0) {
          const err = new Error('User mobile changed before update was applied') as Error & {
            code?: string
          }
          err.code = 'PROFILE_MOBILE_CONFLICT'
          throw err
        }
      }

      // Authoritative before/after values for audit — mobile path refreshes from the locked row.
      let auditBefore = {
        name: profile.name,
        mobile: profile.mobile,
        employeeNo: profile.employeeNo,
        department: profile.department,
        position: profile.position,
        hireDate: profile.hireDate,
      }
      let auditAfter = {
        name: nextName,
        mobile: nextMobile,
        employeeNo: nextEmployeeNo,
        department: nextDepartment,
        position: nextPosition,
        hireDate: nextHireDate,
      }

      // In strict mode every update runs under the lock, where the organization of the account is asked once more.
      if (hasMobile || orgId !== undefined) {
        await transaction(async (client) => {
          type LockedProfileRow = {
            id: string
            name: string
            mobile: string | null
            employeeNo: string | null
            department: string | null
            position: string | null
            hireDate: string | null
          }
          // The user whose row is locked and written next is declared first.
          await declareUsersForAccessGraphWrite(client, [userId], { deadlineAt })
          const locked = await client.query(
            `SELECT ${ADMIN_USER_PROFILE_SELECT}
             FROM users
             WHERE id = $1
             FOR UPDATE`,
            [userId],
          )
          await assertOwnAccounts(client.query, orgId, [userId])
          const lockedRow = locked.rows[0] as LockedProfileRow | undefined
          if (!lockedRow) {
            const err = new Error('User not found') as Error & { code?: string }
            err.code = 'NOT_FOUND'
            throw err
          }

          // Authoritative previous mobile comes from the locked row only — never the
          // pre-transaction snapshot (stale profile.mobile would retire the wrong alias).
          const previousMobileFromLock = lockedRow.mobile
          const effectiveNextName = hasName ? nextName : lockedRow.name
          const effectiveNextMobile = hasMobile ? nextMobile : lockedRow.mobile
          const effectiveNextEmployeeNo = hasEmployeeNo ? nextEmployeeNo : lockedRow.employeeNo
          const effectiveNextDepartment = hasDepartment ? nextDepartment : lockedRow.department
          const effectiveNextPosition = hasPosition ? nextPosition : lockedRow.position
          const effectiveNextHireDate = hasHireDate ? nextHireDate : lockedRow.hireDate

          auditBefore = {
            name: lockedRow.name,
            mobile: lockedRow.mobile,
            employeeNo: lockedRow.employeeNo,
            department: lockedRow.department,
            position: lockedRow.position,
            hireDate: lockedRow.hireDate,
          }
          auditAfter = {
            name: effectiveNextName,
            mobile: effectiveNextMobile,
            employeeNo: effectiveNextEmployeeNo,
            department: effectiveNextDepartment,
            position: effectiveNextPosition,
            hireDate: effectiveNextHireDate,
          }

          const update = () => runProfileUpdate(client, {
            name: effectiveNextName,
            mobile: effectiveNextMobile,
            employeeNo: effectiveNextEmployeeNo,
            department: effectiveNextDepartment,
            position: effectiveNextPosition,
            hireDate: effectiveNextHireDate,
          })
          if (!hasMobile) return update()
          await applyMobileLoginAliasChangeOrThrow({
            userId,
            previousMobile: previousMobileFromLock,
            nextMobile: effectiveNextMobile,
            source: 'admin_profile_mobile',
            client,
            afterNewClaim: update,
          })
        })
      } else {
        await runProfileUpdate(
          {
            query: async (sql, params) => query(sql, params),
          },
          {
            name: nextName,
            mobile: nextMobile,
            employeeNo: nextEmployeeNo,
            department: nextDepartment,
            position: nextPosition,
            hireDate: nextHireDate,
          },
        )
      }

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'update',
        resourceType: 'user',
        resourceId: userId,
        meta: {
          adminUserId,
          before: auditBefore,
          after: auditAfter,
        },
      })

      const snapshot = await fetchUserAccessSnapshot(userId)
      return jsonOk(res, {
        ...snapshot,
        actorId: adminUserId,
      })
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'NOT_FOUND') {
        return jsonError(res, 404, 'NOT_FOUND', 'User not found')
      }
      if (code === 'PROFILE_MOBILE_CONFLICT') {
        return jsonError(res, 409, 'PROFILE_MOBILE_CONFLICT', 'User mobile changed before update was applied')
      }
      if (error instanceof LoginAliasClaimError) {
        if (error.code === 'ALIAS_CONFLICT') {
          return jsonError(res, 409, 'LOGIN_ALIAS_CONFLICT', error.message)
        }
        return jsonError(res, 500, 'LOGIN_ALIAS_FAILED', error.message)
      }
      return sendAdminUsersServerFailure(req, res, 'USER_PROFILE_UPDATE_FAILED', 'Failed to update user profile', error)
    }
  })

  r.get('/api/admin/users/:userId/access', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')

      const snapshot = await fetchUserAccessSnapshot(userId, orgId)
      if (!snapshot) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      return jsonOk(res, { ...snapshot, actorId: adminUserId })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'USER_ACCESS_FAILED', 'Failed to load user access', error)
    }
  })

  r.get('/api/admin/users/:userId/dingtalk-access', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')

      const profile = await fetchUserProfile(userId)
      if (!profile || (await keepOwnAccounts(query, orgId, [userId])).length === 0) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      return jsonOk(res, {
        userId,
        actorId: adminUserId,
        ...(await fetchDingTalkAccessSnapshot(userId, isMultiOrgStrict() ? actingOrgOf(req) ?? undefined : undefined)),
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'DINGTALK_ACCESS_FAILED', 'Failed to load DingTalk access', error)
    }
  })

  r.get('/api/admin/users/:userId/member-admission', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')

      const snapshot = await fetchMemberAdmissionSnapshot(userId, orgId)
      if (!snapshot) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const departments = localMemberProfileEnabled() && isLocalMemberProfileTenant(req)
        ? await listLocalProfileDepartments(adminUserId, userId)
        : []
      return jsonOk(res, {
        actorId: adminUserId,
        ...snapshot,
        ...(departments.length ? { localProfileDepartments: departments } : {}),
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'MEMBER_ADMISSION_FAILED', 'Failed to load member admission snapshot', error)
    }
  })

  r.patch('/api/admin/users/:userId/namespaces/:namespace/admission', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      const namespace = normalizeNamespace(req.params.namespace)
      const enabled = req.body?.enabled
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!namespace) return jsonError(res, 400, 'NAMESPACE_REQUIRED', 'namespace is required')
      if (typeof enabled !== 'boolean') return jsonError(res, 400, 'ENABLED_REQUIRED', 'enabled boolean is required')
      if (!isNamespaceAdmissionControlledResource(namespace)) {
        return jsonError(res, 400, 'NAMESPACE_NOT_SUPPORTED', 'namespace is not managed by plugin admission controls')
      }

      const profile = await fetchUserProfile(userId)
      if (!profile || (await keepOwnAccounts(query, orgId, [userId])).length === 0) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      await writePlatformNamespaceAdmissionCommand({
        orgId,
        actorId: adminUserId,
        userId,
        namespace,
        enabled,
      })
      const namespaceAdmissions = await listUserNamespaceAdmissionSnapshots(userId)
      invalidateUserPerms(userId)

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: enabled ? 'grant' : 'revoke',
        resourceType: 'user-namespace-admission',
        resourceId: `${userId}:${namespace}`,
        meta: {
          adminUserId,
          userId,
          namespace,
          enabled,
        },
      })

      return jsonOk(res, {
        actorId: adminUserId,
        userId,
        namespaceAdmissions,
      })
    } catch (error) {
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      return sendAdminUsersServerFailure(req, res, 'MEMBER_NAMESPACE_ADMISSION_FAILED', 'Failed to update namespace admission', error)
    }
  })

  r.post('/api/admin/users/namespaces/:namespace/admission/bulk', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const namespace = normalizeNamespace(req.params.namespace)
      const enabled = req.body?.enabled
      const userIds = normalizeUserIdList(req.body?.userIds)
      if (!namespace) return jsonError(res, 400, 'NAMESPACE_REQUIRED', 'namespace is required')
      if (typeof enabled !== 'boolean') return jsonError(res, 400, 'ENABLED_REQUIRED', 'enabled boolean is required')
      if (userIds.length === 0) return jsonError(res, 400, 'USER_IDS_REQUIRED', 'userIds array is required')
      if (!isNamespaceAdmissionControlledResource(namespace)) {
        return jsonError(res, 400, 'NAMESPACE_NOT_SUPPORTED', 'namespace is not managed by plugin admission controls')
      }

      const existingResult = await query<{ id: string }>(
        `SELECT id
         FROM users
         WHERE id = ANY($1::text[])`,
        [userIds],
      )
      const existingIds = new Set(await keepOwnAccounts(query, orgId, existingResult.rows.map((row) => row.id).filter(Boolean)))
      const missingUserIds = userIds.filter((userId) => !existingIds.has(userId))
      if (missingUserIds.length > 0) {
        return jsonError(res, 404, 'USERS_NOT_FOUND', 'One or more users were not found', { missingUserIds })
      }

      await writePlatformNamespaceAdmissionBulkCommand({
        orgId,
        actorId: adminUserId,
        namespace,
        enabled,
        userIds,
      })
      for (const userId of userIds) invalidateUserPerms(userId)
      await Promise.all(userIds.map((userId) => auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: enabled ? 'grant' : 'revoke',
        resourceType: 'user-namespace-admission',
        resourceId: `${userId}:${namespace}`,
        meta: {
          adminUserId,
          userId,
          namespace,
          enabled,
          mode: 'bulk',
          selectionSize: userIds.length,
        },
      })))

      return jsonOk(res, {
        actorId: adminUserId,
        namespace,
        enabled,
        updatedCount: userIds.length,
        userIds,
      })
    } catch (error) {
      if (error instanceof GrantTargetOutsideOrgError) {
        return jsonError(res, 404, 'USERS_NOT_FOUND', 'One or more users were not found', { missingUserIds: error.userIds })
      }
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      return sendAdminUsersServerFailure(req, res, 'MEMBER_NAMESPACE_ADMISSION_BULK_FAILED', 'Failed to update namespace admission in bulk', error)
    }
  })

  r.patch('/api/admin/users/:userId/dingtalk-grant', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const deadlineAt = requestWriteDeadlineAt()
      const userId = String(req.params.userId || '').trim()
      const enabled = req.body?.enabled
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (typeof enabled !== 'boolean') return jsonError(res, 400, 'ENABLED_REQUIRED', 'enabled boolean is required')

      const found = await transaction(async (client) => {
        await assertOwnAccounts(client.query, orgId, [userId])
        await declareUsersForAccessGraphWrite(client, [userId], { deadlineAt })
        const locked = await lockUsersForAccessGraphWrite(client, [userId])
        await assertOwnAccounts(client.query, orgId, [userId])
        if (!locked.has(userId)) return false
        if (enabled) await assertUsersCanEnableDingTalkGrant(client, [userId], { owners: locked, proofOf: () => req.body?.proof })
        await guardAdminLegacyGrantSwitch(client, { userId, actorId: adminUserId, enabled })
        await upsertDingTalkGrants(client, [userId], enabled, adminUserId)
        return true
      })
      if (!found) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: enabled ? 'grant' : 'revoke',
        resourceType: 'user-auth-grant',
        resourceId: `${userId}:${DINGTALK_PROVIDER}`,
        meta: {
          adminUserId,
          userId,
          provider: DINGTALK_PROVIDER,
          enabled,
        },
      })

      return jsonOk(res, {
        userId,
        actorId: adminUserId,
        ...(await fetchDingTalkAccessSnapshot(userId, isMultiOrgStrict() ? actingOrgOf(req) ?? undefined : undefined)),
      })
    } catch (error) {
      if (error instanceof StrictCredentialChainError && error.code === 'strict_connection') {
        return jsonError(res, 403, 'strict_connection', 'DingTalk legacy grant enable is closed for this connection')
      }
      if (error instanceof StrictCredentialChainError && error.code === 'strict_connection_ambiguous') {
        return jsonError(res, 503, 'strict_connection_ambiguous', 'DingTalk legacy grant disable cannot choose among strict connections')
      }
      if (error instanceof StrictCredentialChainError || error instanceof StrictLoginGrantError) {
        return jsonError(res, 503, 'grant_state_unavailable', 'Unable to verify DingTalk login authorization; please retry')
      }
      if (error instanceof AccountLinkRefusedError) return jsonError(res, 409, error.code, error.message)
      const message = (error as Error)?.message || 'Failed to update DingTalk access'
      if (message.includes('missing DingTalk openId')) {
        return jsonError(res, 400, 'DINGTALK_OPEN_ID_REQUIRED', message)
      }
      return sendAdminUsersServerFailure(req, res, 'DINGTALK_GRANT_UPDATE_FAILED', DINGTALK_GRANT_UNCONFIRMED_MESSAGE, error)
    }
  })

  r.post('/api/admin/users/dingtalk-grants/bulk', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const deadlineAt = requestWriteDeadlineAt()
      const enabled = req.body?.enabled
      const userIds = normalizeUserIdList(req.body?.userIds)
      if (typeof enabled !== 'boolean') return jsonError(res, 400, 'ENABLED_REQUIRED', 'enabled boolean is required')
      if (userIds.length === 0) return jsonError(res, 400, 'USER_IDS_REQUIRED', 'userIds array is required')
      if (enabled && orgId !== undefined && countProofsSent(req.body?.proofs) > MAX_CONFIRMATIONS_PER_REQUEST) {
        return jsonError(res, 400, 'CONFIRMATION_BATCH_TOO_LARGE', `at most ${MAX_CONFIRMATIONS_PER_REQUEST} confirmations in one request`)
      }

      const missingUserIds = await transaction(async (client) => {
        await assertOwnAccounts(client.query, orgId, userIds)
        await declareUsersForAccessGraphWrite(client, userIds, { deadlineAt })
        const locked = await lockUsersForAccessGraphWrite(client, userIds)
        await assertOwnAccounts(client.query, orgId, userIds)
        const missing = userIds.filter((userId) => !locked.has(userId))
        if (missing.length > 0) return missing
        if (enabled) {
          await assertUsersCanEnableDingTalkGrant(client, userIds, orgId === undefined ? undefined : {
            owners: locked, proofOf: proofsByUser(req.body?.proofs, userIds),
          })
        }
        await guardAdminLegacyGrantSwitchSet(client, { userIds, actorId: adminUserId, enabled })
        await upsertDingTalkGrants(client, userIds, enabled, adminUserId)
        return []
      })
      if (missingUserIds.length > 0) {
        return jsonError(res, 404, 'USERS_NOT_FOUND', 'One or more users were not found', { missingUserIds })
      }

      await Promise.all(userIds.map((userId) => auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: enabled ? 'grant' : 'revoke',
        resourceType: 'user-auth-grant',
        resourceId: `${userId}:${DINGTALK_PROVIDER}`,
        meta: {
          adminUserId,
          userId,
          provider: DINGTALK_PROVIDER,
          enabled,
          mode: 'bulk',
          selectionSize: userIds.length,
        },
      })))

      return jsonOk(res, {
        actorId: adminUserId,
        enabled,
        updatedCount: userIds.length,
        userIds,
      })
    } catch (error) {
      if (error instanceof GrantTargetOutsideOrgError) {
        return jsonError(res, 404, 'USERS_NOT_FOUND', 'One or more users were not found', { missingUserIds: error.userIds })
      }
      if (error instanceof StrictCredentialChainError && error.code === 'strict_connection') {
        return jsonError(res, 403, 'strict_connection', 'DingTalk legacy grant enable is closed for this connection')
      }
      if (error instanceof StrictCredentialChainError && error.code === 'strict_connection_ambiguous') {
        return jsonError(res, 503, 'strict_connection_ambiguous', 'DingTalk legacy grant disable cannot choose among strict connections')
      }
      if (error instanceof StrictCredentialChainError || error instanceof StrictLoginGrantError) {
        return jsonError(res, 503, 'grant_state_unavailable', 'Unable to verify DingTalk login authorization; please retry')
      }
      if (error instanceof AccountLinkRefusedError) return jsonError(res, 409, error.code, error.message)
      const message = (error as Error)?.message || 'Failed to update DingTalk access in bulk'
      if (message.includes('missing DingTalk openId')) {
        return jsonError(res, 400, 'DINGTALK_OPEN_ID_REQUIRED', message)
      }
      return sendAdminUsersServerFailure(req, res, 'DINGTALK_BULK_GRANT_UPDATE_FAILED', 'Failed to update DingTalk access in bulk', error)
    }
  })

  r.post('/api/admin/users/:userId/roles/assign', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      const roleId = String(req.body?.roleId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!roleId) return jsonError(res, 400, 'ROLE_REQUIRED', 'roleId is required')
      let expectedUpdatedAt: number | null
      try {
        expectedUpdatedAt = readOptionalExpectedUpdatedAt(req.body)
      } catch (error) {
        if (error instanceof ExpectedUpdatedAtInvalidError) {
          return jsonError(res, 400, error.code, error.message)
        }
        throw error
      }

      // Strict mode: a role made by another organization is as unknown as one nobody has, whomever it is for.
      const roleParams: unknown[] = [roleId]
      const ofOrg = orgRoleCondition({ actingOrgId: orgId, isAdminRole: true }, 'id', roleParams)
      const [roleRow, profile] = await Promise.all([
        query<{ id: string }>(`SELECT id FROM roles WHERE id = $1${ofOrg}`, roleParams),
        fetchUserProfile(userId),
      ])
      if (!roleRow.rows.length) return sendNamedRoleNotFound(res)
      if (!profile || (await keepOwnAccounts(query, orgId, [userId])).length === 0) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const membership = await assignPlatformUserRoleCommand({ orgId, actorId: adminUserId, userId, roleId, expectedUpdatedAt })
      await auditDelegatedAdminScopeCleanup({
        actorId: adminUserId,
        roleId,
        trigger: 'role_appointed',
        cleanup: membership?.delegatedAdminScopeCleanup,
      })
      const disabledNamespaces: string[] = []
      invalidateUserPerms(userId)

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'grant',
        resourceType: 'user-role',
        resourceId: `${userId}:${roleId}`,
        meta: {
          adminUserId,
          userId,
          roleId,
          disabledNamespaces,
        },
      })

      const snapshot = await fetchUserAccessSnapshot(userId)
      return jsonOk(res, {
        ...snapshot,
        changedRoleId: roleId,
        actorId: adminUserId,
        roleHeld: Boolean(snapshot?.roles?.includes(roleId)),
        membershipChanged: (membership?.rowCount ?? 0) > 0,
      })
    } catch (error) {
      if (error instanceof RoleModifiedError) {
        return jsonError(res, 409, 'ROLE_MODIFIED', error.message, { retryable: true })
      }
      if (sendIfRecoveryAuthorityBusy(res, error)) return
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      return sendAdminUsersServerFailure(req, res, 'ROLE_ASSIGN_FAILED', 'Failed to assign role', error)
    }
  })

  r.post('/api/admin/users/:userId/roles/unassign', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      const roleId = String(req.body?.roleId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!roleId) return jsonError(res, 400, 'ROLE_REQUIRED', 'roleId is required')

      const profile = await fetchUserProfile(userId)
      if (!profile || (await keepOwnAccounts(query, orgId, [userId])).length === 0) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const unassigned = await unassignPlatformUserRoleCommand({ orgId, actorId: adminUserId, userId, roleId })
      if (unassigned.blocked === true) {
        return jsonError(res, 409, 'LAST_PLATFORM_ADMIN', '至少保留一名可登录的平台管理员')
      }
      const { membership, disabledNamespaces } = unassigned
      await auditDelegatedAdminScopeCleanup({
        actorId: adminUserId,
        roleId,
        trigger: 'role_unassigned',
        cleanup: membership?.delegatedAdminScopeCleanup,
      })
      invalidateUserPerms(userId)

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'revoke',
        resourceType: 'user-role',
        resourceId: `${userId}:${roleId}`,
        meta: {
          adminUserId,
          userId,
          roleId,
          disabledNamespaces,
        },
      })

      const snapshot = await fetchUserAccessSnapshot(userId)
      return jsonOk(res, {
        ...snapshot,
        changedRoleId: roleId,
        actorId: adminUserId,
        roleHeld: Boolean(snapshot?.roles?.includes(roleId)),
        membershipChanged: (membership?.rowCount ?? 0) > 0,
      })
    } catch (error) {
      if (sendIfRecoveryAuthorityBusy(res, error)) return
      if (error instanceof AuthorizationInputBusyError) {
        return res.status(409).json({ ok: false, error: { code: 'AUTHORIZATION_INPUT_BUSY', message: 'Authorization inputs are busy; retry this change.', details: { retryable: true } } })
      }
      return sendAdminUsersServerFailure(req, res, 'ROLE_UNASSIGN_FAILED', 'Failed to unassign role', error)
    }
  })

  r.patch('/api/admin/users/:userId/status', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      // One budget for the request: it covers the status transaction and the session watermark.
      const deadlineAt = requestWriteDeadlineAt()
      const userId = String(req.params.userId || '').trim()
      const isActive = req.body?.isActive
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (typeof isActive !== 'boolean') return jsonError(res, 400, 'STATUS_REQUIRED', 'isActive boolean is required')
      if (userId === adminUserId && isActive === false) {
        return jsonError(res, 400, 'SELF_DISABLE_FORBIDDEN', 'Cannot disable your own account')
      }

      const updateResult = await transaction(async (client) => {
        // Asked before the wait as well: an account of another organization is neither waited for nor held.
        await assertOwnAccounts(client.query, orgId, [userId])
        // The subject and the actor are declared before any other lock. The subject is written;
        // the actor is only read as the basis of the decision, so the actor is taken shared.
        await declareUsersForAccessGraphWrite(client, [userId], { shared: [adminUserId], deadlineAt })
        // Disable shares the platform-admin lease with recycle and demotion.
        // Then admission locks and user rows, actor included, sorted. The token
        // claim that passed ensurePlatformAdmin is not re-read here.
        if (isActive === false) await lockPlatformAdminInvariant(client)
        const subjects = await lockSharedAccessSubjects(client, [userId, adminUserId])
        await assertOwnAccounts(client.query, orgId, [userId])
        await assertPlatformActorAuthority(client, subjects.get(adminUserId))
        const lockedUser = subjects.get(userId)
        if (!lockedUser) return null

        assertPendingUserCannotBeActivatedViaGenericStatusApi(
          lockedUser.activationStatus ?? '',
          isActive,
        )
        if (isActive === false && await isLastSignInPlatformAdmin(client, userId)) {
          const lastAdmin = new Error('至少保留一名可登录的平台管理员')
          ;(lastAdmin as Error & { code?: string }).code = 'LAST_PLATFORM_ADMIN'
          throw lastAdmin
        }
        if (lockedUser.deletedAt || lockedUser.purgedAt) {
          const recycled = new Error('账号在回收站中，请从回收站恢复后再修改状态')
          ;(recycled as Error & { code?: string }).code = 'USER_IN_RECYCLE_BIN'
          throw recycled
        }

        if (lockedUser.isActive !== isActive) {
          await client.query(
            `UPDATE users
             SET is_active = $1, updated_at = NOW()
             WHERE id = $2`,
            [isActive, userId],
          )
          await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
            userIds: [userId],
            actorId: adminUserId,
            reason: 'superseded by administrator user-status update',
          })
        }
        return { beforeIsActive: lockedUser.isActive }
      }).catch((error) => {
        const code = (error as Error & { code?: string }).code
        if (code === PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE) {
          return {
            pendingActivationError: error as Error,
          }
        }
        if (code === 'USER_IN_RECYCLE_BIN') {
          return { recycleError: error as Error }
        }
        if (code === 'LAST_PLATFORM_ADMIN') {
          return { lastAdminError: error as Error }
        }
        throw error
      })
      if (!updateResult) return jsonError(res, 404, 'NOT_FOUND', 'User not found')
      if ('recycleError' in updateResult) {
        return jsonError(res, 409, 'USER_IN_RECYCLE_BIN', updateResult.recycleError.message)
      }
      if ('lastAdminError' in updateResult) {
        return jsonError(res, 409, 'LAST_PLATFORM_ADMIN', updateResult.lastAdminError.message)
      }
      if ('pendingActivationError' in updateResult) {
        return jsonError(
          res,
          400,
          PENDING_ACTIVATE_BYPASS_FORBIDDEN_CODE,
          updateResult.pendingActivationError.message,
        )
      }

      const watermark = !isActive
        ? await sessionWatermarkOutcome(() => revokeUserSessions(userId, {
            updatedBy: adminUserId,
            reason: 'user-disabled',
            deadlineAt,
          }))
        : null
      const revocation = watermark?.written ? watermark.revocation : null
      const revocationFailed = watermark !== null && !watermark.written

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'update',
        resourceType: 'user',
        resourceId: userId,
        meta: {
          adminUserId,
          before: { is_active: updateResult.beforeIsActive },
          after: { is_active: isActive },
          revokedAfter: revocation?.revokedAfter || null,
          ...(revocationFailed ? sessionRevocationFailureMeta(watermark.outcomeUnknown) : {}),
        },
      })
      // The account is disabled; the watermark was not confirmed.
      if (revocationFailed) return sendSessionRevocationFailed(res, { isActive: false }, watermark.outcomeUnknown)

      const snapshot = await fetchUserAccessSnapshot(userId)
      return jsonOk(res, {
        ...snapshot,
        actorId: adminUserId,
      })
    } catch (error) {
      if (sendIfRecoveryAuthorityBusy(res, error)) return
      return sendAdminUsersServerFailure(req, res, 'USER_STATUS_FAILED', 'Failed to update user status', error)
    }
  })

  r.post('/api/admin/users/:userId/reset-password', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      // One budget for the request: it covers the password hash, the password write and the session watermark.
      const deadlineAt = requestWriteDeadlineAt()
      const userId = String(req.params.userId || '').trim()
      const requestedPassword = typeof req.body?.password === 'string' ? req.body.password.trim() : ''
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')

      const profile = await fetchUserProfile(userId)
      if (!profile || (await keepOwnAccounts(query, orgId, [userId])).length === 0) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const temporaryPassword = requestedPassword || generateTemporaryPassword()
      if (temporaryPassword.length < 8) {
        return jsonError(res, 400, 'PASSWORD_TOO_SHORT', 'Password must be at least 8 characters long')
      }

      const passwordHash = await bcrypt.hash(temporaryPassword, getBcryptSaltRounds())
      await transaction(async (client) => {
        await declareUsersForAccessGraphWrite(client, [userId], { deadlineAt })
        // The home organization moves under the same key only: what is read here stands until the commit.
        await assertOwnAccounts(client.query, orgId, [userId])
        await client.query(
          `UPDATE users
           SET password_hash = $1,
               must_change_password = TRUE,
               local_password_set = TRUE,
               updated_at = NOW()
           WHERE id = $2`,
          [passwordHash, userId],
        )
      })

      const watermark = await sessionWatermarkOutcome(() => revokeUserSessions(userId, {
        updatedBy: adminUserId,
        reason: 'password-reset',
        deadlineAt,
      }))
      const revocation = watermark.written ? watermark.revocation : null

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'update',
        resourceType: 'user-password',
        resourceId: userId,
        meta: {
          adminUserId,
          generated: requestedPassword.length === 0,
          revokedAfter: revocation?.revokedAfter || null,
          ...(watermark.written ? {} : sessionRevocationFailureMeta(watermark.outcomeUnknown)),
        },
      })
      // The password is replaced; the watermark may not have taken effect.
      if (!watermark.written) return sendSessionRevocationFailed(res, { passwordReset: true }, watermark.outcomeUnknown)

      return jsonOk(res, {
        userId,
        temporaryPassword,
        actorId: adminUserId,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'PASSWORD_RESET_FAILED', 'Failed to reset password', error)
    }
  })

  r.post('/api/admin/users/:userId/revoke-sessions', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')

      const profile = await fetchUserProfile(userId)
      if (!profile || (await keepOwnAccounts(query, orgId, [userId])).length === 0) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 255)
        : 'admin-force-logout'

      const watermark = await sessionWatermarkOutcome(() => revokeUserSessions(userId, {
        updatedBy: adminUserId,
        reason,
        deadlineAt: requestWriteDeadlineAt(),
        actingOrgId: orgId,
      }))
      const revocation = watermark.written ? watermark.revocation : null

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'revoke',
        resourceType: 'user-session',
        resourceId: userId,
        meta: {
          adminUserId,
          reason,
          revokedAfter: revocation?.revokedAfter || null,
          ...(watermark.written ? {} : sessionRevocationFailureMeta(watermark.outcomeUnknown)),
        },
      })
      // Only a confirmed watermark can be reported as a completed sign-out.
      if (!watermark.written) return sendSessionRevocationFailed(res, {}, watermark.outcomeUnknown)

      return jsonOk(res, {
        userId,
        revokedAfter: revocation?.revokedAfter || null,
        actorId: adminUserId,
        reason,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'SESSION_REVOKE_FAILED', 'Failed to revoke user sessions', error)
    }
  })

  r.get('/api/admin/roles', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return

    try {
      const roles = await fetchRoleCatalog(req)
      return jsonOk(res, {
        items: roles,
        total: roles.length,
        actorId: adminUserId,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ROLE_LIST_FAILED', 'Failed to list roles', error)
    }
  })

  r.get('/api/admin/audit-activity', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const scope = auditReadScope(req, res)
    if (scope === null) return

    try {
      const q = String(req.query.q || '').trim()
      const action = String(req.query.action || '').trim()
      const resourceType = String(req.query.resourceType || '').trim()
      const from = parseAuditRangeBoundary(req.query.from, 'start')
      const to = parseAuditRangeBoundary(req.query.to, 'end')
      const { page, pageSize, offset } = parsePagination(req.query as Record<string, unknown>, {
        defaultPage: 1,
        defaultPageSize: 20,
        maxPageSize: 100,
      })

      const values: unknown[] = [resourceType ? [resourceType] : [...ADMIN_AUDIT_RESOURCE_TYPES]]
      const where = [resourceType ? 'resource_type = ANY($1::text[])' : "(resource_type = ANY($1::text[]) OR resource_type = 'legacy-permission')"]

      if (action) {
        values.push(action)
        where.push(`action = $${values.length}`)
      }

      if (q) {
        values.push(`%${q}%`)
        where.push(
          `(COALESCE(resource_id, '') ILIKE $${values.length}
            OR COALESCE(action, '') ILIKE $${values.length}
            OR COALESCE(action_details::text, '') ILIKE $${values.length}
            OR COALESCE(user_email, '') ILIKE $${values.length}
            OR COALESCE(user_name, '') ILIKE $${values.length}
            OR COALESCE(actor_id, '') ILIKE $${values.length})`,
        )
      }

      if (from) {
        values.push(from)
        where.push(`created_at >= $${values.length}`)
      }

      if (to) {
        values.push(to)
        where.push(`created_at <= $${values.length}`)
      }

      const whereSql = `WHERE ${where.join(' AND ')}`
      const countResult = await queryAdminAuditFeed<{ c: number }>(
        `SELECT COUNT(*)::int AS c
         FROM $AUDIT_FEED
         ${whereSql}`,
        values, scope,
      )

      values.push(pageSize, offset)
      const itemsResult = await queryAdminAuditFeed<AdminAuditLogRow>(
        `SELECT
            id,
            created_at,
            event_type,
            event_category,
            event_severity,
            action,
            resource_type,
            resource_id,
            user_id,
            user_name,
            user_email,
            action_details,
            error_code, actor_id, source, source_id
         FROM $AUDIT_FEED
         ${whereSql}
         ORDER BY created_at DESC, source DESC, source_id DESC
         LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values, scope,
      )

      return jsonOk(res, {
        items: itemsResult.rows,
        page,
        pageSize,
        total: countResult.rows[0]?.c ?? 0,
        query: q,
        resourceType: resourceType || null,
        action: action || null,
        from,
        to,
        actorId: adminUserId,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ADMIN_AUDIT_LIST_FAILED', 'Failed to load admin audit activity', error)
    }
  })

  r.get('/api/admin/audit-activity/export.csv', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const scope = auditReadScope(req, res)
    if (scope === null) return

    try {
      const q = String(req.query.q || '').trim()
      const action = String(req.query.action || '').trim()
      const resourceType = String(req.query.resourceType || '').trim()
      const from = parseAuditRangeBoundary(req.query.from, 'start')
      const to = parseAuditRangeBoundary(req.query.to, 'end')
      const rawLimit = Number(req.query.limit || 1000)
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 5000) : 1000

      const values: unknown[] = [resourceType ? [resourceType] : [...ADMIN_AUDIT_RESOURCE_TYPES]]
      const where = [resourceType ? 'resource_type = ANY($1::text[])' : "(resource_type = ANY($1::text[]) OR resource_type = 'legacy-permission')"]

      if (action) {
        values.push(action)
        where.push(`action = $${values.length}`)
      }

      if (q) {
        values.push(`%${q}%`)
        where.push(
          `(COALESCE(resource_id, '') ILIKE $${values.length}
            OR COALESCE(action, '') ILIKE $${values.length}
            OR COALESCE(action_details::text, '') ILIKE $${values.length}
            OR COALESCE(user_email, '') ILIKE $${values.length}
            OR COALESCE(user_name, '') ILIKE $${values.length}
            OR COALESCE(actor_id, '') ILIKE $${values.length})`,
        )
      }

      if (from) {
        values.push(from)
        where.push(`created_at >= $${values.length}`)
      }

      if (to) {
        values.push(to)
        where.push(`created_at <= $${values.length}`)
      }

      values.push(limit)
      const rows = await queryAdminAuditFeed<AdminAuditLogRow>(
        `SELECT
            id,
            created_at,
            event_type,
            event_category,
            event_severity,
            action,
            resource_type,
            resource_id,
            user_id,
            user_name,
            user_email,
            action_details,
            error_code, actor_id, source, source_id
         FROM $AUDIT_FEED
         WHERE ${where.join(' AND ')}
         ORDER BY created_at DESC, source DESC, source_id DESC
         LIMIT $${values.length}`,
        values, scope,
      )

      const filename = `iam-admin-audit-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.write('id,created_at,resource_type,resource_id,action,event_type,event_severity,user_email,user_name,actor_id,source,source_id,error_code,action_details\n')

      for (const item of rows.rows) {
        const line = [
          item.id ?? '',
          item.created_at,
          item.resource_type || '',
          item.resource_id || '',
          item.action,
          item.event_type,
          item.event_severity,
          item.user_email || '',
          item.user_name || '',
          item.actor_id || '',
          item.source || '',
          item.source_id || '',
          item.error_code || '',
          JSON.stringify(item.action_details || {}),
        ].map((value) => {
          const text = String(value)
          return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
        }).join(',')
        res.write(`${line}\n`)
      }

      return res.end()
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ADMIN_AUDIT_EXPORT_FAILED', 'Failed to export admin audit activity', error)
    }
  })

  r.get('/api/admin/users/:userId/sessions', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')

      const profile = await fetchUserProfile(userId)
      if (!profile || (await keepOwnAccounts(query, orgId, [userId])).length === 0) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const sessions = await listUserSessions(userId)
      return jsonOk(res, {
        userId,
        items: sessions,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'SESSION_LIST_FAILED', 'Failed to load user sessions', error)
    }
  })

  r.post('/api/admin/users/:userId/sessions/:sessionId/revoke', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const userId = String(req.params.userId || '').trim()
      const sessionId = String(req.params.sessionId || '').trim()
      if (!userId) return jsonError(res, 400, 'USER_ID_REQUIRED', 'userId is required')
      if (!sessionId) return jsonError(res, 400, 'SESSION_ID_REQUIRED', 'sessionId is required')

      const profile = await fetchUserProfile(userId)
      if (!profile || (await keepOwnAccounts(query, orgId, [userId])).length === 0) return jsonError(res, 404, 'NOT_FOUND', 'User not found')

      const session = await getUserSession(sessionId)
      if (!session || session.userId !== userId) {
        return jsonError(res, 404, 'NOT_FOUND', 'Session not found')
      }

      const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 255)
        : 'admin-force-single-session-logout'

      const revocation = { revokedBy: adminUserId, reason }
      const revoked = orgId === undefined
        ? await revokeUserSession(sessionId, revocation)
        : await transaction(async (client) => {
          await declareUsersForAccessGraphWrite(client, [userId], { deadlineAt: requestWriteDeadlineAt() })
          await assertOwnAccounts(client.query, orgId, [userId])
          return revokeUserSession(sessionId, revocation, client)
        })

      if (!revoked) {
        return jsonError(res, 404, 'NOT_FOUND', 'Session not found')
      }

      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'revoke',
        resourceType: 'user-session',
        resourceId: sessionId,
        meta: {
          adminUserId,
          userId,
          sessionId,
          reason,
          revokedAt: revoked.revokedAt,
        },
      })

      return jsonOk(res, {
        userId,
        sessionId,
        revokedAt: revoked.revokedAt,
        actorId: adminUserId,
        reason,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'SESSION_REVOKE_FAILED', 'Failed to revoke session', error)
    }
  })

  r.get('/api/admin/session-revocations', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    try {
      const q = String(req.query.q || '').trim()
      const from = parseAuditRangeBoundary(req.query.from, 'start')
      const to = parseAuditRangeBoundary(req.query.to, 'end')
      const { page, pageSize, offset } = parsePagination(req.query as Record<string, unknown>, {
        defaultPage: 1,
        defaultPageSize: 20,
        maxPageSize: 100,
      })

      const values: unknown[] = []
      const where: string[] = []
      let actorOfOrg = ''

      // Strict mode: of the people of the organization, and by whom, the id included, only when that is one of them as well.
      if (orgId !== undefined) {
        values.push(orgId)
        where.push(ownAccountSql('target', `$${values.length}::text`))
        actorOfOrg = ` AND ${ownAccountSql('actor', `$${values.length}::text`)}`
      }

      if (q) {
        values.push(`%${q}%`)
        where.push(
          `(usr.user_id ILIKE $${values.length}
            OR COALESCE(target.email, '') ILIKE $${values.length}
            OR COALESCE(target.name, '') ILIKE $${values.length}
            OR COALESCE(actor.email, '') ILIKE $${values.length}
            OR COALESCE(actor.name, '') ILIKE $${values.length}
            OR COALESCE(usr.reason, '') ILIKE $${values.length})`,
        )
      }

      if (from) {
        values.push(from)
        where.push(`usr.updated_at >= $${values.length}`)
      }

      if (to) {
        values.push(to)
        where.push(`usr.updated_at <= $${values.length}`)
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const countResult = await query<{ c: number }>(
        `SELECT COUNT(*)::int AS c
         FROM user_session_revocations usr
         LEFT JOIN users target ON target.id = usr.user_id
         LEFT JOIN users actor ON actor.id = usr.updated_by${actorOfOrg}
         ${whereSql}`,
        values,
      )

      values.push(pageSize, offset)
      const rows = await query<AdminSessionRevocationRow>(
        `SELECT
            usr.user_id,
            usr.revoked_after,
            usr.updated_at,
            ${actorOfOrg ? 'actor.id AS updated_by' : 'usr.updated_by'},
            usr.reason,
            target.email AS user_email,
            target.name AS user_name,
            actor.email AS updated_by_email,
            actor.name AS updated_by_name
         FROM user_session_revocations usr
         LEFT JOIN users target ON target.id = usr.user_id
         LEFT JOIN users actor ON actor.id = usr.updated_by${actorOfOrg}
         ${whereSql}
         ORDER BY usr.updated_at DESC
         LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
      )

      return jsonOk(res, {
        items: rows.rows,
        page,
        pageSize,
        total: countResult.rows[0]?.c ?? 0,
        query: q,
        from,
        to,
        actorId: adminUserId,
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'SESSION_REVOCATION_LIST_FAILED', 'Failed to load session revocations', error)
    }
  })

  // T3 — promote pending_activation → activated (temp password / SSO-shaped source check).
  r.post('/api/admin/users/activate/bulk', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return

    const rawItems = req.body?.items
    if (
      !Array.isArray(rawItems)
      || rawItems.length === 0
      || rawItems.length > MAX_BULK_ACTIVATE_ITEMS
    ) {
      return jsonError(
        res,
        400,
        'ACTIVATE_BULK_INVALID',
        `items must contain between 1 and ${MAX_BULK_ACTIVATE_ITEMS} activation requests`,
      )
    }

    let items: ParsedActivateRequest[]
    try {
      items = rawItems.map((item) => parseActivateRequest(item))
      const seenUserIds = new Set<string>()
      for (const item of items) {
        if (seenUserIds.has(item.userId)) {
          return jsonError(
            res,
            400,
            'ACTIVATE_BULK_DUPLICATE_USER',
            'Each userId may appear only once in a bulk activation request',
          )
        }
        seenUserIds.add(item.userId)
      }
    } catch (error) {
      const mapped = mapActivateRequestError(error)
      return jsonError(res, mapped.status, mapped.code, mapped.message)
    }

    const results: BulkActivateResult[] = []
    for (const item of items) {
      try {
        const result = await activatePendingUser({
          ...item,
          adminUserId,
          actingOrgId: orgId,
        })
        await auditActivateSuccess(adminUserId, result, item.mode, 'admin_activate_bulk')
        results.push({ userId: item.userId, ok: true, result })
      } catch (error) {
        const mapped = mapActivateError(error)
        results.push({
          userId: item.userId,
          ok: false,
          error: {
            status: mapped.status,
            code: mapped.code,
            message: mapped.message,
            ...(mapped.retryable !== undefined ? { retryable: mapped.retryable } : {}),
          },
        })
      }
    }

    const successCount = results.filter((item) => item.ok).length
    const failureCount = results.length - successCount
    await auditLog({
      actorId: adminUserId,
      actorType: 'user',
      action: 'update',
      resourceType: 'user',
      resourceId: 'bulk-activate',
      meta: {
        source: 'admin_activate_bulk',
        requestedCount: results.length,
        successCount,
        failureCount,
      },
    })
    return jsonOk(res, {
      items: results,
      successCount,
      failureCount,
    })
  })

  r.post('/api/admin/users/:id/activate', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
    if (orgId === null) return
    let input: ParsedActivateRequest
    try {
      input = parseActivateRequest(req.body ?? {}, String(req.params.id || ''))
    } catch (error) {
      const mapped = mapActivateRequestError(error)
      return jsonError(res, mapped.status, mapped.code, mapped.message)
    }
    try {
      // claimAliases is NOT client-controllable: production activate always claims
      // email/username/mobile aliases inside the activation transaction.
      const result = await activatePendingUser({
        ...input,
        adminUserId,
        actingOrgId: orgId,
      }, undefined, { deadlineAt: requestWriteDeadlineAt() })
      await auditActivateSuccess(adminUserId, result, input.mode, 'admin_activate')
      return jsonOk(res, result)
    } catch (error) {
      const mapped = mapActivateError(error)
      return jsonError(res, mapped.status, mapped.code, mapped.message, mapped.retryable === undefined ? undefined : { retryable: mapped.retryable })
    }
  })

  // T2a — backfill aliases + collision report (does not switch Auth read path).
  r.post('/api/admin/login-aliases/backfill', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    try {
      const result = await backfillUserLoginAliases()
      await auditLog({
        actorId: adminUserId,
        actorType: 'user',
        action: 'update',
        resourceType: 'user_login_aliases',
        resourceId: 'backfill',
        meta: { ...result, cutoverEnabled: isAuthLoginAliasCutoverEnabled() },
      })
      return jsonOk(res, {
        ...result,
        cutoverEnabled: isAuthLoginAliasCutoverEnabled(),
      })
    } catch (error) {
      return sendAdminUsersServerFailure(req, res, 'ALIAS_BACKFILL_FAILED', 'Backfill failed', error)
    }
  })

  // T2b readiness probe (does not flip the env flag).
  // When the env switch is OFF, report ready based on admin-alias gate only — never
  // ready:true merely because cutover is disabled (that misled ops into flipping env).
  r.get('/api/admin/login-aliases/cutover-status', authenticate, async (req: Request, res: Response) => {
    const adminUserId = await ensurePlatformAdmin(req, res)
    if (!adminUserId) return
    try {
      const enabled = isAuthLoginAliasCutoverEnabled()
      const { hasActiveAdminWithPasswordAlias } = await import('../auth/login-alias-service')
      const adminAliasReady = await hasActiveAdminWithPasswordAlias()
      if (enabled) {
        await assertAliasCutoverAllowed()
      }
      return jsonOk(res, {
        enabled,
        ready: adminAliasReady,
        adminAliasReady,
        // Explicit: operators must not flip AUTH_LOGIN_USE_ALIASES until ready===true
        canEnableCutover: adminAliasReady,
      })
    } catch (error) {
      const code = (error as { code?: string })?.code
      if (code === 'ALIAS_CUTOVER_BLOCKED') {
        return jsonOk(res, {
          enabled: isAuthLoginAliasCutoverEnabled(),
          ready: false,
          adminAliasReady: false,
          canEnableCutover: false,
          code,
          message: (error as Error).message,
        })
      }
      return sendAdminUsersServerFailure(req, res, 'ALIAS_CUTOVER_STATUS_FAILED', 'Status failed', error)
    }
  })

  return r
}
