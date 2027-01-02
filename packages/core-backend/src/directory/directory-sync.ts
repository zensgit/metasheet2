import { DirectoryConnectionError, assertDirectoryConnectionEnabled, withDirectoryEnterpriseRegistration } from './connection-disable'
import { assertDirectoryConnectionOrgOpen, directorySourceRefusalOf, isDirectoryAdmitting, isDirectoryConnectionInUse, resolveDirectorySourceRefusal } from './org-directory-sources'
import { findOtherDirectoryAccountOwners } from './directory-account-owners'
import { recordDirectoryAccountOwnerConflict } from './account-owner-review'
import { belongsElsewhereRowSql, isHomeOrgElsewhere, isSingleHomeEnforced, refusingOutsideHome } from '../org/home-org'
import { keepGrantTargets } from '../org/grant-target'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { orgPeopleCondition } from '../org/org-directory-search'
import { activeMemberInOrgSql, filterActiveMembers, isAtHomeInOrg } from '../org/org-membership'
import { keepOrgRoles, orgRoleCondition } from '../org/role-home-org'
import { DirectoryUserPaginationError } from './directory-user-pagination'
import { readDirectoryIdentityVerification, type DirectoryIdentityVerification } from './integration-identity'
import * as bcrypt from 'bcryptjs'
import * as crypto from 'crypto'
import { buildOnboardingPacket } from '../auth/access-presets'
import { AccountLinkRefusedError, accountsGivenNewSignIn, type StoredSignInIdentity } from '../auth/account-link-refusal'
import { endInvitesAwayFromHome, recordInvite } from '../auth/invite-ledger'
import { issueInviteToken } from '../auth/invite-tokens'
import { consumeLinkConfirmation, isProofSent } from '../auth/login-identity-confirmation'
import { LoginNameRuleError, assertLoginName } from '../auth/login-name-rule'
import { validatePassword } from '../auth/password-policy'
import { PasswordPolicyError } from '../auth/password-policy-error'
import { assessSecurityActionPrivilege } from '../auth/security-action-privilege'
import { Logger } from '../core/logger'
import { transaction } from '../auth/user-access-transaction'
import { query } from '../db/pg'
import { RecoveryConflictError, translateRecoveryConflict } from '../db/recovery-conflict'
import {
  completeIdentityDeletion,
  sealExactAndCredentialSessions,
  connectionAdmitsLegacyGrant,
  credentialRevocationFlagOn,
  noRemainingLoginMethod,
  otherDirectorySourceRemains,
  selectCredentialLegs,
} from '../auth/strict-credential-chain'
import { sweepStaleDepartmentBindings } from './department-binding-reconciliation'
import {
  buildDirectoryAccountLinkedIdentityOpenIdSql,
  canDirectoryAccountEnableDingTalkGrant,
  resolveDirectoryAccountGrantOpenId,
  type DirectoryAccountGrantOpenIdSource,
} from './dingtalk-grant-open-id'
import {
  DIRECTORY_DEFAULT_PAGE_SIZE as DEFAULT_PAGE_SIZE,
  type DirectoryDepartmentRecord,
  type DirectoryIntegrationDiagnosticSummary,
  type DirectoryMemberRecord,
} from './directory-adapter'
import { resolveDirectoryAdapter } from './directory-adapter-registry'
import { previewAddedMembers, type DirectoryPreviewMember } from './directory-preview-members'
import './adapters'
import {
  PullSourceGateRowMovedError,
  runGatedPullSourceWrite,
  type PullSourceGateClient,
  type PullSourceWriteContext,
} from './pull-source-write-gate'
import {
  capturePriorDeptManagers,
  mergeDeptManagerIntoRaw,
  resolveManagerListForDept,
} from './department-manager-enrichment'
import {
  createDirectorySyncApiCallCounters,
  summarizeDirectorySyncApiCalls,
} from './directory-sync-api-telemetry'
import {
  DIRECTORY_LINK_NOT_ADMIN_UNBOUND_SQL,
  isAdminUnboundDirectoryLink,
} from './directory-link-intent'
import { assertDingTalkCorpAllowed } from '../integrations/dingtalk/runtime-policy'
import { YIDA_OPERATE_PERMISSION } from '../integration/yida-owner-identity'
import {
  deriveDelegatedAdminNamespace,
  isNamespaceAdmissionControlledResource,
  normalizeNamespace,
} from '../rbac/namespace-admission'
import { assignUserRoles, type RoleAssignmentScope } from '../rbac/role-assignment'
import { bumpSubjectAuthorizationVersions } from '../multitable/authz-version-protocol'
import { invalidateUserPerms } from '../rbac/service'
import { decryptStoredSecretValue, normalizeStoredSecretValue } from '../security/encrypted-secrets'
import { getBcryptSaltRounds } from '../security/auth-runtime-config'
import {
  buildUnusablePasswordHash,
  isDirectoryPendingActivationEnabled,
} from '../auth/user-activation'
import { LoginAliasClaimError, claimNonEmptyLoginAliasesOrThrow } from '../auth/login-alias-service'
import { normalizeLoginIdentifier } from '../auth/login-identifier'
import { SimpleCronExpression } from '../services/SchedulerService'
import {
  captureApprovalDepartureManagerContexts,
  type ApprovalDepartureManagerContext,
} from '../services/ApprovalDirectoryOrg'
import { deliverDirectorySyncFailureAlert, getDirectoryManagerBindingCoverage } from './directory-sync-alert-delivery'
import { classifyDirectoryFailureText, type FixedSentenceErrorClass } from './directory-failure-text'
import { resolveDirectoryScheduleTimezone } from './directory-sync-timezone'
import { acquireSourceSyncFreezeLock } from './source-sync-freeze-lock'
import { describeUserAccessBatchRefusal, requireUserAccessBatchCapacity, UserAccessBatchCapacityExceededError, UserAccessBatchCapacityNotConfiguredError } from '../auth/user-access-capacity'
import { isUserAccessBusyError, noteUserBornInTransaction, USER_ACCESS_BUSY_HTTP_CODE, USER_ACCESS_BUSY_MESSAGE, UserAccessUndeclaredError } from '../auth/user-access-lock'
import { applyWithDeclaredUsers } from './batch-user-plan'
import { isDirectoryDeprovisionEnabled } from './deprovision-flag'
import { applyDirectoryDeprovisionCandidate } from './deprovision-ledger'
import { noProspectiveDeactivation, orgVouchExists } from './departure-vouching'
import {
  DIRECTORY_DEPROVISION_POLICIES,
  resolveDirectoryDeprovisionPolicy,
  selectLeastDestructiveDirectoryDeprovisionPolicy,
  type DirectoryDeprovisionPolicy,
} from './deprovision-planner'
import {
  declareUsersForAccessGraphWrite,
  lockUsersForAccessGraphWrite,
  supersedeDeprovisionEvidenceForAccessGraphWrite,
  type AccessGraphTransactionClient,
  type LockedAccessGraphUser,
} from './access-graph-mutex'
import {
  evaluateDirectorySyncLocalAccountGate,
  resolveDirectorySyncMembershipWrite,
  type DirectorySyncLocalAccountSnapshot,
} from './directory-sync-membership-gate'

const logger = new Logger('DirectorySync')
const DEFAULT_ORG_ID = 'default'
const DEFAULT_PROVIDER = 'dingtalk'
// The connection test has no integration row to read a provider from.
const DIRECTORY_TEST_PROVIDER = DEFAULT_PROVIDER
const DEFAULT_ROOT_DEPARTMENT_ID = '1'
const DEFAULT_ADMISSION_MODE = 'manual_only'
const DEFAULT_MEMBER_GROUP_SYNC_MODE = 'disabled'
const DINGTALK_OPEN_ID_REQUIRED_FOR_GRANT_ERROR =
  'Directory account is missing DingTalk openId, so DingTalk login cannot be enabled yet: bind (or admit) the member without the DingTalk grant first, have them sign in with DingTalk once, then refresh this member and enable DingTalk login (or enable it from User Management)'

type JsonRecord = Record<string, unknown>
export type DirectoryAdmissionMode = 'manual_only' | 'auto_for_scoped_departments'
export type DirectoryMemberGroupSyncMode = 'disabled' | 'sync_scoped_departments'

export type DirectoryIntegrationConfig = {
  corpName: string | null
  appName: string | null
  appKey: string
  appSecret: string
  workNotificationAgentId: string
  rootDepartmentId: string
  baseUrl?: string
  pageSize?: number
  admissionMode: DirectoryAdmissionMode
  admissionDepartmentIds: string[]
  excludeDepartmentIds: string[]
  memberGroupSyncMode: DirectoryMemberGroupSyncMode
  memberGroupDepartmentIds: string[]
  memberGroupDefaultRoleIds: string[]
  memberGroupDefaultNamespaces: string[]
}

type DirectoryIntegrationRow = {
  id: string
  revision?: string
  org_id: string
  provider: string
  name: string
  status: string
  corp_id: string
  config: JsonRecord | string | null
  sync_enabled: boolean
  schedule_cron: string | null
  // Roadmap §7.8: NULL for every row created before this landed. NULL/'UTC'/'Etc/UTC' are
  // all "no configured timezone" — resolved via `resolveDirectoryScheduleTimezone`.
  schedule_timezone: string | null
  default_deprovision_policy: string
  last_sync_at: string | null
  last_success_at: string | null
  last_error: string | null
  created_at: string
  updated_at: string
  department_count?: number
  account_count?: number
  pending_link_count?: number
  linked_count?: number
  last_run_status?: string | null
}

type DirectoryRunRow = {
  id: string
  integration_id: string
  status: string
  started_at: string
  finished_at: string | null
  stats: JsonRecord | string | null
  error_message: string | null
  triggered_by: string | null
  trigger_source: string
  created_at: string
  updated_at: string
}

type DirectorySyncAlertRow = {
  id: string
  integration_id: string
  run_id: string | null
  level: string
  code: string
  message: string
  details: JsonRecord | string | null
  sent_to_webhook: boolean
  acknowledged_at: string | null
  acknowledged_by: string | null
  created_at: string
  updated_at: string
}

type DirectoryDepartmentRow = {
  id: string
  external_department_id: string
  name?: string
  full_path?: string | null
}

type DirectoryDepartmentSummaryRow = {
  directory_department_id: string
  integration_id: string
  provider: string
  external_department_id: string
  external_parent_department_id: string | null
  name: string
  full_path: string | null
  order_index: number
  is_active: boolean
  last_seen_at: string
  updated_at: string
  account_count: number
  linked_account_count: number
  child_count: number
}

type DirectoryAccountRow = {
  id: string
  corp_id: string | null
  external_user_id: string
  union_id: string | null
  open_id: string | null
  external_key: string
  name: string
  email: string | null
  mobile: string | null
  is_active: boolean
}

type DirectoryAccountLinkRow = {
  directory_account_id: string
  local_user_id: string | null
  link_status: string
  match_strategy: string | null
}

type ExternalIdentityRow = {
  external_key: string
  provider_union_id: string | null
  provider_open_id: string | null
  corp_id: string | null
  local_user_id: string
}

type LocalUserRow = {
  id: string
  email?: string | null
  username?: string | null
  mobile?: string | null
}

type DirectoryIntegrationAccountRow = {
  integration_id: string
  provider: string
  corp_id: string | null
  directory_account_id: string
  external_user_id: string
  union_id: string | null
  open_id: string | null
  /** buildDirectoryAccountLinkedIdentityOpenIdSql('a') — the same source the grant assertion reads. */
  linked_identity_open_id?: string | null
  external_key: string
  account_name: string
  account_email: string | null
  account_mobile: string | null
  account_is_active: boolean
  account_updated_at: string
  link_status: string | null
  match_strategy: string | null
  reviewed_by: string | null
  review_note: string | null
  link_updated_at: string | null
  local_user_id: string | null
  local_user_email: string | null
  local_user_username: string | null
  local_user_name: string | null
  department_paths: string[] | null
}

type DirectoryReviewItemRow = DirectoryIntegrationAccountRow & {
  review_kind: string
  review_reason: string
  missing_union_id: boolean
}

type DirectoryBindingUserRow = {
  id: string
  email: string | null
  username: string | null
  mobile: string | null
  name: string | null
  role: string
  is_active: boolean
}

type DirectoryBindingCandidateRow = DirectoryBindingUserRow & {
  mobile: string | null
}

type DirectoryLinkedAccountByUserRow = {
  local_user_id: string
  directory_account_id: string
}

type DirectoryIdentityByUserRow = StoredSignInIdentity

type DirectoryReviewRecommendationResult = {
  recommendations: DirectoryBindingRecommendation[]
  status: DirectoryBindingRecommendationStatus
}

type DirectoryBindingTargetAccountRow = {
  id: string
  integration_id: string
  provider: string
  corp_id: string | null
  external_user_id: string
  union_id: string | null
  open_id: string | null
  /**
   * The openId a DingTalk OAuth login recorded for the SAME person — the `provider_open_id` of the
   * `user_external_identities` row with the same provider, the same corp_id AND the same unionId
   * (see DIRECTORY_ACCOUNT_LINKED_IDENTITY_OPEN_ID_SQL). Optional: rows built in memory (auto-
   * admission) or by older fakes carry none, which means "no linked openId known".
   */
  linked_identity_open_id?: string | null
  external_key: string
  name: string
  email: string | null
  mobile: string | null
  is_active: boolean
}

type DirectoryAccountLinkedUserRow = {
  local_user_id: string | null
  local_user_email: string | null
  local_user_username: string | null
  local_user_name: string | null
}

type DirectorySyncPriorAccessRow = {
  account_id: string
  external_user_id: string
  is_active: boolean
  link_status: string | null
  local_user_id: string | null
}

export type DirectoryIntegrationSummary = {
  id: string
  orgId: string
  provider: string
  name: string
  status: string
  corpId: string
  syncEnabled: boolean
  scheduleCron: string | null
  scheduleTimezone: string | null
  defaultDeprovisionPolicy: string
  lastSyncAt: string | null
  lastSuccessAt: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
  config: {
    connectionDisabled?: true
    corpName: string | null
    appName: string | null
    identityStatus: 'unverified' | 'verified' | 'mismatch'
    identityVerification: DirectoryIdentityVerification | null
    appKey: string
    appSecretConfigured: boolean
    workNotificationAgentIdConfigured: boolean
    approvalCardLinkSecretConfigured: boolean
    approvalCardPublicAppUrl: string | null
    rootDepartmentId: string
    baseUrl: string | null
    pageSize: number
    admissionMode: DirectoryAdmissionMode
    admissionDepartmentIds: string[]
    excludeDepartmentIds: string[]
    memberGroupSyncMode: DirectoryMemberGroupSyncMode
    memberGroupDepartmentIds: string[]
    memberGroupDefaultRoleIds: string[]
    memberGroupDefaultNamespaces: string[]
  }
  stats: {
    departmentCount: number
    accountCount: number
    pendingLinkCount: number
    linkedCount: number
    lastRunStatus: string | null
  }
}

export type DirectoryDepartmentSummary = {
  id: string
  integrationId: string
  provider: string
  externalDepartmentId: string
  parentExternalDepartmentId: string | null
  name: string
  fullPath: string | null
  orderIndex: number
  isActive: boolean
  lastSeenAt: string
  updatedAt: string
  accountCount: number
  linkedAccountCount: number
  childCount: number
}

export type DirectoryIntegrationInput = {
  corpName?: string
  appName?: string
  name: string
  corpId: string
  appKey: string
  appSecret?: string
  rootDepartmentId?: string
  baseUrl?: string
  pageSize?: number
  admissionMode?: DirectoryAdmissionMode | string
  admissionDepartmentIds?: string[] | string
  excludeDepartmentIds?: string[] | string
  memberGroupSyncMode?: DirectoryMemberGroupSyncMode | string
  memberGroupDepartmentIds?: string[] | string
  memberGroupDefaultRoleIds?: string[] | string
  memberGroupDefaultNamespaces?: string[] | string
  syncEnabled?: boolean
  scheduleCron?: string | null
  // Roadmap §7.8: an IANA zone (e.g. 'Asia/Shanghai'), '' / null / 'UTC' / 'Etc/UTC' for the
  // default, or `undefined` (key absent) to leave whatever is currently saved untouched —
  // see `updateDirectoryIntegration`'s absent-vs-present handling.
  scheduleTimezone?: string | null
  defaultDeprovisionPolicy?: string
  status?: string
}

export type DirectoryIntegrationTestInput = DirectoryIntegrationInput & {
  integrationId?: string
}

export type NormalizedDirectoryIntegrationInput = Omit<
  DirectoryIntegrationInput,
  | 'name'
  | 'corpName'
  | 'appName'
  | 'corpId'
  | 'appKey'
  | 'appSecret'
  | 'rootDepartmentId'
  | 'admissionMode'
  | 'admissionDepartmentIds'
  | 'excludeDepartmentIds'
  | 'memberGroupSyncMode'
  | 'memberGroupDepartmentIds'
  | 'memberGroupDefaultRoleIds'
  | 'memberGroupDefaultNamespaces'
  | 'defaultDeprovisionPolicy'
  | 'status'
> & {
  corpName: string | null
  appName: string | null
  name: string
  corpId: string
  appKey: string
  appSecret: string
  workNotificationAgentId: string
  rootDepartmentId: string
  admissionMode: DirectoryAdmissionMode
  admissionDepartmentIds: string[]
  excludeDepartmentIds: string[]
  memberGroupSyncMode: DirectoryMemberGroupSyncMode
  memberGroupDepartmentIds: string[]
  memberGroupDefaultRoleIds: string[]
  memberGroupDefaultNamespaces: string[]
  defaultDeprovisionPolicy: string
  status: string
}

export type DirectoryIntegrationTestResult = {
  corpId: string
  rootDepartmentId: string
  appKey: string
  departmentSampleCount: number
  sampledDepartments: Array<{ id: string; name: string }>
  userSampleCount: number
  sampledUsers: Array<{ userId: string; name: string }>
  diagnostics: {
    rootDepartmentChildCount: number
    rootDepartmentDirectUserCount: number
    rootDepartmentDirectUserHasMore: boolean
    rootDepartmentDirectUserCountWithAccessLimit: number
    rootDepartmentDirectUserHasMoreWithAccessLimit: boolean
    sampledRootDepartmentUsers: Array<{ userId: string; name: string }>
    sampledRootDepartmentUsersWithAccessLimit: Array<{ userId: string; name: string }>
  }
  summary: DirectoryIntegrationDiagnosticSummary
  warnings: string[]
}

export type { DirectoryIntegrationDiagnosticSummary, DirectoryRootDepartmentDiagnosticSample } from './directory-adapter'

/**
 * @deprecated Provider pull code lives in `./adapters/dingtalk-directory-adapter`; these names
 * remain exported from here for existing callers.
 */
export {
  buildDirectoryIntegrationDiagnosticSummary,
  buildDirectoryIntegrationTestWarnings,
  fetchAllDepartments,
  fetchAllUsers,
  sampleRootDepartmentDiagnostics,
} from './adapters/dingtalk-directory-adapter'

export type DirectorySyncRunSummary = {
  id: string
  integrationId: string
  status: string
  startedAt: string
  finishedAt: string | null
  stats: JsonRecord
  errorMessage: string | null
  triggeredBy: string | null
  triggerSource: string
  createdAt: string
  updatedAt: string
}

export type DirectorySyncAlertFilter = 'all' | 'pending' | 'acknowledged'

export type DirectorySyncAlertSummary = {
  id: string
  integrationId: string
  runId: string | null
  level: string
  code: string
  message: string
  details: JsonRecord
  sentToWebhook: boolean
  acknowledgedAt: string | null
  acknowledgedBy: string | null
  createdAt: string
  updatedAt: string
}

export type DirectorySyncObservationStatus =
  | 'disabled'
  | 'missing_cron'
  | 'invalid_cron'
  | 'awaiting_first_run'
  | 'scheduler_observed'
  | 'configured_no_runs'
  | 'manual_only'
  | 'auto_observed'

export type DirectorySyncScheduleSnapshot = {
  integrationId: string
  syncEnabled: boolean
  scheduleCron: string | null
  scheduleTimezone: string | null
  cronValid: boolean
  nextExpectedRunAt: string | null
  lastRun: DirectorySyncRunSummary | null
  lastManualRun: DirectorySyncRunSummary | null
  lastAutomaticRun: DirectorySyncRunSummary | null
  observationStatus: DirectorySyncObservationStatus
  observationMessage: string
}

export type DirectoryReviewItemFilter = 'all' | 'pending_binding' | 'inactive_linked' | 'missing_identifier'

export type DirectoryBindingRecommendationReason = 'pending_link' | 'email' | 'mobile'

export type DirectoryBindingRecommendationStatusCode =
  | 'recommended'
  | 'no_exact_match'
  | 'ambiguous_exact_match'
  | 'pending_link_conflict'
  | 'linked_user_conflict'
  | 'external_identity_conflict'

export type DirectoryBindingRecommendation = {
  localUser: {
    id: string
    email: string | null
    username: string | null
    name: string | null
    mobile: string | null
    role: string
    isActive: boolean
  }
  reasons: DirectoryBindingRecommendationReason[]
}

export type DirectoryBindingRecommendationStatus = {
  code: DirectoryBindingRecommendationStatusCode
  message: string
}

export type DirectoryReviewItemSummary = {
  kind: DirectoryReviewItemFilter
  reason: string
  account: DirectoryIntegrationAccountSummary
  recommendations: DirectoryBindingRecommendation[]
  recommendationStatus: DirectoryBindingRecommendationStatus | null
  flags: {
    missingUnionId: boolean
    missingOpenId: boolean
  }
  actionable: {
    canBatchUnbind: boolean
    canConfirmRecommendation: boolean
  }
}

export type DirectoryIntegrationAccountSummary = {
  id: string
  integrationId: string
  provider: string
  corpId: string | null
  externalUserId: string
  unionId: string | null
  openId: string | null
  /**
   * Whether enabling DingTalk login is allowed for this member under DT-HARDEN-02 — computed by
   * the SAME predicate the bind/admit assertion runs (own openId, else the openId a DingTalk login
   * recorded for the same corp+unionId). The directory page gates its grant checkbox on this.
   */
  grantOpenIdAvailable: boolean
  externalKey: string
  name: string
  email: string | null
  mobile: string | null
  isActive: boolean
  updatedAt: string
  linkStatus: string
  matchStrategy: string | null
  reviewedBy: string | null
  reviewNote: string | null
  linkUpdatedAt: string | null
  localUser: {
    id: string
    email: string | null
    username: string | null
    name: string | null
  } | null
  departmentPaths: string[]
}

export type DirectoryAccountBindInput = {
  localUserRef: string
  adminUserId: string
  enableDingTalkGrant?: boolean
  /** Strict mode: the proof in which the local user confirmed the link. */
  proof?: unknown
}

export type DirectoryAccountBatchBindEntry = {
  accountId: string
  localUserRef: string
  enableDingTalkGrant?: boolean
  proof?: unknown
}

export type DirectoryAccountBatchAdmissionInput = {
  adminUserId: string
  enableDingTalkGrant?: boolean
}

export type DirectoryAccountUnbindInput = {
  adminUserId: string
  disableDingTalkGrant?: boolean
}

export type DirectoryAccountMutationResult = {
  account: DirectoryIntegrationAccountSummary
  previousLocalUser: {
    id: string
    email: string | null
    name: string | null
  } | null
}

export type DirectoryAccountManualAdmissionInput = {
  adminUserId: string
  name: string
  email?: string
  username?: string
  mobile?: string | null
  enableDingTalkGrant?: boolean
  password?: string
}

export type DirectoryAccountManualAdmissionResult = DirectoryAccountMutationResult & {
  user: {
    id: string
    email: string | null
    username: string | null
    name: string
    mobile: string | null
    role: string
    is_active: boolean
  }
  temporaryPassword?: string
  inviteToken: string | null
  /** Null when pending_activation — no usable password / login messaging. */
  onboarding: ReturnType<typeof buildOnboardingPacket> | null
  /** Actual grant applied (pending forces false regardless of request). */
  enableDingTalkGrantApplied: boolean
  activationStatus: 'pending_activation' | 'activated'
}

export type DirectoryAccountBatchAdmissionOutcome = {
  succeeded: DirectoryAccountManualAdmissionResult[]
  failed: Array<{ accountId: string; error: string }>
  /** What each `failed` entry was thrown as, index-aligned — see DirectoryAccountBatchOutcome.failedErrors. */
  failedErrors: unknown[]
}

export type DirectoryAutoAdmissionOnboardingPacket = {
  userId: string
  name: string
  email: string | null
  username: string | null
  mobile: string | null
  temporaryPassword: string
  onboarding: ReturnType<typeof buildOnboardingPacket>
}

export type DirectoryAutoAdmissionEligibility = {
  inScope: boolean
  missingEmail: boolean
  excluded?: boolean
}

export type DirectoryProjectedMemberGroupPlan = {
  externalDepartmentId: string
  name: string
  marker: string
  memberUserIds: string[]
}

export type DirectoryProjectedGovernanceGrantSet = {
  userIds: string[]
  roleIds: string[]
  namespaces: string[]
}

function parseJsonRecord(value: JsonRecord | string | null | undefined): JsonRecord {
  if (!value) return {}
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' ? parsed as JsonRecord : {}
    } catch {
      return {}
    }
  }
  return value
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : String(value ?? '').trim()
}

function normalizeMobileIdentifier(value: unknown): string {
  return normalizeText(value).replace(/\s+/g, '')
}

function normalizeOptionalText(value: unknown): string | null {
  const text = normalizeText(value)
  return text.length > 0 ? text : null
}

function sanitizeDirectoryAdmissionEmail(value: string): string {
  return normalizeText(value).toLowerCase().slice(0, 255)
}

function sanitizeDirectoryAdmissionName(value: string): string {
  return normalizeText(value).replace(/[<>'"&;]/g, '').slice(0, 100)
}

function sanitizeDirectoryAdmissionMobile(value: unknown): string | null {
  const text = normalizeMobileIdentifier(value)
  if (!text) return null
  return text.slice(0, 32)
}

function sanitizeDirectoryAdmissionUsername(value: unknown): string | null {
  const text = normalizeText(value).toLowerCase()
  if (!text) return null
  return text.slice(0, 64)
}

function resolveDirectoryAdmissionAccountLabel(options: {
  email?: string | null
  username?: string | null
  mobile?: string | null
  userId?: string | null
}): string {
  return options.email || options.username || options.mobile || options.userId || '由管理员单独告知'
}

export function buildDirectoryAutoAdmissionUsername(account: {
  id: string
  external_user_id: string
  union_id: string | null
  open_id: string | null
}): string {
  const stableSource = [
    normalizeText(account.external_user_id),
    normalizeText(account.union_id),
    normalizeText(account.open_id),
    normalizeText(account.id).replace(/-/g, ''),
  ].find((value) => value.length > 0) || 'user'
  const normalizedSource = stableSource
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const uniqueSuffix = normalizeText(account.id).replace(/-/g, '').slice(0, 8).toLowerCase() || 'account'
  const username = `dt_${normalizedSource || 'user'}_${uniqueSuffix}`
    .replace(/_+/g, '_')
    .slice(0, 64)
  return username.length >= 3 ? username : `dt_${uniqueSuffix}`
}

function generateDirectoryAdmissionTemporaryPassword(): string {
  return `Tmp-${crypto.randomBytes(8).toString('base64url')}9A`
}

function normalizePageSize(value: unknown): number {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return DEFAULT_PAGE_SIZE
  return Math.min(Math.max(Math.trunc(numeric), 1), 100)
}

function normalizeAdmissionMode(value: unknown, fallback: DirectoryAdmissionMode = DEFAULT_ADMISSION_MODE): DirectoryAdmissionMode {
  const normalized = normalizeText(value)
  if (normalized === 'auto_for_scoped_departments') return normalized
  return fallback
}

function normalizeMemberGroupSyncMode(
  value: unknown,
  fallback: DirectoryMemberGroupSyncMode = DEFAULT_MEMBER_GROUP_SYNC_MODE,
): DirectoryMemberGroupSyncMode {
  if (value === 'sync_scoped_departments') return 'sync_scoped_departments'
  if (value === 'disabled') return 'disabled'
  return fallback
}

function normalizeAdmissionDepartmentIds(value: unknown, fallback: string[] = []): string[] {
  const rawValues = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\n,]+/)
      : fallback
  const deduped = new Set<string>()
  for (const entry of rawValues) {
    const normalized = normalizeText(entry)
    if (!normalized) continue
    deduped.add(normalized)
  }
  return Array.from(deduped)
}

function normalizeExcludeDepartmentIds(value: unknown, fallback: string[] = []): string[] {
  return normalizeAdmissionDepartmentIds(value, fallback)
}

function normalizeMemberGroupDepartmentIds(value: unknown, fallback: string[] = []): string[] {
  return normalizeAdmissionDepartmentIds(value, fallback)
}

function normalizeMemberGroupDefaultRoleIds(value: unknown, fallback: string[] = []): string[] {
  const rawValues = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\n,]+/)
      : fallback
  const deduped = new Set<string>()
  for (const entry of rawValues) {
    const normalized = normalizeText(entry)
    if (!normalized) continue
    deduped.add(normalized)
  }
  return Array.from(deduped)
}

function normalizeMemberGroupDefaultNamespaces(value: unknown, fallback: string[] = []): string[] {
  const rawValues = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\n,]+/)
      : fallback
  const deduped = new Set<string>()
  for (const entry of rawValues) {
    const normalized = normalizeNamespace(entry)
    if (!normalized || !isNamespaceAdmissionControlledResource(normalized)) continue
    deduped.add(normalized)
  }
  return Array.from(deduped)
}

export function isDirectoryUserWithinAdmissionScope(
  userDepartmentIds: string[],
  allowedDepartmentIds: string[],
  departments: Map<string, Pick<DirectoryDepartmentRecord, 'id' | 'parentId'>>,
): boolean {
  if (allowedDepartmentIds.length === 0 || userDepartmentIds.length === 0) return false
  const allowed = new Set(allowedDepartmentIds.map((value) => normalizeText(value)).filter(Boolean))
  if (allowed.size === 0) return false

  for (const departmentId of userDepartmentIds.map((value) => normalizeText(value)).filter(Boolean)) {
    let currentId: string | null = departmentId
    const seen = new Set<string>()

    while (currentId && !seen.has(currentId)) {
      if (allowed.has(currentId)) return true
      seen.add(currentId)
      currentId = departments.get(currentId)?.parentId ?? null
    }
  }

  return false
}

export function evaluateDirectoryAutoAdmissionEligibility(options: {
  admissionMode: DirectoryAdmissionMode
  admissionDepartmentIds: string[]
  excludeDepartmentIds: string[]
  userDepartmentIds: string[]
  departments: Map<string, Pick<DirectoryDepartmentRecord, 'id' | 'parentId'>>
  email: string | null
}): DirectoryAutoAdmissionEligibility {
  if (options.admissionMode !== 'auto_for_scoped_departments') {
    return { inScope: false, missingEmail: false }
  }

  const inAllowedScope = isDirectoryUserWithinAdmissionScope(
    options.userDepartmentIds,
    options.admissionDepartmentIds,
    options.departments,
  )
  if (!inAllowedScope) return { inScope: false, missingEmail: false }

  const excluded = isDirectoryUserWithinAdmissionScope(
    options.userDepartmentIds,
    options.excludeDepartmentIds,
    options.departments,
  )
  if (excluded) {
    return { inScope: false, missingEmail: false, excluded: true }
  }

  return {
    inScope: true,
    missingEmail: !normalizeText(options.email),
  }
}

/**
 * Whether an admission makes an account that waits for activation. In strict mode always: the identity stored with a new
 * account is a way to sign in, and it is the owner who says yes to it, by activating the account.
 */
function admissionWaitsForActivation(): boolean {
  return isMultiOrgStrict() || isDirectoryPendingActivationEnabled()
}

/**
 * DT-HARDEN-07 — which department is the requester's PRIMARY one.
 *
 * `directory_account_departments.is_primary` is what `ApprovalDirectoryOrg` anchors on:
 * `direct_manager` and the whole `continuous_managers` chain start from the primary
 * department. It was derived as `departmentIds[0]`, i.e. wherever DingTalk happened to
 * put the department in `dept_id_list` (and, for a user first seen through another
 * department's listing, wherever the merge happened to put it). A multi-department
 * employee could therefore route approvals up the wrong management chain.
 *
 * DingTalk's `topapi/v2/user/get` has no unambiguous "main department" field. It returns
 * `dept_order_list: [{dept_id, order}]`, whose `order` is the employee's sort position
 * within each department — conventionally lowest for the primary department, but that is
 * NOT contractually documented. Silently switching the signal would change live approval
 * routing on an unverified assumption, so the order-based resolver ships DEFAULT-OFF
 * behind `DIRECTORY_PRIMARY_DEPT_FROM_ORDER`. Roadmap §6.8 gates enabling it on
 * confirming the field shape against a real tenant in staging.
 *
 * Either way the choice is now explicit, deterministic and testable rather than an
 * accident of array order.
 */
export function isDirectoryPrimaryDepartmentFromOrderEnabled(): boolean {
  return ['true', '1', 'yes'].includes(
    String(process.env.DIRECTORY_PRIMARY_DEPT_FROM_ORDER ?? '').trim().toLowerCase(),
  )
}

type DirectoryDepartmentOrderEntry = { departmentId: string; order: number }

export function parseDirectoryDepartmentOrderList(raw: unknown): DirectoryDepartmentOrderEntry[] {
  const source = asJsonRecord(raw)
  if (!source) return []
  const list = source.dept_order_list ?? source.deptOrderList
  if (!Array.isArray(list)) return []

  const entries: DirectoryDepartmentOrderEntry[] = []
  for (const item of list) {
    const record = asJsonRecord(item)
    if (!record) continue
    const departmentId = normalizeText(record.dept_id ?? record.deptId)
    const order = parseDepartmentOrderValue(record.order)
    if (!departmentId || order === null) continue
    entries.push({ departmentId, order })
  }
  return entries
}

/**
 * `Number()` folds null, '', [], and false to 0 — and 0 is the winning order. A missing or
 * malformed `order` must drop the entry, never silently elect its department primary.
 */
function parseDepartmentOrderValue(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function asJsonRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function resolveDirectoryPrimaryDepartmentId(user: {
  departmentIds: string[]
  source?: unknown
}): string | null {
  const departmentIds = user.departmentIds.map((value) => normalizeText(value)).filter(Boolean)
  if (departmentIds.length === 0) return null
  if (departmentIds.length === 1) return departmentIds[0]

  if (isDirectoryPrimaryDepartmentFromOrderEnabled()) {
    const ranked = parseDirectoryDepartmentOrderList(user.source)
      // Only departments the user actually belongs to; guards against stale entries.
      .filter((entry) => departmentIds.includes(entry.departmentId))
    if (ranked.length > 0) {
      // Lowest order wins; ties break by the user's own dept_id_list position so the
      // result is stable across syncs rather than dependent on payload iteration order.
      const best = ranked.reduce((winner, candidate) => {
        if (candidate.order !== winner.order) return candidate.order < winner.order ? candidate : winner
        return departmentIds.indexOf(candidate.departmentId) < departmentIds.indexOf(winner.departmentId)
          ? candidate
          : winner
      })
      return best.departmentId
    }
  }

  return departmentIds[0]
}

export type DirectoryAccountDepartmentWriteSummary = {
  membershipsWritten: number
  /** Accounts that ended the write with exactly one department flagged primary. */
  accountsWithPrimary: number
  /** Accounts whose departments were all unknown to this integration — nothing written. */
  accountsWithoutKnownDepartment: number
}

/**
 * DT-HARDEN-07 — writes `directory_account_departments`, including the `is_primary` flag
 * that `ApprovalDirectoryOrg` anchors approval routing on.
 *
 * This is a seam, not decoration. The flag used to be computed inline inside
 * `syncDirectoryIntegration`, whose orchestration has no test (it needs a live DingTalk).
 * The one line that decided a person's management chain was therefore unreachable from any
 * test: reverting it left the whole suite green. Extracting the write lets a real-DB golden
 * drive it directly — and any future rewrite of this body (a bulk `unnest` insert, say) has
 * to keep that golden passing rather than silently reverting to `departmentIds[0]`.
 */
/**
 * DT-PERF-01 — flatten (employee × department) membership into three parallel arrays for a
 * single `unnest` upsert. Exported because the per-row loop it replaced was the sync's largest
 * source of round trips, and its semantics — which pair exists, which one is primary, how a
 * repeated pair collapses — must be pinned by tests rather than re-derived by a reader.
 *
 * `isPrimary` comes from `resolveDirectoryPrimaryDepartmentId`, NOT from `departmentIds[0]`.
 * Reintroducing the array index here would silently revert DT-HARDEN-07's approval-routing fix,
 * which is why the real-DB golden drives the writer rather than this builder.
 */
export function buildDirectoryAccountDepartmentRows(
  users: Iterable<{ userId: string; departmentIds: string[]; source?: unknown }>,
  accountIdByExternalUserId: Map<string, { id: string }>,
  departmentIdByExternalDepartmentId: Map<string, string>,
): { accountIds: string[]; departmentIds: string[]; isPrimary: boolean[]; summary: DirectoryAccountDepartmentWriteSummary } {
  const accountIds: string[] = []
  const departmentIds: string[] = []
  const isPrimary: boolean[] = []
  const seen = new Set<string>()
  const summary: DirectoryAccountDepartmentWriteSummary = {
    membershipsWritten: 0,
    accountsWithPrimary: 0,
    accountsWithoutKnownDepartment: 0,
  }

  for (const user of users) {
    const account = accountIdByExternalUserId.get(user.userId)
    if (!account) continue

    // An explicit, deterministic primary department — approval manager routing anchors on
    // is_primary, so this must not be an accident of array order.
    const primaryDepartmentId = resolveDirectoryPrimaryDepartmentId(user)
    let wrotePrimary = false
    let wroteAny = false

    for (const departmentId of user.departmentIds) {
      const directoryDepartmentId = departmentIdByExternalDepartmentId.get(departmentId)
      if (!directoryDepartmentId) continue
      const pairKey = `${account.id}:${directoryDepartmentId}`
      if (seen.has(pairKey)) continue
      seen.add(pairKey)

      const primary = departmentId === primaryDepartmentId
      accountIds.push(account.id)
      departmentIds.push(directoryDepartmentId)
      isPrimary.push(primary)
      summary.membershipsWritten += 1
      wroteAny = true
      wrotePrimary = wrotePrimary || primary
    }

    if (!wroteAny) summary.accountsWithoutKnownDepartment += 1
    else if (wrotePrimary) summary.accountsWithPrimary += 1
  }

  return { accountIds, departmentIds, isPrimary, summary }
}

export async function upsertDirectoryAccountDepartments(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  input: {
    users: Iterable<{ userId: string; departmentIds: string[]; source?: unknown }>
    /** external_user_id → the account row (only `id` is read). */
    accountIdMap: Map<string, { id: string }>
    /** external_department_id → directory_departments.id */
    departmentIdMap: Map<string, string>
  },
): Promise<DirectoryAccountDepartmentWriteSummary> {
  const rows = buildDirectoryAccountDepartmentRows(input.users, input.accountIdMap, input.departmentIdMap)

  // DT-PERF-01: this is the highest-cardinality write in the sync — one row per
  // (employee × department), so a 2,000-employee tenant issued thousands of single-row round
  // trips inside the apply transaction, holding its locks open for the whole walk. One `unnest`
  // statement writes them all with identical semantics.
  if (rows.accountIds.length > 0) {
    await client.query(
      `INSERT INTO directory_account_departments (
         directory_account_id, directory_department_id, is_primary, created_at
       )
       SELECT account_id, department_id, is_primary, NOW()
         FROM unnest($1::uuid[], $2::uuid[], $3::boolean[])
           AS t(account_id, department_id, is_primary)
       ON CONFLICT (directory_account_id, directory_department_id)
       DO UPDATE SET is_primary = EXCLUDED.is_primary`,
      [rows.accountIds, rows.departmentIds, rows.isPrimary],
    )
  }

  return rows.summary
}

/**
 * Canonical Org MVP — B3 (normalized manager relation), #4215 §5.4.
 *
 * Set the first-class `is_manager` flag on ONE existing LOCAL membership row — the write
 * counterpart to the normalized read path in `ApprovalDirectoryOrg` (dual-source, precedence on
 * `is_manager`). It updates an existing membership; it does NOT create one (membership creation
 * stays owned by the B2 local-directory CRUD surface, #4317). This writer is called by the
 * `PATCH /api/admin/directory/local/memberships/:membershipId` route (platform-admin gated), which
 * supplies the server-resolved `orgId`, emits the set/unset audit event, and maps the discriminated
 * result: `updated` → 200 + audit, `archived` → 409, `not_found` → 404.
 *
 * SCOPE — the locked SELECT binds ALL of: the ORG (`i.org_id = $3`); the INTEGRATION
 * (`i.id = a.integration_id`, and the department's own integration via `d.integration_id =
 * a.integration_id`, so the account and the department must share ONE integration) AND that
 * integration's STATUS (`i.status = 'active'` — an inactive/disabled local integration is out of
 * scope, matching the read side's `selectActiveLocalIntegration`); the PROVIDER, checked on ALL
 * THREE joined rows (`i.provider = 'local'` AND `a.provider = 'local'` AND `d.provider = 'local'`
 * — an integration can be local while a child account/department row is mislabeled with a
 * different provider, e.g. a stray `'dingtalk'` row under a local integration, so the account and
 * department provider must each be checked independently, not inferred from the integration); and
 * the ACCOUNT/DEPARTMENT identity (`ad.directory_account_id` / `ad.directory_department_id`).
 * Anything malformed — an inactive local integration, a DingTalk-synced membership, a mislabeled
 * account or department row, a local-account × foreign-integration-department pair, or a cross-org
 * call (`orgId` naming a different org than the account's integration belongs to) — matches ZERO
 * rows, so the result is a no-op `{ outcome: 'not_found' }`, never an error and never a cross-scope
 * write. A row that IS in scope but whose account or department has been ARCHIVED (`is_active=false`)
 * yields `{ outcome: 'archived' }` — the PB4-2 read-only guard, enforced at this write point under
 * two explicit account-then-department `FOR UPDATE` row locks (fixed order §2, deadlock-free), NOT
 * delegated to any route pre-check.
 *
 * That local-only, active-only boundary is load-bearing: the resolver's DingTalk bit-identical
 * guarantee rests on `is_manager` staying default-false for every provider-synced row, so this
 * writer must never be able to flip it on a non-local or inactive membership.
 *
 * No audit here: this is the persistence primitive (it mirrors `upsertDirectoryAccountDepartments`,
 * which likewise does not audit). The membership-change audit row is written by its caller, the
 * local-directory membership route, next to every other B2 membership mutation's audit event.
 */
export type SetLocalMembershipManagerResult = { outcome: 'updated' | 'archived' | 'not_found' }

export async function setLocalMembershipManager(
  orgId: string,
  identity: { directoryAccountId: string; directoryDepartmentId: string },
  isManager: boolean,
): Promise<SetLocalMembershipManagerResult> {
  const normalizedOrgId = normalizeText(orgId) || DEFAULT_ORG_ID
  // PB4-2 (owner design lock, WRITE-POINT enforcement): the writer is the REAL archived guard — it
  // may NOT rely on any route pre-check. It locks the ACCOUNT row first, then the DEPARTMENT row, in
  // TWO explicit statements — the same fixed account-before-department order (design lock §2) the B2
  // membership writers use. A single-join `FOR UPDATE OF a, d` is deliberately NOT used: its row-lock
  // acquisition order is plan-dependent, so a concurrent add/switch (which locks account-then-
  // department explicitly) could grab the same pair in the opposite order and deadlock. Both
  // statements keep the full B3 scoping (membership exists AND account+department are under this
  // org's ACTIVE local integration); a row out of scope matches nothing → `not_found`. The is_active
  // reads and the write are in ONE transaction behind these locks, so a concurrent archive is
  // serialized: it commits first (we see is_active=false → `archived`) or waits behind us (we win,
  // it applies after). No getOrCreateLocalIntegration call — a manager write must not bootstrap.
  return await transaction(async (client) => {
    const accountRes = await client.query(
      `SELECT a.is_active
         FROM directory_account_departments ad
         JOIN directory_accounts a ON a.id = ad.directory_account_id
         JOIN directory_integrations i ON i.id = a.integration_id
        WHERE ad.directory_account_id = $1::uuid
          AND ad.directory_department_id = $2::uuid
          AND i.provider = 'local'
          AND i.status = 'active'
          AND a.provider = 'local'
          AND i.org_id = $3
          AND NOT EXISTS (
            SELECT 1 FROM directory_account_links profile
            WHERE profile.directory_account_id = a.id AND profile.link_status = 'profile'
          )
        FOR UPDATE OF a`,
      [identity.directoryAccountId, identity.directoryDepartmentId, normalizedOrgId],
    )
    const accountRow = accountRes.rows[0] as { is_active: boolean } | undefined
    if (!accountRow) return { outcome: 'not_found' }

    const departmentRes = await client.query(
      `SELECT d.is_active
         FROM directory_account_departments ad
         JOIN directory_accounts a ON a.id = ad.directory_account_id
         JOIN directory_departments d ON d.id = ad.directory_department_id
        WHERE ad.directory_account_id = $1::uuid
          AND ad.directory_department_id = $2::uuid
          AND d.integration_id = a.integration_id
          AND d.provider = 'local'
        FOR UPDATE OF d`,
      [identity.directoryAccountId, identity.directoryDepartmentId],
    )
    const departmentRow = departmentRes.rows[0] as { is_active: boolean } | undefined
    if (!departmentRow) return { outcome: 'not_found' }

    if (!accountRow.is_active || !departmentRow.is_active) return { outcome: 'archived' }

    await client.query(
      `UPDATE directory_account_departments
          SET is_manager = $3
        WHERE directory_account_id = $1::uuid AND directory_department_id = $2::uuid`,
      [identity.directoryAccountId, identity.directoryDepartmentId, isManager],
    )
    return { outcome: 'updated' }
  })
}

/**
 * DT-HARDEN-02: whether an auto-admitted account can be granted DingTalk login.
 * A grant needs a stable identity key: corp-scoped accounts key on corpId+openId,
 * so a corp account WITHOUT an openId cannot be granted (directory 通讯录's
 * user/get does not return openId — it only appears after a real DingTalk OAuth
 * bind); non-corp accounts key on unionId and are grantable. Mirrors
 * `assertDirectoryAccountCanEnableDingTalkGrant` exactly so auto-admission never
 * requests a grant the assertion would reject (which previously threw AFTER the
 * users row was inserted, leaving a committed orphan).
 */
export function resolveDirectoryAutoAdmissionCanGrantDingTalkLogin(
  account: DirectoryAccountGrantOpenIdSource,
): boolean {
  return canDirectoryAccountEnableDingTalkGrant(account)
}

// DT-HARDEN-02 predicate, openId resolution and linked-openId SQL live in
// ./dingtalk-grant-open-id so this module, the directory page verdict and pending-user activation
// all read ONE rule. Re-exported for existing importers.
export { resolveDirectoryAccountGrantOpenId }
export type { DirectoryAccountGrantOpenIdSource }

/**
 * The directory sync's per-member upsert (params $1..$16 in column order). A module constant so
 * directory-dingtalk-openid-grant-path.db.test.ts can run the exact statement against real
 * Postgres and prove the open_id CASE semantics.
 */
const DIRECTORY_ACCOUNT_UPSERT_SQL = `INSERT INTO directory_accounts (
     integration_id, provider, corp_id, external_user_id, union_id, open_id, external_key,
     name, nick, email, mobile, job_number, title, avatar_url, is_active, raw, last_seen_at, created_at, updated_at
   )
   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, true, $15::jsonb, $16, NOW(), NOW())
   ON CONFLICT (integration_id, external_user_id)
   DO UPDATE SET
     corp_id = EXCLUDED.corp_id,
     union_id = EXCLUDED.union_id,
     -- 通讯录 user/get never returns openId, so EXCLUDED.open_id is normally NULL: keep
     -- the openId a DingTalk login backfilled, but ONLY while it still describes the same
     -- person in the same corp. A changed unionId (or corp) means the stored openId may
     -- belong to someone else, and a stale openId would let a grant key on the wrong
     -- person (DT-HARDEN-02) — so it is cleared and must be re-learned from a login.
     open_id = CASE
       WHEN COALESCE(EXCLUDED.open_id, '') <> '' THEN EXCLUDED.open_id
       -- plain = on purpose: a NULL unionId (either side) is NOT the same person, so the openId is cleared
       WHEN directory_accounts.union_id = EXCLUDED.union_id
         AND directory_accounts.corp_id IS NOT DISTINCT FROM EXCLUDED.corp_id
         THEN directory_accounts.open_id
       ELSE NULL
     END,
     external_key = EXCLUDED.external_key,
     name = EXCLUDED.name,
     nick = EXCLUDED.nick,
     email = EXCLUDED.email,
     mobile = EXCLUDED.mobile,
     job_number = EXCLUDED.job_number,
     title = EXCLUDED.title,
     avatar_url = EXCLUDED.avatar_url,
     is_active = true,
     raw = EXCLUDED.raw,
     last_seen_at = EXCLUDED.last_seen_at,
     updated_at = NOW()
   RETURNING (xmax = 0) AS created`

// ONE builder for every reader: the bind/admit loaders (alias `account`) feed the grant
// assertion, and the account summary / review-item queries (alias `a`) feed the page's
// `grantOpenIdAvailable`, so the page can never gate the checkbox on a different rule.
const DIRECTORY_ACCOUNT_LINKED_IDENTITY_OPEN_ID_SQL = buildDirectoryAccountLinkedIdentityOpenIdSql('account')

/** The identity fields the matching cascade below needs from a pulled/upserted account. */
export type DirectoryIdentityMatchAccount = {
  corpId: string | null
  externalKey: string
  unionId: string | null
  openId: string | null
  email: string | null
  mobile: string | null
}

/**
 * Just enough of the existing link row to decide the two early outcomes of the cascade: the
 * administrator-unbound hold (`isAdminUnboundDirectoryLink`, all three columns) and the
 * already-linked short-circuit. `match_strategy` is required rather than optional so a caller
 * that forgets to pass it fails to type-check instead of silently losing the hold.
 */
export type DirectoryIdentityExistingLink = {
  local_user_id: string | null
  link_status: string
  match_strategy: string | null
}

export type DirectoryIdentityMatchMaps = {
  scopedExternalIdentityMap: Map<string, string>
  scopedUnionIdentityMap: Map<string, string>
  scopedOpenIdentityMap: Map<string, string>
  ambiguousScopedExternalIdentityKeys: Set<string>
  ambiguousScopedUnionIdentityKeys: Set<string>
  ambiguousScopedOpenIdentityKeys: Set<string>
  emailMap: Map<string, string>
  mobileMap: Map<string, string>
  ambiguousEmailKeys: Set<string>
  ambiguousMobileKeys: Set<string>
}

export type DirectoryIdentityMatchOutcome =
  | { matched: 'admin_unbound' }
  | { matched: 'already_linked' }
  | { matched: 'external_identity'; localUserId: string }
  | { matched: 'email'; localUserId: string }
  | { matched: 'mobile'; localUserId: string }
  | { matched: 'ambiguous' }
  | { matched: 'none' }

/**
 * The identity-matching cascade `syncDirectoryIntegration` walks for every pulled DingTalk
 * user, extracted so `previewDirectorySyncIntegration` can walk the exact same cascade
 * instead of approximating it. Order matters and mirrors apply: the administrator-unbound hold
 * first, then ambiguous external identity (including an account that was linked before the
 * duplicate appeared), then the already-linked short-circuit, external-identity (union/open id
 * or external_key), unique email, then unique mobile, then ambiguous-identifier.
 * `{ matched: 'none' }` is the ONLY outcome under which apply reaches the auto-admission
 * branch — that is the exact condition preview must gate `autoAdmissionCandidateCount` behind
 * to avoid over-counting accounts that would actually be linked (or already are) rather than
 * newly created.
 *
 * The hold sits before the ambiguity check on purpose: an account an administrator explicitly
 * unbound keeps that intent even when a duplicate identity appears later. Both outcomes leave
 * the account unlinked, but only `admin_unbound` keeps the persisted strategy untouched.
 */
export function resolveDirectoryIdentityMatch(
  account: DirectoryIdentityMatchAccount,
  existingLink: DirectoryIdentityExistingLink | null | undefined,
  maps: DirectoryIdentityMatchMaps,
): DirectoryIdentityMatchOutcome {
  if (isAdminUnboundDirectoryLink(existingLink)) return { matched: 'admin_unbound' }

  const scopedOpenIdentityKey = buildScopedIdentityKey(account.corpId, account.openId)
  const scopedUnionIdentityKey = buildScopedIdentityKey(account.corpId, account.unionId)
  const scopedExternalIdentityKey = buildScopedIdentityKey(account.corpId, account.externalKey)
  const hasAmbiguousExternalIdentity = (
    (scopedExternalIdentityKey !== null
      && maps.ambiguousScopedExternalIdentityKeys.has(scopedExternalIdentityKey))
    || (scopedOpenIdentityKey !== null
      && maps.ambiguousScopedOpenIdentityKeys.has(scopedOpenIdentityKey))
    || (scopedUnionIdentityKey !== null
      && maps.ambiguousScopedUnionIdentityKeys.has(scopedUnionIdentityKey))
  )
  if (hasAmbiguousExternalIdentity) return { matched: 'ambiguous' }

  if (existingLink && existingLink.link_status === 'linked' && existingLink.local_user_id) {
    return { matched: 'already_linked' }
  }

  const externalIdentityUserId = (scopedExternalIdentityKey
    ? maps.scopedExternalIdentityMap.get(scopedExternalIdentityKey)
    : undefined)
    || (scopedOpenIdentityKey ? maps.scopedOpenIdentityMap.get(scopedOpenIdentityKey) : undefined)
    || (scopedUnionIdentityKey ? maps.scopedUnionIdentityMap.get(scopedUnionIdentityKey) : undefined)
  if (externalIdentityUserId) {
    return { matched: 'external_identity', localUserId: externalIdentityUserId }
  }

  const emailKey = normalizeText(account.email).toLowerCase()
  const mobileKey = normalizeMobileIdentifier(account.mobile)
  const emailUserId = emailKey ? maps.emailMap.get(emailKey) : undefined
  const mobileUserId = mobileKey ? maps.mobileMap.get(mobileKey) : undefined
  const hasAmbiguousIdentifierMatch = (emailKey.length > 0 && maps.ambiguousEmailKeys.has(emailKey))
    || (mobileKey.length > 0 && maps.ambiguousMobileKeys.has(mobileKey))

  if (emailUserId) return { matched: 'email', localUserId: emailUserId }
  if (mobileUserId) return { matched: 'mobile', localUserId: mobileUserId }
  if (hasAmbiguousIdentifierMatch) return { matched: 'ambiguous' }
  return { matched: 'none' }
}

/**
 * DT-OPS-01 — offboarding policy executor.
 *
 * `directory_integrations.default_deprovision_policy` and
 * `directory_accounts.deprovision_policy_override` have been stored since the schema was
 * created and never enforced. Removing a member from DingTalk marked the shadow account
 * inactive and dropped it into the admin review queue, but their LOCAL account stayed
 * active: password login kept working, and `unbind` only cleared the identity.
 *
 * Two hazards shape this design:
 *  1. the column's DB default is already `mark_inactive`, so simply honouring the stored
 *     value would silently start deactivating users on the very next sync of every
 *     existing integration;
 *  2. deactivating the wrong person locks a real employee out.
 *
 * So the executor is env-gated (`DIRECTORY_DEPROVISION_ENABLED`, default off). With it
 * off — the shipped default — nothing is written and the run reports exactly what it
 * WOULD have done, giving an operator the preview the roadmap asks for before enabling.
 */
export {
  DIRECTORY_DEPROVISION_POLICIES,
  resolveDirectoryDeprovisionPolicy,
}
export type { DirectoryDeprovisionPolicy }

export { isDirectoryDeprovisionEnabled }

/**
 * An unrecognised stored value must never be interpreted as "do something destructive".
 * Anything we do not understand degrades to review-only.
 */
export type DirectoryDeprovisionOutcome = {
  applied: boolean
  /**
   * W4-PRE-1d (owner P2 item 1, #4530 review, issuecomment-5043752399, 2026-07-22): the
   * ORG-MEMBERSHIP candidate set — number of PEOPLE (not accounts; a user reached through two
   * departed accounts counts once) who, in THIS run's org, hold no OTHER active linked
   * directory account in that SAME org. This is now the circuit breaker's own input (owner P2
   * item 3) — see `evaluateDirectoryDeprovisionCircuitBreaker`'s call site below. Before
   * W4-PRE-1d this field was computed from a GLOBAL "no active binding ANYWHERE" guard, which
   * silently dropped a person who departed org A but is still employed in org B out of
   * candidacy entirely — see the file-level W4-PRE-1d note on `applyDirectoryDeprovisionPolicies`
   * for the full owner-confirmed defect. That global guard still exists — see
   * `globalCandidateCount` below — but it no longer gates membership candidacy, only the
   * grant/platform-user actions.
   */
  candidateCount: number
  manualReviewCount: number
  /**
   * W4-PRE-1d (owner P2 item 2): the GLOBAL candidate set, restricted to non-`manual_review`
   * org-membership candidates (`candidateCount` above) who ALSO hold no other active linked
   * directory account ANYWHERE (any org) — the pre-existing "任意位置无活跃绑定" guard,
   * relocated here from candidate selection. This is the set eligible for
   * `grantsDisabledCount` / `usersDeactivatedCount` this run; by construction it equals
   * `grantsDisabledCount` (both increment on the exact same condition, before the `enabled`
   * gate, mirroring that field's own attempt-not-flip semantics) — named separately so the
   * SET is visible on its own in run stats/logs per the two-candidate-set observability
   * requirement, not only inferable from the grant-specific field.
   */
  globalCandidateCount: number
  grantsDisabledCount: number
  usersDeactivatedCount: number
  /**
   * W4-PRE-1c (owner 裁决②, #4522 rev3 review, 2026-07-22, review-finding observability gap):
   * how many PEOPLE this run attempted a `user_orgs` deactivation for — every non-`manual_review`
   * org-membership candidate (W4-PRE-1d: no longer the same set as `grantsDisabledCount` — see
   * that field's own doc-comment on the W4-PRE-1d split), since the write is gated by the exact
   * same `if (options.enabled)` block for the exact same candidates. Named separately so the
   * `user_orgs` consequence is visible on its own in run stats/logs rather than requiring the
   * reader to know it is implied by `grantsDisabledCount`. Like that field, this counts an
   * ATTEMPT (preview mode included) — it does NOT mean the row actually flipped:
   * `deactivateUserOrgMembershipIfNoOtherActiveBinding` no-ops (without erroring) when the
   * org-scoped sibling check finds another active binding, or when no `user_orgs` row exists
   * yet. Whether it actually flipped is not tracked (the shared
   * helper's `UPDATE` has no `RETURNING`); this is attempt-visibility, not flip-visibility.
   */
  membershipDeactivationAttemptedCount: number
  /**
   * Strict-scope candidates. Not folded into `grantsDisabledCount`. Counts a
   * candidate whose departed connection has a login-scope row, including preview.
   */
  strictDeprovisionCandidateCount: number
  /**
   * Delta-review NIT-D3: per-candidate races (vanished user / concurrently-unbound source) are
   * SKIPPED rather than aborting the run — counted here so a run that silently skipped people is
   * distinguishable from one that considered them, without digging through logs.
   */
  skippedCandidateCount: number
  /** Set when the circuit breaker refused to act; `applied` is forced false. */
  abortedReason: DirectoryDeprovisionAbortReason | null
  affected: Array<{
    directoryAccountId: string
    localUserId: string
    policy: DirectoryDeprovisionPolicy
    /**
     * W4-PRE-1d (owner P2 item 2): whether this person was in `globalCandidateCount` — no
     * other active linked directory account ANYWHERE (any org) at the time the global check
     * ran. `false` means org-membership deactivation was (maybe) attempted but grant-disable
     * and platform-user deactivation were NOT — they stayed exactly as they were. Values-free:
     * a boolean, not the sibling's identity.
     */
    globallyClear: boolean
  }>
  /**
   * W4-PRE-1c item B (owner 裁决②, #4522 rev3 review, 2026-07-22): `manual_review` never
   * writes anything — `manualReviewCount` alone cannot answer WHO is pending. This is the
   * same (directoryAccountId, localUserId) shape as `affected`, plus `orgId` (every entry
   * from one call shares the same org, but the run-stats consumer — `GET
   * /integrations/:integrationId/runs`, see `admin-directory.ts` — should not have to
   * cross-reference the integration to learn it). Populated regardless of `enabled`
   * (preview and real runs both resolve policy the same way; only the WRITE is gated).
   * Values-free: ids only, no name/email/mobile.
   */
  manualReviewPending: Array<{
    directoryAccountId: string
    localUserId: string
    orgId: string
  }>
}

type DeprovisionCandidateRow = {
  directory_account_id: string
  local_user_id: string
  deprovision_policy_override: string | null
}

/**
 * DT-OPS-01 circuit breaker. "Absent from the fetch" is NOT the same as "departed": a blank
 * `name` is silently dropped by the client, a missing `list` yields zero users with no error,
 * `contain_access_limit:false` hides restricted members (this repo already ships
 * `sampleRootDepartmentDiagnostics` precisely because that happens), and a narrowed
 * `rootDepartmentId` shrinks the whole tree. Before this executor existed,
 * `directory_accounts.is_active` was never load-bearing — now it decides whether a person
 * can log in, and there is no reactivation path in the product. So a suspicious fetch
 * refuses to deprovision anyone rather than trusting a flag that was never built for this.
 */
export const DIRECTORY_DEPROVISION_MAX_BATCH = (() => {
  const raw = Number(process.env.DIRECTORY_DEPROVISION_MAX_BATCH)
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 25
})()

export type DirectoryDeprovisionAbortReason = 'empty_directory_fetch' | 'batch_exceeds_max'

export function evaluateDirectoryDeprovisionCircuitBreaker(options: {
  syncedAccountCount: number
  candidateCount: number
  maxBatch?: number
}): DirectoryDeprovisionAbortReason | null {
  // Every account "vanished" — that is a broken fetch, not an evacuated company.
  if (options.syncedAccountCount === 0) return 'empty_directory_fetch'
  if (options.candidateCount > (options.maxBatch ?? DIRECTORY_DEPROVISION_MAX_BATCH)) return 'batch_exceeds_max'
  return null
}

/**
 * W4-PRE-1d — candidate-set split (owner P1/P2, #4530 review, issuecomment-5043752399,
 * 2026-07-22).
 *
 * Owner's confirmed P1, verbatim: "全局 sibling guard（directory-sync.ts:1425）把「A 离职但仍
 * 在 B 任职」的用户整体排除出候选集 ⇒ A/B membership 都保持 active"。Before this PR, the ONE
 * candidate-selection query used a GLOBAL "no active linked directory account anywhere" guard
 * for everything: whether a person was a candidate AT ALL, whether their `user_orgs` row for
 * THIS org got deactivated, and whether their grant/platform account did too. A person who left
 * org A's directory but is still genuinely employed via org B's directory was globally
 * disqualified from candidacy — org A's own membership stayed active forever, with no other
 * mechanism to ever clear it.
 *
 * The fix splits candidacy into the two sets the owner named:
 *   1. ORG-MEMBERSHIP candidates (`candidateCount` / `byUser` below) — org-scoped: excluded
 *      only by another ACTIVE linked account in THIS SAME org. Governs `user_orgs` deactivation
 *      AND is now the circuit breaker's input (owner P2 item 3).
 *   2. GLOBAL candidates (`globalCandidateCount` / `globallyClearUserIds` below) — the
 *      pre-existing "anywhere" guard, relocated here. Governs ONLY the DingTalk grant-disable
 *      and (for `mark_inactive`) `users.is_active` writes. An active member of another
 *      organization is not one either, whether or not a directory lists them there.
 * A person can now be set-1-yes/set-2-no: org A membership deactivates, grant and platform
 * account survive because org B still vouches for them.
 */
export async function applyDirectoryDeprovisionPolicies(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  options: {
    integrationId: string
    runId: string
    triggeredBy: string
    /** Ids of the accounts this run *transitioned* to inactive. NOT the lifetime backlog. */
    deactivatedAccountIds: string[]
    /** How many accounts the DingTalk fetch actually returned — the circuit breaker's input. */
    syncedAccountCount: number
    integrationDefaultPolicy: string
    enabled: boolean
    maxBatch?: number
  },
): Promise<DirectoryDeprovisionOutcome> {
  const outcome: DirectoryDeprovisionOutcome = {
    applied: options.enabled,
    candidateCount: 0,
    manualReviewCount: 0,
    globalCandidateCount: 0,
    grantsDisabledCount: 0,
    usersDeactivatedCount: 0,
    membershipDeactivationAttemptedCount: 0,
    strictDeprovisionCandidateCount: 0,
    skippedCandidateCount: 0,
    abortedReason: null,
    affected: [],
    manualReviewPending: [],
  }

  if (options.deactivatedAccountIds.length === 0) return outcome

  // W4-PRE-1d (owner P2, #4530 review, issuecomment-5043752399, 2026-07-22): resolved EAGERLY
  // now — the org-membership candidate SELECT below is itself org-scoped and needs it as a
  // WHERE parameter. (Pre-W4-PRE-1d this was resolved lazily; that is no longer possible.)
  const orgId = await resolveDirectoryAccountOrgId(client, options.integrationId)

  // W4-PRE-1d item 1 (owner P2, #4530 review — the owner's own confirmed-fact quote: "全局
  // sibling guard（directory-sync.ts:1425）把「A 离职但仍在 B 任职」的用户整体排除出候选集 ⇒
  // A/B membership 都保持 active"):
  //
  // ORG-MEMBERSHIP candidates — accounts this run just deactivated, whose linked local user
  // has no OTHER active linked directory account in THIS SAME org (`i.org_id = $2`). Mirrors
  // `deactivateUserOrgMembershipIfNoOtherActiveBinding`'s own org-scoped predicate exactly
  // (same three clauses: linked, active, same org) so candidate SELECTION and the WRITE agree
  // on who still "works here". A user who departed org A but is still actively employed in a
  // DIFFERENT org B is now correctly a candidate for org A (the P1 defect this fixes) — the
  // separate GLOBAL guard below decides only whether the grant/platform-user actions may also
  // fire, never whether org A's own membership may be deactivated.
  const candidates = await client.query(
    `SELECT a.id::text AS directory_account_id,
            l.local_user_id,
            a.deprovision_policy_override
       FROM directory_accounts a
       JOIN directory_account_links l
         ON l.directory_account_id = a.id
        AND l.link_status = 'linked'
        AND l.local_user_id IS NOT NULL
      WHERE a.id = ANY($1::uuid[])
        AND a.is_active = FALSE
        AND NOT ${orgVouchExists({ user: 'l.local_user_id', prospectiveParam: 3, orgParam: 2 })}
        -- MO-A3a: a person of another organization is not this connection's to switch off.
        AND NOT ${belongsElsewhereRowSql('l.local_user_id', '$2::text')}`,
    [options.deactivatedAccountIds, orgId, noProspectiveDeactivation()],
  )

  // One decision per PERSON, not per account: a user reached through two departed accounts
  // must not be audited twice, nor deactivated under the harsher of two policies.
  const byUser = new Map<string, { directoryAccountId: string; policy: DirectoryDeprovisionPolicy }>()
  for (const row of candidates.rows as DeprovisionCandidateRow[]) {
    const policy = resolveDirectoryDeprovisionPolicy(options.integrationDefaultPolicy, row.deprovision_policy_override)
    const existing = byUser.get(row.local_user_id)
    const selectedPolicy = existing
      ? selectLeastDestructiveDirectoryDeprovisionPolicy([
          existing.policy,
          policy,
        ])
      : policy
    if (!existing || selectedPolicy !== existing.policy) {
      byUser.set(row.local_user_id, {
        directoryAccountId: row.directory_account_id,
        policy: selectedPolicy,
      })
    }
  }

  // W4-PRE-1d item 3 (owner P2 — "breaker 改用组织成员候选数（防大批跨组织失活绕上限）"): the
  // breaker's input is the ORG-MEMBERSHIP candidate count computed above, not a
  // globally-filtered count — a batch of cross-org membership deactivations can no longer
  // slip under the cap just because each person also holds an active binding elsewhere.
  outcome.candidateCount = byUser.size

  const abortReason = evaluateDirectoryDeprovisionCircuitBreaker({
    syncedAccountCount: options.syncedAccountCount,
    candidateCount: outcome.candidateCount,
    maxBatch: options.maxBatch,
  })
  if (abortReason) {
    outcome.abortedReason = abortReason
    outcome.applied = false
    logger.error(
      `Directory deprovision ABORTED for ${options.integrationId}: ${abortReason} `
      + `(${outcome.candidateCount} candidate(s), ${options.syncedAccountCount} account(s) fetched). `
      + 'Nothing was deprovisioned. Verify the DingTalk fetch (contact-scope, root department, access-limited members) before retrying.',
    )
    return outcome
  }

  const orderedCandidates = [...byUser.entries()].sort(([leftUserId], [rightUserId]) =>
    leftUserId.localeCompare(rightUserId),
  )
  // One scope per run: the ledger's effects-column probe is cached on it, so a run with several
  // candidates probes once; a pooled client is never the cache key.
  const ledgerScope = {}
  for (const [localUserId, { directoryAccountId, policy }] of orderedCandidates) {
    if (policy === 'manual_review') {
      outcome.manualReviewCount += 1
      // Owner 裁决② (#4522 rev3 review — issuecomment-5042388830: "manual_review 保持 active
      // 并暴露待人工确认状态") — never a write, membership stays exactly as it was; only the
      // pending-confirmation state is exposed (org/membership-scoped) on the existing
      // run-stats surface.
      outcome.manualReviewPending.push({ directoryAccountId, localUserId, orgId })
      continue
    }

    // D4: in write mode the helper acquires the canonical `users` row lock FIRST (its own
    // statement), then re-reads both candidacy scopes in a SEPARATE statement whose snapshot
    // postdates the lock — the two must never share a statement, or the subqueries evaluate on
    // the pre-wait snapshot (adversarial-review P1, proved with a two-connection race; see
    // `lockCandidateUser` in deprovision-ledger.ts). Access graph, generation, event and effects
    // then commit or roll back together on this SAME transaction client.
    const result = await applyDirectoryDeprovisionCandidate(client, {
      localUserId,
      orgId,
      integrationId: options.integrationId,
      directoryAccountId,
      runId: options.runId,
      triggeredBy: options.triggeredBy,
      policy,
      write: options.enabled,
      ledgerScope,
    })
    if (result.skipReason) {
      // Per-candidate race (user vanished / source unbound mid-run): skip THIS person, never
      // abort the whole sync run — with the flag off this path must be indistinguishable from
      // a no-op preview. Counted on the outcome so skips are visible in run stats, not only in
      // logs (delta-review NIT-D3).
      outcome.skippedCandidateCount += 1
      logger.warn(
        `Directory deprovision skipped ${localUserId} for ${options.integrationId}: ${result.skipReason}`,
      )
      continue
    }
    const effectTypes = new Set(result.plan.effects.map((effect) => effect.type))
    const strictWork = result.strictDeprovision.eligible || result.strictDeprovision.applied
    if (effectTypes.size === 0 && !strictWork) continue
    if (strictWork) outcome.strictDeprovisionCandidateCount += 1
    if (effectTypes.size === 0) continue

    outcome.affected.push({
      directoryAccountId,
      localUserId,
      policy,
      globallyClear: result.globallyClear,
    })
    if (effectTypes.has('membership_changed')) {
      outcome.membershipDeactivationAttemptedCount += 1
    }
    if (result.globallyClear) {
      outcome.globalCandidateCount += 1
    }
    // ATTEMPT semantics, matching this field's own doc-comment and the OPS-01 run-stats pinned
    // by the orchestration suite: every globally-clear candidate gets the disabled-grant
    // bookkeeping upsert (whether or not a grant previously existed), so the count follows the
    // bookkeeping write. Whether a grant was ACTUALLY taken away is the ledger's job — the
    // `grant_changed` effect stays gated on the pre-locked "was enabled" read.
    if (result.globallyClear) {
      outcome.grantsDisabledCount += 1
    }
    if (effectTypes.has('user_changed')) {
      outcome.usersDeactivatedCount += 1
    }
  }

  if (!options.enabled && outcome.candidateCount > 0) {
    logger.info(
      `Directory deprovision preview for ${options.integrationId}: ${outcome.candidateCount} org-membership `
      + `candidate(s) (${outcome.globalCandidateCount} also globally clear) — `
      + `${outcome.grantsDisabledCount} grant(s) and ${outcome.usersDeactivatedCount} local user(s) would be disabled, `
      + `and ${outcome.membershipDeactivationAttemptedCount} org membership(s) (user_orgs) would be deactivation-attempted. `
      + `Affected: ${outcome.affected.map((a) => a.localUserId).join(', ') || '(none)'}. `
      + 'Set DIRECTORY_DEPROVISION_ENABLED=true to apply.',
    )
  }

  return outcome
}

function normalizeDirectorySyncAuditUserId(adminUserId: string): string | null {
  const normalized = normalizeText(adminUserId)
  if (!normalized || normalized.startsWith('system:')) return null
  return normalized
}

function buildDirectoryProjectedMemberGroupMarker(integrationId: string, externalDepartmentId: string): string {
  return `dingtalk-sync-group:${normalizeText(integrationId)}:${normalizeText(externalDepartmentId)}`
}

function buildDirectoryProjectedMemberGroupName(
  integrationName: string,
  departmentPath: string,
  externalDepartmentId: string,
): string {
  const normalizedPath = normalizeText(departmentPath)
  const normalizedDepartmentId = normalizeText(externalDepartmentId)
  return `钉钉同步 · ${normalizeText(integrationName)} · ${normalizedPath || normalizedDepartmentId}`
}

/**
 * D21 (Y5a): every projected member-group marker a run of this configuration can write — a superset
 * of the markers `buildDirectoryProjectedMemberGroupPlans` emits (which also skips departments the
 * payload does not carry). The orchestration passes only the configured departments its payload
 * carries, so the set it hands the inventory equals the plans' set. The mutex inventory reads the
 * CURRENT members of these groups, so the projection's removal bump re-acquires rows the inventory
 * already holds.
 */
export function buildDirectoryProjectedMemberGroupMarkers(options: {
  integrationId: string
  memberGroupSyncMode: DirectoryMemberGroupSyncMode
  memberGroupDepartmentIds: string[]
}): string[] {
  if (options.memberGroupSyncMode !== 'sync_scoped_departments') return []
  return Array.from(new Set(
    options.memberGroupDepartmentIds
      .map((externalDepartmentId) => normalizeText(externalDepartmentId))
      .filter(Boolean)
      .map((externalDepartmentId) => buildDirectoryProjectedMemberGroupMarker(options.integrationId, externalDepartmentId)),
  )).sort()
}

export function buildDirectoryProjectedMemberGroupPlans(options: {
  integrationId: string
  integrationName: string
  memberGroupSyncMode: DirectoryMemberGroupSyncMode
  memberGroupDepartmentIds: string[]
  departments: Map<string, Pick<DirectoryDepartmentRecord, 'id' | 'parentId' | 'name'>>
  departmentPathMap: Map<string, string>
  userDepartmentIdsByExternalUserId: Map<string, string[]>
  linkedUserIdByExternalUserId: Map<string, string>
}): DirectoryProjectedMemberGroupPlan[] {
  if (options.memberGroupSyncMode !== 'sync_scoped_departments') return []
  const plans: DirectoryProjectedMemberGroupPlan[] = []
  for (const externalDepartmentId of options.memberGroupDepartmentIds) {
    const normalizedDepartmentId = normalizeText(externalDepartmentId)
    if (!normalizedDepartmentId) continue
    const department = options.departments.get(normalizedDepartmentId)
    if (!department) continue
    const memberUserIds = new Set<string>()
    for (const [externalUserId, userId] of options.linkedUserIdByExternalUserId.entries()) {
      const userDepartmentIds = options.userDepartmentIdsByExternalUserId.get(externalUserId) ?? []
      const inScope = isDirectoryUserWithinAdmissionScope(
        userDepartmentIds,
        [normalizedDepartmentId],
        options.departments,
      )
      if (inScope) memberUserIds.add(userId)
    }
    plans.push({
      externalDepartmentId: normalizedDepartmentId,
      name: buildDirectoryProjectedMemberGroupName(
        options.integrationName,
        options.departmentPathMap.get(normalizedDepartmentId) ?? department.name,
        normalizedDepartmentId,
      ),
      marker: buildDirectoryProjectedMemberGroupMarker(options.integrationId, normalizedDepartmentId),
      memberUserIds: Array.from(memberUserIds).sort(),
    })
  }
  return plans
}

export function buildDirectoryProjectedGovernanceGrantSet(options: {
  plans: DirectoryProjectedMemberGroupPlan[]
  defaultRoleIds: string[]
  defaultNamespaces: string[]
}): DirectoryProjectedGovernanceGrantSet {
  const userIds = Array.from(new Set(
    options.plans.flatMap((plan) => plan.memberUserIds.map((value) => normalizeText(value)).filter(Boolean)),
  )).sort()
  return {
    userIds,
    roleIds: normalizeMemberGroupDefaultRoleIds(options.defaultRoleIds),
    namespaces: normalizeMemberGroupDefaultNamespaces(options.defaultNamespaces),
  }
}

async function findYidaOperatorRoleIds(client: AccessGraphTransactionClient, roleIds: string[]): Promise<Set<string>> {
  const { rows } = await client.query(
    'SELECT role_id, permission_code FROM role_permissions WHERE role_id = ANY($1::text[])',
    [roleIds],
  )
  // Match the live operator check, including its trimming of stored codes.
  return new Set(rows
    .filter((row) => normalizeText(row.permission_code) === YIDA_OPERATE_PERMISSION)
    .map((row) => normalizeText(row.role_id)))
}

async function assertDirectoryProjectedGovernanceConfigValid(config: Pick<
  DirectoryIntegrationConfig,
  'memberGroupDefaultRoleIds' | 'memberGroupDefaultNamespaces'
>, orgId: string): Promise<void> {
  const roleIds = normalizeMemberGroupDefaultRoleIds(config.memberGroupDefaultRoleIds)
  const namespaces = normalizeMemberGroupDefaultNamespaces(config.memberGroupDefaultNamespaces)

  for (const roleId of roleIds) {
    if (roleId === 'admin' || deriveDelegatedAdminNamespace(roleId)) {
      throw new DirectoryValidationError('Projected member-group default roles cannot include platform admin or delegated admin roles')
    }
  }

  if (roleIds.length > 0) {
    const params: unknown[] = [roleIds]
    const existingRoles = await query<{ id: string }>(
      `SELECT id
       FROM roles
       WHERE id = ANY($1::text[])${orgRoleCondition({ actingOrgId: orgId }, 'id', params)}`,
      params,
    )
    const existingRoleIds = new Set(existingRoles.rows.map((row) => normalizeText(row.id)).filter(Boolean))
    const missingRoleIds = roleIds.filter((roleId) => !existingRoleIds.has(roleId))
    if (missingRoleIds.length > 0) {
      throw new DirectoryValidationError(`Projected member-group default roles not found: ${missingRoleIds.join(', ')}`)
    }
    if ((await findYidaOperatorRoleIds({ query }, roleIds)).size > 0) {
      throw new DirectoryValidationError('Projected member-group default roles cannot appoint YiDa operators')
    }
  }

  const unsupportedNamespaces = namespaces.filter((namespace) => !isNamespaceAdmissionControlledResource(namespace))
  if (unsupportedNamespaces.length > 0) {
    throw new DirectoryValidationError(`Projected member-group default namespaces are not admission-controlled: ${unsupportedNamespaces.join(', ')}`)
  }
}

export function parseIntegrationConfig(row: Pick<DirectoryIntegrationRow, 'config'>): DirectoryIntegrationConfig {
  const config = parseJsonRecord(row.config)
  const appKey = normalizeText(config.appKey)
  const rawAppSecret = normalizeText(config.appSecret)
  const appSecret = rawAppSecret ? decryptStoredSecretValue(rawAppSecret) : ''
  const rawWorkNotificationAgentId = normalizeText(config.workNotificationAgentId ?? config.agentId)
  const workNotificationAgentId = rawWorkNotificationAgentId
    ? decryptStoredSecretValue(rawWorkNotificationAgentId)
    : ''
  const rootDepartmentId = normalizeText(config.rootDepartmentId) || DEFAULT_ROOT_DEPARTMENT_ID
  const baseUrl = normalizeOptionalText(config.baseUrl) ?? undefined
  const pageSize = normalizePageSize(config.pageSize)
  const admissionMode = normalizeAdmissionMode(config.admissionMode)
  const admissionDepartmentIds = normalizeAdmissionDepartmentIds(config.admissionDepartmentIds)
  const excludeDepartmentIds = normalizeExcludeDepartmentIds(config.excludeDepartmentIds)
  const memberGroupSyncMode = normalizeMemberGroupSyncMode(config.memberGroupSyncMode)
  const memberGroupDepartmentIds = normalizeMemberGroupDepartmentIds(config.memberGroupDepartmentIds)
  const memberGroupDefaultRoleIds = normalizeMemberGroupDefaultRoleIds(config.memberGroupDefaultRoleIds)
  const memberGroupDefaultNamespaces = normalizeMemberGroupDefaultNamespaces(config.memberGroupDefaultNamespaces)
  return {
    corpName: normalizeOptionalText(config.corpName),
    appName: normalizeOptionalText(config.appName),
    appKey,
    appSecret,
    workNotificationAgentId,
    rootDepartmentId,
    baseUrl,
    pageSize,
    admissionMode,
    admissionDepartmentIds,
    excludeDepartmentIds,
    memberGroupSyncMode,
    memberGroupDepartmentIds,
    memberGroupDefaultRoleIds,
    memberGroupDefaultNamespaces,
  }
}

function summarizeIntegration(row: DirectoryIntegrationRow): DirectoryIntegrationSummary {
  const config = parseIntegrationConfig(row)
  // Approval-card keys are presence-only in summaries (secret never decrypted here).
  const rawConfig = parseJsonRecord(row.config)
  const identityVerification = readDirectoryIdentityVerification(rawConfig.identityVerification, {
    corpId: row.corp_id, appKey: config.appKey, corpName: config.corpName, appName: config.appName,
  })
  return {
    id: row.id,
    orgId: row.org_id,
    provider: row.provider,
    name: row.name,
    status: row.status,
    corpId: row.corp_id,
    syncEnabled: Boolean(row.sync_enabled),
    scheduleCron: row.schedule_cron,
    scheduleTimezone: row.schedule_timezone,
    defaultDeprovisionPolicy: row.default_deprovision_policy,
    lastSyncAt: row.last_sync_at,
    lastSuccessAt: row.last_success_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    config: {
      ...(rawConfig.connectionDisabled === true ? { connectionDisabled: true as const } : {}),
      corpName: config.corpName,
      appName: config.appName,
      identityVerification,
      identityStatus: !identityVerification ? 'unverified' : identityVerification.appCorpId === row.corp_id ? 'verified' : 'mismatch',
      appKey: config.appKey,
      appSecretConfigured: Boolean(config.appSecret),
      workNotificationAgentIdConfigured: Boolean(config.workNotificationAgentId),
      approvalCardLinkSecretConfigured: Boolean(normalizeText(rawConfig.approvalCardLinkSecret)),
      approvalCardPublicAppUrl: normalizeText(rawConfig.approvalCardPublicAppUrl) || null,
      rootDepartmentId: config.rootDepartmentId,
      baseUrl: config.baseUrl ?? null,
      pageSize: config.pageSize,
      admissionMode: config.admissionMode,
      admissionDepartmentIds: config.admissionDepartmentIds,
      excludeDepartmentIds: config.excludeDepartmentIds,
      memberGroupSyncMode: config.memberGroupSyncMode,
      memberGroupDepartmentIds: config.memberGroupDepartmentIds,
      memberGroupDefaultRoleIds: config.memberGroupDefaultRoleIds,
      memberGroupDefaultNamespaces: config.memberGroupDefaultNamespaces,
    },
    stats: {
      departmentCount: Number(row.department_count ?? 0),
      accountCount: Number(row.account_count ?? 0),
      pendingLinkCount: Number(row.pending_link_count ?? 0),
      linkedCount: Number(row.linked_count ?? 0),
      lastRunStatus: row.last_run_status ?? null,
    },
  }
}

function summarizeRun(row: DirectoryRunRow): DirectorySyncRunSummary {
  return {
    id: row.id,
    integrationId: row.integration_id,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    stats: parseJsonRecord(row.stats),
    errorMessage: row.error_message,
    triggeredBy: row.triggered_by,
    triggerSource: row.trigger_source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function summarizeAlert(row: DirectorySyncAlertRow): DirectorySyncAlertSummary {
  return {
    id: row.id,
    integrationId: row.integration_id,
    runId: row.run_id,
    level: row.level,
    code: row.code,
    message: row.message,
    details: parseJsonRecord(row.details),
    sentToWebhook: Boolean(row.sent_to_webhook),
    acknowledgedAt: row.acknowledged_at,
    acknowledgedBy: row.acknowledged_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function summarizeDirectoryDepartment(row: DirectoryDepartmentSummaryRow): DirectoryDepartmentSummary {
  return {
    id: row.directory_department_id,
    integrationId: row.integration_id,
    provider: row.provider,
    externalDepartmentId: row.external_department_id,
    parentExternalDepartmentId: row.external_parent_department_id,
    name: row.name,
    fullPath: row.full_path,
    orderIndex: Number(row.order_index ?? 0),
    isActive: Boolean(row.is_active),
    lastSeenAt: row.last_seen_at,
    updatedAt: row.updated_at,
    accountCount: Number(row.account_count ?? 0),
    linkedAccountCount: Number(row.linked_account_count ?? 0),
    childCount: Number(row.child_count ?? 0),
  }
}

function summarizeReviewItem(
  row: DirectoryReviewItemRow,
  recommendation: DirectoryReviewRecommendationResult | null = null,
): DirectoryReviewItemSummary {
  const kind = row.review_kind === 'inactive_linked' || row.review_kind === 'missing_identifier'
    ? row.review_kind
    : 'pending_binding'
  const recommendations = recommendation?.recommendations ?? []

  return {
    kind,
    reason: kind === 'pending_binding' && row.review_note && IN_USE_NOTES.has(row.review_note) ? row.review_note : row.review_reason,
    account: summarizeDirectoryAccount(row),
    recommendations,
    recommendationStatus: kind === 'pending_binding'
      ? recommendation?.status ?? {
        code: 'no_exact_match',
        message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
      }
      : null,
    flags: {
      missingUnionId: Boolean(row.missing_union_id),
      // exactly !grantOpenIdAvailable: the "缺 openId" chip means "the grant is blocked for lack of
      // an openId" (a non-corp member keys on unionId and is never flagged)
      missingOpenId: !canDirectoryAccountEnableDingTalkGrant(row),
    },
    actionable: {
      canBatchUnbind: kind === 'inactive_linked' && Boolean(row.local_user_id),
      canConfirmRecommendation: kind === 'pending_binding' && recommendations.length > 0,
    },
  }
}

function summarizeDirectoryAccount(row: DirectoryIntegrationAccountRow): DirectoryIntegrationAccountSummary {
  return {
    id: row.directory_account_id,
    integrationId: row.integration_id,
    provider: row.provider,
    corpId: row.corp_id,
    externalUserId: row.external_user_id,
    unionId: row.union_id,
    openId: row.open_id,
    grantOpenIdAvailable: canDirectoryAccountEnableDingTalkGrant(row),
    externalKey: row.external_key,
    name: row.account_name,
    email: row.account_email,
    mobile: row.account_mobile,
    isActive: row.account_is_active,
    updatedAt: row.account_updated_at,
    linkStatus: row.link_status ?? 'unmatched',
    matchStrategy: row.match_strategy,
    reviewedBy: row.reviewed_by,
    reviewNote: row.review_note,
    linkUpdatedAt: row.link_updated_at,
    localUser: row.local_user_id
      ? {
        id: row.local_user_id,
        email: row.local_user_email,
        username: row.local_user_username,
        name: row.local_user_name,
      }
      : null,
    departmentPaths: Array.isArray(row.department_paths) ? row.department_paths.filter(Boolean) : [],
  }
}

function readErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  return fallback
}

function buildScopedIdentityKey(corpId: string | null | undefined, providerId: string | null | undefined): string | null {
  const normalizedProviderId = normalizeText(providerId)
  if (!normalizedProviderId) return null
  const normalizedCorpId = normalizeText(corpId)
  // Delimiter concatenation is not injective: ('a:b', 'c') and ('a', 'b:c') collide.
  return JSON.stringify([normalizedCorpId || null, normalizedProviderId])
}

function buildDingTalkIdentityExternalKey(corpId: string | null | undefined, openId: string | null | undefined, unionId: string | null | undefined): string {
  const normalizedCorpId = normalizeText(corpId)
  const normalizedOpenId = normalizeText(openId)
  const normalizedUnionId = normalizeText(unionId)
  const primaryId = normalizedOpenId || normalizedUnionId

  if (!primaryId) return ''
  return normalizedCorpId ? `${normalizedCorpId}:${primaryId}` : primaryId
}

function assertDirectoryAccountCanEnableDingTalkGrant(
  account: DirectoryAccountGrantOpenIdSource,
  enableDingTalkGrant: boolean,
): void {
  if (!enableDingTalkGrant) return
  if (canDirectoryAccountEnableDingTalkGrant(account)) return
  throw new DirectoryValidationError(DINGTALK_OPEN_ID_REQUIRED_FOR_GRANT_ERROR)
}

function buildRecommendationScore(reasons: DirectoryBindingRecommendationReason[]): number {
  let score = 0
  if (reasons.includes('pending_link')) score += 100
  if (reasons.includes('email')) score += 10
  if (reasons.includes('mobile')) score += 5
  return score
}

function sortRecommendationReasons(reasons: Iterable<DirectoryBindingRecommendationReason>): DirectoryBindingRecommendationReason[] {
  const order: DirectoryBindingRecommendationReason[] = ['pending_link', 'email', 'mobile']
  const values = new Set(reasons)
  return order.filter((item) => values.has(item))
}

function buildRecommendationStatus(
  code: DirectoryBindingRecommendationStatusCode,
): DirectoryBindingRecommendationStatus {
  if (code === 'recommended') {
    return {
      code,
      message: '已命中唯一精确候选，可直接确认推荐绑定。',
    }
  }
  if (code === 'ambiguous_exact_match') {
    return {
      code,
      message: '邮箱或手机号命中多个本地用户，需人工确认。',
    }
  }
  if (code === 'pending_link_conflict') {
    return {
      code,
      message: '现有待确认匹配与精确候选不一致，请人工复核。',
    }
  }
  if (code === 'linked_user_conflict') {
    return {
      code,
      message: '候选本地用户已链接其他钉钉目录成员，请人工处理。',
    }
  }
  if (code === 'external_identity_conflict') {
    return {
      code,
      message: '候选本地用户已绑定其他钉钉身份，请人工处理。',
    }
  }
  return {
    code,
    message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
  }
}

function addScopedIdentityCandidate(
  uniqueMap: Map<string, string>,
  ambiguousKeys: Set<string>,
  key: string | null,
  localUserId: string,
): void {
  if (!key || ambiguousKeys.has(key)) return
  const existingUserId = uniqueMap.get(key)
  if (existingUserId && existingUserId !== localUserId) {
    uniqueMap.delete(key)
    ambiguousKeys.add(key)
    return
  }
  uniqueMap.set(key, localUserId)
}

function doesExternalIdentityMatchAccount(
  identity: DirectoryIdentityByUserRow,
  account: Pick<DirectoryReviewItemRow, 'corp_id' | 'external_key' | 'open_id' | 'union_id'>,
): boolean {
  const sameCorpScope = normalizeText(identity.corp_id) === normalizeText(account.corp_id)
  const externalKey = buildDingTalkIdentityExternalKey(account.corp_id, account.open_id, account.union_id)
  if (sameCorpScope && externalKey && identity.external_key === externalKey) return true

  const scopedOpenKey = buildScopedIdentityKey(account.corp_id, account.open_id)
  const identityOpenKey = buildScopedIdentityKey(identity.corp_id, identity.provider_open_id)
  if (scopedOpenKey && identityOpenKey && scopedOpenKey === identityOpenKey) return true

  const scopedUnionKey = buildScopedIdentityKey(account.corp_id, account.union_id)
  const identityUnionKey = buildScopedIdentityKey(identity.corp_id, identity.provider_union_id)
  if (scopedUnionKey && identityUnionKey && scopedUnionKey === identityUnionKey) return true

  return sameCorpScope
    && normalizeText(identity.external_key) !== ''
    && identity.external_key === normalizeText(account.external_key)
}

async function loadDirectoryReviewRecommendations(
  rows: DirectoryReviewItemRow[],
): Promise<Map<string, DirectoryReviewRecommendationResult>> {
  const pendingRows = rows.filter((row) => row.review_kind === 'pending_binding')
  const emails = Array.from(new Set(
    pendingRows
      .map((row) => normalizeText(row.account_email).toLowerCase())
      .filter(Boolean),
  ))
  const mobiles = Array.from(new Set(
    pendingRows
      .map((row) => normalizeText(row.account_mobile))
      .filter(Boolean),
  ))

  if (pendingRows.length === 0) {
    return new Map()
  }

  const params: unknown[] = [emails, mobiles]
  const members = await integrationPeopleCondition(pendingRows[0].integration_id, params)
  const candidateUsersResult = emails.length > 0 || mobiles.length > 0
    ? await query<DirectoryBindingCandidateRow>(
      `SELECT id,
              email,
              name,
              COALESCE(role, 'user') AS role,
              COALESCE(is_active, TRUE) AS is_active,
              mobile
       FROM users
       WHERE COALESCE(is_active, TRUE) = TRUE
         AND (
           LOWER(email) = ANY($1::text[])
           OR mobile = ANY($2::text[])
         )${members}`,
      params,
    )
    : { rows: [] }

  const usersByEmail = new Map<string, DirectoryBindingCandidateRow[]>()
  const usersByMobile = new Map<string, DirectoryBindingCandidateRow[]>()
  const userDetailsById = new Map<string, DirectoryBindingCandidateRow>()

  for (const user of candidateUsersResult.rows) {
    userDetailsById.set(user.id, user)

    const normalizedEmail = normalizeText(user.email).toLowerCase()
    if (normalizedEmail) {
      const items = usersByEmail.get(normalizedEmail) ?? []
      items.push(user)
      usersByEmail.set(normalizedEmail, items)
    }

    const normalizedMobile = normalizeText(user.mobile)
    if (normalizedMobile) {
      const items = usersByMobile.get(normalizedMobile) ?? []
      items.push(user)
      usersByMobile.set(normalizedMobile, items)
    }
  }

  const candidateUserIds = Array.from(new Set(candidateUsersResult.rows.map((user) => user.id)))
  const [linkedAccountsResult, identitiesResult] = candidateUserIds.length > 0
    ? await Promise.all([
      query<DirectoryLinkedAccountByUserRow>(
        `SELECT l.local_user_id, l.directory_account_id
         FROM directory_account_links l
         JOIN directory_accounts a ON a.id = l.directory_account_id
         WHERE a.provider = $1
           AND l.link_status = 'linked'
           AND l.local_user_id = ANY($2::text[])`,
        [DEFAULT_PROVIDER, candidateUserIds],
      ),
      query<DirectoryIdentityByUserRow>(
        `SELECT local_user_id, external_key, provider_union_id, provider_open_id, corp_id
         FROM user_external_identities
         WHERE provider = $1
           AND local_user_id = ANY($2::text[])`,
        [DEFAULT_PROVIDER, candidateUserIds],
      ),
    ])
    : [{ rows: [] }, { rows: [] }]

  const linkedAccountsByUser = new Map<string, Set<string>>()
  for (const row of linkedAccountsResult.rows) {
    const accountIds = linkedAccountsByUser.get(row.local_user_id) ?? new Set<string>()
    accountIds.add(row.directory_account_id)
    linkedAccountsByUser.set(row.local_user_id, accountIds)
  }

  const identitiesByUser = new Map<string, DirectoryIdentityByUserRow>()
  for (const row of identitiesResult.rows) {
    identitiesByUser.set(row.local_user_id, row)
  }

  const summaries = new Map<string, DirectoryReviewRecommendationResult>()
  for (const row of pendingRows) {
    const matches = new Map<string, Set<DirectoryBindingRecommendationReason>>()
    const normalizedEmail = normalizeText(row.account_email).toLowerCase()
    const normalizedMobile = normalizeText(row.account_mobile)
    const emailMatches = normalizedEmail ? (usersByEmail.get(normalizedEmail) ?? []) : []
    const mobileMatches = normalizedMobile ? (usersByMobile.get(normalizedMobile) ?? []) : []
    const hasAmbiguousEmail = emailMatches.length > 1
    const hasAmbiguousMobile = mobileMatches.length > 1

    if (emailMatches.length === 1) {
      matches.set(emailMatches[0].id, new Set<DirectoryBindingRecommendationReason>(['email']))
    }
    if (mobileMatches.length === 1) {
      const reasons = matches.get(mobileMatches[0].id) ?? new Set<DirectoryBindingRecommendationReason>()
      reasons.add('mobile')
      matches.set(mobileMatches[0].id, reasons)
    }

    const pendingLocalUserId = normalizeText(row.local_user_id)
    if (pendingLocalUserId) {
      if (matches.size === 1 && matches.has(pendingLocalUserId)) {
        matches.get(pendingLocalUserId)?.add('pending_link')
      } else if (matches.size > 0) {
        summaries.set(row.directory_account_id, {
          recommendations: [],
          status: buildRecommendationStatus('pending_link_conflict'),
        })
        continue
      }
    }

    if (hasAmbiguousEmail || hasAmbiguousMobile || matches.size > 1) {
      summaries.set(row.directory_account_id, {
        recommendations: [],
        status: buildRecommendationStatus('ambiguous_exact_match'),
      })
      continue
    }

    if (matches.size !== 1) {
      summaries.set(row.directory_account_id, {
        recommendations: [],
        status: buildRecommendationStatus('no_exact_match'),
      })
      continue
    }

    const [candidateUserId, reasons] = Array.from(matches.entries())[0]
    const user = userDetailsById.get(candidateUserId)
    if (!user?.is_active) {
      summaries.set(row.directory_account_id, {
        recommendations: [],
        status: buildRecommendationStatus('no_exact_match'),
      })
      continue
    }

    const linkedAccounts = linkedAccountsByUser.get(candidateUserId)
    if (linkedAccounts && Array.from(linkedAccounts).some((accountId) => accountId !== row.directory_account_id)) {
      summaries.set(row.directory_account_id, {
        recommendations: [],
        status: buildRecommendationStatus('linked_user_conflict'),
      })
      continue
    }

    const externalIdentity = identitiesByUser.get(candidateUserId)
    if (externalIdentity && !doesExternalIdentityMatchAccount(externalIdentity, row)) {
      summaries.set(row.directory_account_id, {
        recommendations: [],
        status: buildRecommendationStatus('external_identity_conflict'),
      })
      continue
    }

    summaries.set(row.directory_account_id, {
      recommendations: [{
        localUser: {
          id: user.id,
          email: user.email,
          username: user.username ?? null,
          name: user.name,
          mobile: user.mobile,
          role: user.role,
          isActive: user.is_active,
        },
        reasons: sortRecommendationReasons(reasons),
      }].sort((left, right) => buildRecommendationScore(right.reasons) - buildRecommendationScore(left.reasons)),
      status: buildRecommendationStatus('recommended'),
    })
  }

  return summaries
}

function normalizeIntegrationInput(
  input: DirectoryIntegrationInput,
  current?: DirectoryIntegrationConfig,
): NormalizedDirectoryIntegrationInput {
  if (input.corpName !== undefined && (typeof input.corpName !== 'string' || input.corpName.trim().length > 200)) {
    throw new DirectoryValidationError('corpName must be a string of at most 200 characters')
  }
  const corpName = input.corpName === undefined ? current?.corpName ?? null : normalizeOptionalText(input.corpName)
  if (input.appName !== undefined && (typeof input.appName !== 'string' || input.appName.trim().length > 200)) {
    throw new DirectoryValidationError('appName must be a string of at most 200 characters')
  }
  const appName = input.appName === undefined ? current?.appName ?? null : normalizeOptionalText(input.appName)
  const name = normalizeText(input.name)
  const corpId = normalizeText(input.corpId)
  const appKey = normalizeText(input.appKey)
  const appSecret = normalizeText(input.appSecret) || current?.appSecret || ''
  const workNotificationAgentId = current?.workNotificationAgentId || ''
  const rootDepartmentId = normalizeText(input.rootDepartmentId) || current?.rootDepartmentId || DEFAULT_ROOT_DEPARTMENT_ID
  const admissionMode = normalizeAdmissionMode(input.admissionMode, current?.admissionMode ?? DEFAULT_ADMISSION_MODE)
  const admissionDepartmentIds = normalizeAdmissionDepartmentIds(input.admissionDepartmentIds, current?.admissionDepartmentIds ?? [])
  const excludeDepartmentIds = normalizeExcludeDepartmentIds(input.excludeDepartmentIds, current?.excludeDepartmentIds ?? [])
  const memberGroupSyncMode = normalizeMemberGroupSyncMode(input.memberGroupSyncMode, current?.memberGroupSyncMode ?? DEFAULT_MEMBER_GROUP_SYNC_MODE)
  const memberGroupDepartmentIds = normalizeMemberGroupDepartmentIds(input.memberGroupDepartmentIds, current?.memberGroupDepartmentIds ?? [])
  const memberGroupDefaultRoleIds = normalizeMemberGroupDefaultRoleIds(input.memberGroupDefaultRoleIds, current?.memberGroupDefaultRoleIds ?? [])
  const memberGroupDefaultNamespaces = normalizeMemberGroupDefaultNamespaces(input.memberGroupDefaultNamespaces, current?.memberGroupDefaultNamespaces ?? [])
  const defaultDeprovisionPolicy = normalizeText(input.defaultDeprovisionPolicy) || 'mark_inactive'
  const status = normalizeText(input.status) || 'active'

  if (!name) throw new DirectoryValidationError('Integration name is required')
  if (!corpId) throw new DirectoryValidationError('corpId is required')
  if (!/^[!-~]+$/.test(corpId)) {
    throw new DirectoryValidationError('corpId must be a printable ASCII token without whitespace')
  }
  if (!appKey) throw new DirectoryValidationError('appKey is required')
  if (!appSecret) throw new DirectoryValidationError('appSecret is required')
  assertDingTalkCorpAllowed(corpId, { context: 'Directory integration corpId' })

  return {
    ...input,
    corpName,
    appName,
    name,
    corpId,
    appKey,
    appSecret,
    workNotificationAgentId,
    rootDepartmentId,
    baseUrl: normalizeOptionalText(input.baseUrl) ?? current?.baseUrl,
    pageSize: normalizePageSize(input.pageSize ?? current?.pageSize),
    admissionMode,
    admissionDepartmentIds,
    excludeDepartmentIds,
    memberGroupSyncMode,
    memberGroupDepartmentIds,
    memberGroupDefaultRoleIds,
    memberGroupDefaultNamespaces,
    syncEnabled: input.syncEnabled ?? false,
    scheduleCron: normalizeOptionalText(input.scheduleCron),
    // Roadmap §7.8: this naive normalize (no absent-vs-present distinction) is what
    // `createDirectoryIntegration` uses as-is — there is no prior row to preserve on
    // create. `updateDirectoryIntegration` OVERRIDES this field after calling this
    // function (see the absent-vs-present comment there) because there is no FE field for
    // it yet: unlike `scheduleCron`, which the FE form always resends verbatim on every
    // save, an FE-driven PUT would omit `scheduleTimezone` entirely and — with only this
    // naive normalize — would silently reset any directly-API-configured zone back to
    // UTC on the next unrelated edit.
    scheduleTimezone: normalizeOptionalText(input.scheduleTimezone),
    defaultDeprovisionPolicy,
    status,
  }
}

async function getIntegrationRow(integrationId: string): Promise<DirectoryIntegrationRow | null> {
  const result = await query<DirectoryIntegrationRow>(
    `SELECT id, org_id, provider, name, status, corp_id, config, sync_enabled, schedule_cron, schedule_timezone,
            default_deprovision_policy, last_sync_at, last_success_at, last_error, created_at, updated_at, xmin::text AS revision
     FROM directory_integrations
     WHERE id = $1 AND provider = $2`,
    [integrationId, DEFAULT_PROVIDER],
  )
  return result.rows[0] ?? null
}

export async function listDirectoryIntegrations(orgId = DEFAULT_ORG_ID): Promise<DirectoryIntegrationSummary[]> {
  const result = await query<DirectoryIntegrationRow>(
    `SELECT i.id, i.org_id, i.provider, i.name, i.status, i.corp_id, i.config, i.sync_enabled, i.schedule_cron, i.schedule_timezone,
            i.default_deprovision_policy, i.last_sync_at, i.last_success_at, i.last_error, i.created_at, i.updated_at,
            COALESCE((SELECT COUNT(*)::int FROM directory_departments d WHERE d.integration_id = i.id AND d.is_active = true), 0) AS department_count,
            COALESCE((SELECT COUNT(*)::int FROM directory_accounts a WHERE a.integration_id = i.id AND a.is_active = true), 0) AS account_count,
            COALESCE((
              SELECT COUNT(*)::int
              FROM directory_account_links l
              JOIN directory_accounts a ON a.id = l.directory_account_id
              WHERE a.integration_id = i.id AND l.link_status = 'pending'
            ), 0) AS pending_link_count,
            COALESCE((
              SELECT COUNT(*)::int
              FROM directory_account_links l
              JOIN directory_accounts a ON a.id = l.directory_account_id
              WHERE a.integration_id = i.id AND l.link_status = 'linked'
            ), 0) AS linked_count,
            (
              SELECT r.status
              FROM directory_sync_runs r
              WHERE r.integration_id = i.id
              ORDER BY r.started_at DESC
              LIMIT 1
            ) AS last_run_status
     FROM directory_integrations i
     WHERE i.org_id = $1 AND i.provider = $2
     ORDER BY i.updated_at DESC`,
    [orgId, DEFAULT_PROVIDER],
  )

  return result.rows.map(summarizeIntegration)
}

/** Who asked for a write to an integration row. Read only for the audit row of a gated source addition. */
export interface DirectoryIntegrationWriteOptions {
  actorId?: string
  /**
   * MO-A1b: the organization a new connection belongs to. Set by the create route only while
   * MULTI_ORG_DIRECTORY_SOURCES_ENABLED is exactly 'true'; absent, the connection is created in `default` as before.
   * MO-A2b: in strict mode the route passes its acting organization (the session's), never one named in the body.
   * Used exactly as given (never trimmed or folded).
   */
  orgId?: string
}

/** The context of a write to an integration row that does not go through the pull-source gate. */
const UNGATED_INTEGRATION_WRITE: PullSourceWriteContext = { gated: false, lockedStatus: null, joined: false }

/**
 * Audit row for a pull source that joined an organisation through the gate (a created active row, or a
 * row set active). Written after the gate transaction has committed, so a refused or rolled-back write
 * leaves none. Values-free: the integration id, organisation, provider and operator only.
 */
async function emitPullSourceJoinAudit(
  event: 'create' | 'activate',
  integration: DirectoryIntegrationSummary,
  actorId: string | undefined,
): Promise<void> {
  try {
    const { auditLog } = await import('../audit/audit')
    await auditLog({
      actorId,
      actorType: actorId ? 'user' : 'system',
      action: event === 'create' ? 'directory.integration.pull_source_create' : 'directory.integration.pull_source_activate',
      resourceType: 'directory-integration',
      resourceId: integration.id,
      // The audit writer keeps only a numeric operator id in its own column; `meta.actorId` carries any id.
      meta: { orgId: integration.orgId, provider: integration.provider, actorId: actorId ?? null },
    })
  } catch (error) {
    // The write is already committed; a failure to load the audit module must not fail the caller.
    logger.warn(`Failed to write the pull source audit row: ${readErrorMessage(error, 'unknown error')}`, {
      integrationId: integration.id,
    })
  }
}

export async function createDirectoryIntegration(
  input: DirectoryIntegrationInput,
  options: DirectoryIntegrationWriteOptions = {},
): Promise<DirectoryIntegrationSummary> {
  const normalized = normalizeIntegrationInput(input)
  // MO-A1b: the organization must already be in the registry and not closed. The registration trigger would register an
  // unknown id as `auto` while the registry is open; a connection create must not be a way to add an organization (only
  // the organization API adds one, once isolation is enforcing), so an unknown id is refused here, before any write. A
  // closed organization is refused by the database as well (`org_closed`), whoever writes.
  const orgId = options.orgId ?? DEFAULT_ORG_ID
  if (orgId !== DEFAULT_ORG_ID) await assertDirectoryConnectionOrgOpen(orgId)
  await assertDirectoryProjectedGovernanceConfigValid({
    memberGroupDefaultRoleIds: normalized.memberGroupDefaultRoleIds,
    memberGroupDefaultNamespaces: normalized.memberGroupDefaultNamespaces,
  }, orgId)
  // The parameters are computed here, before the statement is handed to the gate: the function the
  // gate runs is the one statement and nothing else.
  const insertParams: unknown[] = [
    orgId,
    DEFAULT_PROVIDER,
    normalized.name,
    normalized.status,
    normalized.corpId,
    JSON.stringify({
      corpName: normalized.corpName,
      appName: normalized.appName,
      appKey: normalized.appKey,
      appSecret: normalizeStoredSecretValue(normalized.appSecret),
      workNotificationAgentId: normalized.workNotificationAgentId
        ? normalizeStoredSecretValue(normalized.workNotificationAgentId)
        : null,
      rootDepartmentId: normalized.rootDepartmentId,
      baseUrl: normalized.baseUrl ?? null,
      pageSize: normalized.pageSize,
      admissionMode: normalized.admissionMode,
      admissionDepartmentIds: normalized.admissionDepartmentIds,
      excludeDepartmentIds: normalized.excludeDepartmentIds,
      memberGroupSyncMode: normalized.memberGroupSyncMode,
      memberGroupDepartmentIds: normalized.memberGroupDepartmentIds,
      memberGroupDefaultRoleIds: normalized.memberGroupDefaultRoleIds,
      memberGroupDefaultNamespaces: normalized.memberGroupDefaultNamespaces,
    }),
    Boolean(normalized.syncEnabled),
    normalized.scheduleCron,
    normalized.scheduleTimezone,
    normalized.defaultDeprovisionPolicy,
  ]
  const insert = (client: PullSourceGateClient) => client.query(
    `INSERT INTO directory_integrations (
       org_id, provider, name, status, corp_id, config, sync_enabled, schedule_cron, schedule_timezone,
       default_deprovision_policy, created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, NOW(), NOW())
     RETURNING id, org_id, provider, name, status, corp_id, config, sync_enabled, schedule_cron, schedule_timezone,
               default_deprovision_policy, last_sync_at, last_success_at, last_error, created_at, updated_at`,
    insertParams,
  )
  // A row created active adds a pull source: it goes through the gate, which runs the statement on the
  // pool exactly as before while the switch is off. A row created in any other status adds none and stays
  // the one statement it was.
  const outcome = await withDirectoryEnterpriseRegistration(orgId, normalized.corpId, normalized.appKey, () =>
    normalized.status === 'active'
      ? runGatedPullSourceWrite(
        { orgId, provider: DEFAULT_PROVIDER, corpId: normalized.corpId, enforce: 'flagged' },
        insert,
      )
      : insert({ query }).then((result) => ({ result, ...UNGATED_INTEGRATION_WRITE }))
  ).catch(async (error: unknown) => {
    // MO-A1b: a directory-source rule of the database refused the row (by constraint name, read again).
    throw (await resolveDirectorySourceRefusal(error, { orgId, provider: DEFAULT_PROVIDER, tenantKey: normalized.corpId }))
      ?? uniqueViolationAsConflict(error)
  })

  const integration = summarizeIntegration(outcome.result.rows[0] as unknown as DirectoryIntegrationRow)
  if (outcome.gated && outcome.joined) await emitPullSourceJoinAudit('create', integration, options.actorId)
  return integration
}

/**
 * Canonical Org MVP — B1 (local-provider bootstrap), #4215 §5.1.
 *
 * Get-or-create the ONE editable `provider='local'` directory integration that is this org's
 * canonical organization anchor. Unlike `createDirectoryIntegration` (which is DingTalk-shaped:
 * it requires appKey/appSecret and runs `assertDingTalkCorpAllowed`), a local integration has
 * no external credentials and no real corp — its `corp_id` is a deterministic `local:<org_id>`
 * that satisfies the NOT NULL column and is compatible with a future tenant-scoped directory key.
 * It is `sync_enabled = false` and, because the DingTalk sync scheduler selects
 * `WHERE provider = 'dingtalk'` (directory-sync-scheduler.ts), it is NEVER scheduled — proven by
 * directory-local-provider-scheduler-exclusion.db.test.ts. The absence-sweep path is likewise
 * unreachable for a local id (every sync entry loads the integration via `getIntegrationRow`'s
 * `provider = 'dingtalk'` filter and throws "Directory integration not found" first, :3073) —
 * stated as mechanism, not as a separately-tested invariant.
 *
 * Owner round P2-1: `corp_id` immutability for a `provider='local'` row is NOT inherited from the
 * #4181 `updateDirectoryIntegration` guard — that guard's precursor, `getIntegrationRow`, hard-
 * filters `WHERE provider = 'dingtalk'`, so a local row's id never reaches it and the guard never
 * runs for one. The actual guarantee here has two independent halves, both required:
 *   1. DB — the `local_integration_corp_id_shape` CHECK constraint (this migration's sibling,
 *      zzzz20260715090000) proves only the CONSISTENCY RELATION `corp_id = 'local:' || org_id`
 *      for every `provider='local'` row; it does NOT by itself block a rewrite, because a single
 *      UPDATE that changes BOTH `org_id` and `corp_id` together, keeping that relation, still
 *      satisfies the CHECK.
 *   2. API — the B2 write surface must never accept client-submitted `org_id` or `corp_id` on a
 *      local integration, closing exactly the gap half 1 leaves open.
 * Neither half alone is "immutable"; only together do they prevent a local row's tenant anchor
 * from being silently re-tagged.
 *
 * Idempotent + concurrency-safe: returns the existing active local integration if present;
 * otherwise inserts one. Two concurrent callers for the same org cannot both create a row — the
 * partial unique index `one_active_local_integration_per_org` makes the loser's INSERT raise a
 * unique_violation (23505), which we catch and resolve by re-reading the winner.
 */
// The canonical local anchor's name — the ONE `provider='local'` integration bootstrap creates per
// org. Used for both the bootstrap INSERT and the PB4-4 reactivation WHERE, so the reactivation
// targets exactly that anchor and — because `idx_directory_integrations_org_provider_name` is unique
// on (org_id, provider, name) — flips at most ONE row (differently-named local rows are only
// creatable by raw ops, never by this service, and are out of scope for reactivation).
const LOCAL_INTEGRATION_NAME = 'Local organization'

/**
 * The minimal query surface the anchor get-or-create needs. A `transaction()` client satisfies it
 * (every statement then runs on that one connection, inside that transaction), and so does
 * `{ query }` from `../db/pg` (every statement then auto-commits on its own).
 */
export type LocalIntegrationAnchorClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
}

/** What a get-or-create did to the anchor: created it, revived it, or found it already active. */
export type LocalIntegrationAnchorEvent = 'bootstrap' | 'reactivate' | null

export interface LocalIntegrationAnchorResult {
  integration: DirectoryIntegrationSummary
  event: LocalIntegrationAnchorEvent
}

const LOCAL_INTEGRATION_RETURNING = `id, org_id, provider, name, status, corp_id, config, sync_enabled, schedule_cron, schedule_timezone,
                default_deprovision_policy, last_sync_at, last_success_at, last_error, created_at, updated_at`

/**
 * W1-6 (owner ruling 2026-10-10, "锚点进事务"): the get-or-create body, run on whatever `client`
 * the caller hands in. Every statement goes through `client.query` — a stray pool `query()` here
 * would run on a different connection and auto-commit, which is exactly the bare-anchor leak this
 * split exists to close. Pass a `transaction()` client so the anchor commits or rolls back WITH the
 * caller's own writes (`local-directory-org.ts` does this for every one of its writers).
 *
 * Writes NO audit: an audit row goes through its own connection, so emitting it here would record a
 * bootstrap/reactivation even when the caller's transaction later rolls the anchor back. Hand the
 * returned result to `emitLocalIntegrationAnchorAudit` AFTER the transaction has committed.
 *
 * Concurrency (unchanged guarantee, new mechanism): the INSERT is `ON CONFLICT DO NOTHING` with no
 * conflict target, so a collision on `one_active_local_integration_per_org` (or on the unique
 * (org_id, provider, name) index) yields zero rows instead of raising 23505 — a raised 23505 would
 * abort the caller's whole transaction. Under READ COMMITTED a second first-caller's INSERT waits on
 * the first caller's uncommitted row: if the first commits, the INSERT does nothing and the re-select
 * below reads the winner; if the first rolls back, the INSERT proceeds and this caller becomes the
 * winner. Either way at most one active anchor exists and exactly one caller reports 'bootstrap'.
 */
export async function getOrCreateLocalIntegrationInTransaction(
  client: LocalIntegrationAnchorClient,
  orgId: string = DEFAULT_ORG_ID,
): Promise<LocalIntegrationAnchorResult> {
  const normalizedOrgId = normalizeText(orgId) || DEFAULT_ORG_ID

  const existing = await selectActiveLocalIntegration(client, normalizedOrgId)
  if (existing) return { integration: summarizeIntegration(existing), event: null }

  // PB4-4 (reactivation, owner design lock): before bootstrapping a NEW integration, revive a
  // previously-deactivated local integration IN PLACE — same id, so its departments, accounts, and
  // future B4 department-binding refs (all FK'd to integration_id) survive. A blind INSERT here
  // collides on idx_directory_integrations_org_provider_name (the fixed 'Local organization' name),
  // so without this the org's local directory would be bricked after a single deactivate.
  //
  // The conditional UPDATE is a race-safe latch: `WHERE status <> 'active'` is re-evaluated under
  // READ COMMITTED after the row lock, so among N concurrent callers exactly ONE flips the row
  // (RETURNING it) and reports 'reactivate'; every other caller's UPDATE matches zero rows (the row is
  // already active by the time its lock is granted) and falls through to re-select the now-active
  // winner below — same id, and exactly ONE reactivation reported no matter how many callers raced.
  // (`idx_directory_integrations_org_provider_name` keeps at most one such (org, 'local', name) row,
  // so this flips exactly the one deactivated anchor, never two — even if raw ops left extra
  // differently-named inactive local rows around.)
  const reactivated = await client.query(
    `UPDATE directory_integrations
        SET status = 'active', updated_at = NOW()
      WHERE org_id = $1 AND provider = 'local' AND name = $2 AND status <> 'active'
      RETURNING ${LOCAL_INTEGRATION_RETURNING}`,
    [normalizedOrgId, LOCAL_INTEGRATION_NAME],
  )
  if (reactivated.rows.length === 1) {
    return { integration: summarizeIntegration(reactivated.rows[0] as unknown as DirectoryIntegrationRow), event: 'reactivate' }
  }

  // Zero rows flipped: either a concurrent caller just reactivated/bootstrapped the active row, or
  // there is genuinely no local integration yet. Re-check for an active winner before creating one —
  // this is the losing side of a reactivation race (return the winner, nothing to report).
  const reactivationWinner = await selectActiveLocalIntegration(client, normalizedOrgId)
  if (reactivationWinner) return { integration: summarizeIntegration(reactivationWinner), event: null }

  const localCorpId = `local:${normalizedOrgId}`
  const inserted = await client.query(
    `INSERT INTO directory_integrations (
       org_id, provider, name, status, corp_id, config, sync_enabled, schedule_cron, schedule_timezone,
       default_deprovision_policy, created_at, updated_at
     )
     VALUES ($1, 'local', $2, 'active', $3, $4::jsonb, false, NULL, NULL, 'mark_inactive', NOW(), NOW())
     ON CONFLICT DO NOTHING
     RETURNING ${LOCAL_INTEGRATION_RETURNING}`,
    [
      normalizedOrgId,
      LOCAL_INTEGRATION_NAME,
      localCorpId,
      JSON.stringify({ mode: 'editable', source: 'local' }),
    ],
  )
  if (inserted.rows.length === 1) {
    return { integration: summarizeIntegration(inserted.rows[0] as unknown as DirectoryIntegrationRow), event: 'bootstrap' }
  }

  // Concurrency: another caller won the race and committed the one active local integration while our
  // INSERT waited on it (the conflict did nothing). Re-read the winner.
  const winner = await selectActiveLocalIntegration(client, normalizedOrgId)
  if (winner) return { integration: summarizeIntegration(winner), event: null }
  // A conflict with no active winner: the (org_id, provider, name) row exists but is not active and
  // was not revived above (only reachable through raw ops racing this call). Same outcome as before
  // this split, where the caught unique violation was rethrown — a fixed sentence, no values.
  throw new Error('Local directory integration could not be created or found')
}

/**
 * Writes the audit row for a get-or-create that created or revived the anchor (nothing for a plain
 * read). Call it only AFTER the transaction that ran `getOrCreateLocalIntegrationInTransaction` has
 * committed, so a rolled-back anchor is never audited.
 */
export async function emitLocalIntegrationAnchorAudit(result: LocalIntegrationAnchorResult): Promise<void> {
  if (!result.event) return
  const { integration } = result
  const orgId = integration.orgId
  try {
    const { auditLog } = await import('../audit/audit')
    if (result.event === 'reactivate') {
      await auditLog({
        orgId,
        actorId: 'system',
        actorType: 'system',
        action: 'directory.local_integration.reactivate',
        resourceType: 'directory-integration',
        resourceId: integration.id,
        // Values-free: integrationId (resourceId) + orgId + provider only. corp_id is immutable and
        // already `local:<orgId>` by the CHECK — no need to echo it.
        meta: { orgId, provider: 'local' },
      })
    } else {
      await auditLog({
        orgId,
        actorId: 'system',
        actorType: 'system',
        action: 'directory.local_integration.bootstrap',
        resourceType: 'directory-integration',
        resourceId: integration.id,
        meta: { orgId, provider: 'local', corpId: `local:${orgId}` },
      })
    }
  } catch (error) {
    // Owner round P3: `auditLog` itself never rejects (by contract) — the only failure this catch
    // can see is the dynamic `import('../audit/audit')` itself (e.g. a broken module graph). That
    // must not be silently swallowed, but it also must not fail the caller: the anchor is already
    // committed, so this stays best-effort. Values-free: integrationId + orgId + an error summary.
    const verb = result.event === 'reactivate' ? 'reactivation' : 'bootstrap'
    logger.warn(`Failed to import audit module after local integration ${verb}: ${readErrorMessage(error, 'unknown error')}`, {
      integrationId: integration.id,
      orgId,
    })
  }
}

/**
 * Get-or-create the org's local anchor on its own (each statement auto-commits), then audit it.
 * Kept for callers that write nothing else alongside the anchor. A caller that writes rows under the
 * anchor must use `getOrCreateLocalIntegrationInTransaction` inside its own transaction instead, so a
 * failure leaves no bare anchor behind (W1-6).
 */
export async function getOrCreateLocalIntegration(
  orgId: string = DEFAULT_ORG_ID,
): Promise<DirectoryIntegrationSummary> {
  const result = await getOrCreateLocalIntegrationInTransaction({ query }, orgId)
  await emitLocalIntegrationAnchorAudit(result)
  return result.integration
}

async function selectActiveLocalIntegration(
  client: LocalIntegrationAnchorClient,
  orgId: string,
): Promise<DirectoryIntegrationRow | null> {
  const result = await client.query(
    `SELECT ${LOCAL_INTEGRATION_RETURNING}
     FROM directory_integrations
     WHERE org_id = $1 AND provider = 'local' AND status = 'active'
     LIMIT 1`,
    [orgId],
  )
  return (result.rows[0] as unknown as DirectoryIntegrationRow | undefined) ?? null
}

/**
 * Thrown by `updateDirectoryIntegration` when a generic integration-form save tries to change
 * `corp_id` once it is already set — see the guard's comment there (org-transfer Phase 1 §12.1)
 * for why this is blocked. The rule is absolute (no synced-records probe): once set, corp_id is
 * immutable in an ordinary PUT.
 */
export class DirectoryTenantChangeBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DirectoryTenantChangeBlockedError'
  }
}

/**
 * The three typed failures below let a route pick its status from the error TYPE (400 / 404 / 409)
 * instead of matching the English text. Their messages are developer-authored sentences; the only values
 * some of them interpolate are the caller's own input (the role ids / namespaces an admin configured).
 * What stays a plain `Error` here is a system fault (e.g. a summary reload that found nothing).
 *
 * DirectoryValidationError: the caller's input is unusable (a required field is missing, a value is
 * malformed, a reference is ambiguous, a requested option the account cannot hold).
 */
export class DirectoryValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DirectoryValidationError'
  }
}

/** The entity the caller addressed (an integration, a directory account, a local user) does not exist. */
export class DirectoryNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DirectoryNotFoundError'
  }
}

/** The entity's current state refuses the operation (already bound or linked, inactive, changed underneath — retry). */
export class DirectoryConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DirectoryConflictError'
  }
}

/**
 * The two sentences with which a synchronization answers a local user it found only inside its
 * transaction. Such a transaction is rolled back; the run reads its users again and applies once
 * more, and answers the same sentence when the second transaction finds one too.
 */
const DIRECTORY_SYNC_USER_SET_CHANGED_SENTENCES: ReadonlySet<string> = new Set([
  'Directory sync account binding changed before the user mutex was acquired; retry the run',
  'Directory sync resolved a local user after the mutex inventory; retry the run',
])

function isDirectorySyncUserSetChanged(error: unknown): boolean {
  return error instanceof DirectoryConflictError && DIRECTORY_SYNC_USER_SET_CHANGED_SENTENCES.has(error.message)
}

/**
 * Strict mode: why a run could not give a directory account its local user. Kept as the review note of the account's
 * link and shown as the reason of its review item. Neither sentence says who holds the identity, or where.
 */
const IDENTITY_IN_USE_NOTE = '目录成员的钉钉身份已被使用，无法自动创建或绑定本地用户，请人工处理。'
const LOGIN_NAME_IN_USE_NOTE = '目录成员的邮箱、用户名或手机号已被使用，无法自动创建本地用户，请人工处理。'
const IN_USE_NOTES: ReadonlySet<string> = new Set([IDENTITY_IN_USE_NOTE, LOGIN_NAME_IN_USE_NOTE])
/** The conflicts of an admission that mean "in use", by their sentence. */
const IN_USE_NOTE_BY_CONFLICT: ReadonlyMap<string, string> = new Map([
  ['DingTalk account is already bound to another local user', IDENTITY_IN_USE_NOTE],
  ['User with this email already exists', LOGIN_NAME_IN_USE_NOTE],
  ['User with this username already exists', LOGIN_NAME_IN_USE_NOTE],
  ['User with this mobile already exists', LOGIN_NAME_IN_USE_NOTE],
])

function inUseNoteOf(error: unknown): string | undefined {
  if (error instanceof DirectoryConflictError) return IN_USE_NOTE_BY_CONFLICT.get(error.message)
  if (error instanceof LoginAliasClaimError) return error.code === 'ALIAS_CONFLICT' ? LOGIN_NAME_IN_USE_NOTE : undefined
  // The same key stored without its enterprise is seen by the unique index only.
  return isUniqueViolation(error) && (error as { table?: unknown }).table === 'user_external_identities' ? IDENTITY_IN_USE_NOTE : undefined
}

const DIRECTORY_NOT_ADMITTING =
  'This directory cannot bring people into its organization now: the organization is not active, the connection is switched off, or the enterprise is not in force there'

export async function updateDirectoryIntegration(
  integrationId: string,
  input: DirectoryIntegrationInput,
  options: DirectoryIntegrationWriteOptions = {},
): Promise<DirectoryIntegrationSummary | null> {
  const current = await getIntegrationRow(integrationId)
  if (!current) return null

  const storedConfig = parseJsonRecord(current.config)
  if (storedConfig.connectionDisabled === true && normalizeText(input.appKey) !== normalizeText(storedConfig.appKey)) {
    throw new DirectoryConnectionError('DIRECTORY_CONNECTION_DISABLED', 409)
  }
  const currentConfig = parseIntegrationConfig(current)
  const normalized = normalizeIntegrationInput(input, currentConfig)

  // org-transfer Phase 1 §12.1 — corp_id is IMMUTABLE once set (no probe, no bypass).
  //
  // `corp_id` identifies WHICH DingTalk tenant this integration syncs against. Changing it via this
  // generic integration-form save is a tenant swap disguised as an edit: the next sync's absence sweep
  // only "sees" accounts/departments returned by the NEW corp's DingTalk API and marks every row still
  // tagged with the OLD corp inactive — silently mass-deactivating the previous organization.
  //
  // A "block only if it already has synced records" rule is NOT sufficient: `syncDirectoryIntegration`
  // reads the corp config, then claims the run lease, then pulls and writes rows. During the FIRST sync
  // (corp_id already set, no account/department rows written yet) an interleaved PUT could change corp_id
  // from under the in-flight sync — which then writes the OLD corp's data into the now-retagged
  // integration, re-arming the exact mass-deactivation on the following sync. There is no safe TOCTOU
  // window, so the rule is absolute and race-free: once `corp_id` is set, an ordinary PUT can NEVER
  // change it. A mis-entered corp_id (before first sync) is corrected by deleting and recreating the
  // integration; a genuine organization change must go through the org-transfer workflow. There is
  // deliberately NO production escape hatch.
  //
  // A legacy empty corp cannot be repaired through this generic update either. Existing child
  // accounts retain their old corp value, and a concurrent first sync can create one after any
  // pre-update probe. Delete/recreate or use a dedicated transactional repair workflow.
  const currentCorpId = normalizeText(current.corp_id)
  if (normalized.corpId !== currentCorpId) {
    throw new DirectoryTenantChangeBlockedError(
      `corp_id is immutable on directory integration ${integrationId}: a generic integration edit cannot set, clear, or change the tenant. Delete and recreate an empty legacy integration, or use the dedicated org-transfer workflow.`,
    )
  }

  await assertDirectoryProjectedGovernanceConfigValid({
    memberGroupDefaultRoleIds: normalized.memberGroupDefaultRoleIds,
    memberGroupDefaultNamespaces: normalized.memberGroupDefaultNamespaces,
  }, current.org_id)
  // Carry-through for keys NOT edited by this generic form (approval-card config lives in the
  // same JSONB but is written only via its dedicated admin endpoints): the rebuild below would
  // otherwise silently wipe them on every integration-form save. The encrypted secret is carried
  // as-is — never decrypted here.
  const rawCurrentConfig = parseJsonRecord(current.config)
  const identityVerification = normalized.appSecret === currentConfig.appSecret && normalized.baseUrl === currentConfig.baseUrl
    ? readDirectoryIdentityVerification(rawCurrentConfig.identityVerification, {
      corpId: normalized.corpId, appKey: normalized.appKey, corpName: normalized.corpName, appName: normalized.appName,
    })
    : null
  const carriedApprovalCardLinkSecret = normalizeText(rawCurrentConfig.approvalCardLinkSecret) || null
  const carriedApprovalCardPublicAppUrl = normalizeText(rawCurrentConfig.approvalCardPublicAppUrl) || null
  // Same carry-through, same reason, for the DingTalk todo mirror's operator unionId
  // (`todoOperatorUnionId`, design §8.2): there is no FE field for it — the owner sets it directly on
  // the integration row — so the rebuild below would WIPE it on the next unrelated integration-form
  // save and every mirrored todo would fail `todo_operator_union_id_missing` until someone noticed.
  // Carry-through ONLY: this is deliberately not a writable input of the generic form, so the PUT's
  // key whitelist is not widened by one character.
  const carriedTodoOperatorUnionId = normalizeText(rawCurrentConfig.todoOperatorUnionId) || null
  // Roadmap §7.8: unlike `scheduleCron` (the existing FE form always resends it verbatim, so
  // a plain "always overwrite from input" is safe), there is no FE field for `scheduleTimezone`
  // yet. An absent key (the FE's payload shape today) must PRESERVE whatever is already saved,
  // not reset it to UTC on the next unrelated edit; an explicitly present key (including `''`)
  // still overwrites, so a direct API caller can still clear it back to the default.
  const scheduleTimezone = input.scheduleTimezone !== undefined
    ? normalizeOptionalText(input.scheduleTimezone)
    : current.schedule_timezone
  const updateParams: unknown[] = [
    integrationId,
    normalized.name,
    normalized.status,
    normalized.corpId,
    JSON.stringify({
      ...(storedConfig.connectionDisabled === true ? {
        connectionDisabled: true,
        connectionDisabledAppKey: storedConfig.connectionDisabledAppKey,
        enterpriseConnectionDisabled: storedConfig.enterpriseConnectionDisabled,
      } : {}),
      corpName: normalized.corpName,
      appName: normalized.appName,
      identityVerification,
      appKey: normalized.appKey,
      appSecret: normalizeStoredSecretValue(normalized.appSecret),
      workNotificationAgentId: normalized.workNotificationAgentId
        ? normalizeStoredSecretValue(normalized.workNotificationAgentId)
        : null,
      rootDepartmentId: normalized.rootDepartmentId,
      baseUrl: normalized.baseUrl ?? null,
      pageSize: normalized.pageSize,
      admissionMode: normalized.admissionMode,
      admissionDepartmentIds: normalized.admissionDepartmentIds,
      excludeDepartmentIds: normalized.excludeDepartmentIds,
      memberGroupSyncMode: normalized.memberGroupSyncMode,
      memberGroupDepartmentIds: normalized.memberGroupDepartmentIds,
      memberGroupDefaultRoleIds: normalized.memberGroupDefaultRoleIds,
      memberGroupDefaultNamespaces: normalized.memberGroupDefaultNamespaces,
      approvalCardLinkSecret: carriedApprovalCardLinkSecret,
      approvalCardPublicAppUrl: carriedApprovalCardPublicAppUrl,
      todoOperatorUnionId: carriedTodoOperatorUnionId,
    }),
    storedConfig.connectionDisabled !== true && Boolean(normalized.syncEnabled),
    normalized.scheduleCron,
    scheduleTimezone,
    normalized.defaultDeprovisionPolicy,
    current.config === null ? null : JSON.stringify(rawCurrentConfig),
    current.corp_id,
  ]
  // One statement, in two complete texts. Inside a gate transaction it applies only while the row still
  // carries the status that was read under its lock, the one the gate decided from; that status is the
  // twelfth parameter. Outside one it is the statement it was.
  const update = (client: PullSourceGateClient, context: PullSourceWriteContext) => client.query(
    context.gated
      ? `UPDATE directory_integrations
     SET name = $2,
         status = $3,
         corp_id = $4,
         config = $5::jsonb,
         sync_enabled = $6,
         schedule_cron = $7,
         schedule_timezone = $8,
         default_deprovision_policy = $9,
         updated_at = NOW()
     WHERE id = $1 AND config IS NOT DISTINCT FROM $10::jsonb AND corp_id = $11 AND status = $12
     RETURNING id, org_id, provider, name, status, corp_id, config, sync_enabled, schedule_cron, schedule_timezone,
               default_deprovision_policy, last_sync_at, last_success_at, last_error, created_at, updated_at`
      : `UPDATE directory_integrations
     SET name = $2,
         status = $3,
         corp_id = $4,
         config = $5::jsonb,
         sync_enabled = $6,
         schedule_cron = $7,
         schedule_timezone = $8,
         default_deprovision_policy = $9,
         updated_at = NOW()
     WHERE id = $1 AND config IS NOT DISTINCT FROM $10::jsonb AND corp_id = $11
     RETURNING id, org_id, provider, name, status, corp_id, config, sync_enabled, schedule_cron, schedule_timezone,
               default_deprovision_policy, last_sync_at, last_success_at, last_error, created_at, updated_at`,
    context.gated ? [...updateParams, context.lockedStatus] : updateParams,
  )
  // A save whose resulting status is active may add a pull source: it goes through the gate, which runs
  // the statement on the pool exactly as before while the switch is off. Inside the gate the row is locked
  // first, and whether the save turns a non-active row active is decided from the status read under that
  // lock, never from the read at the top of this function. A save to any other status adds no source and
  // stays the one statement it was.
  const save = () => (
    normalized.status === 'active'
      ? runGatedPullSourceWrite(
        { orgId: current.org_id, provider: current.provider, corpId: normalized.corpId, enforce: 'flagged' },
        update,
        {
          lockRowId: integrationId,
          joins: (lockedStatus) => lockedStatus !== null && lockedStatus !== 'active',
        },
      )
      : update({ query }, UNGATED_INTEGRATION_WRITE).then((result) => ({ result, ...UNGATED_INTEGRATION_WRITE }))
  )
  const outcome = await (normalized.appKey !== currentConfig.appKey
    ? withDirectoryEnterpriseRegistration(current.org_id, normalized.corpId, normalized.appKey, save)
    : save()
  ).catch((error: unknown) => {
    // The gate read the row, under its lock, in another organisation than the one read above: the
    // configuration changed under this save, the same conflict as a save that matches no row.
    if (error instanceof PullSourceGateRowMovedError) {
      throw new DirectoryConflictError('Directory configuration changed; reload before saving')
    }
    // MO-A1b: a directory-source rule of the database refused the save (an unbound source, a second sync
    // connection), by constraint name.
    throw directorySourceRefusalOf(error) ?? uniqueViolationAsConflict(error)
  })

  const row = outcome.result.rows[0] as unknown as DirectoryIntegrationRow | undefined
  if (!row) throw new DirectoryConflictError('Directory configuration changed; reload before saving')
  const integration = summarizeIntegration(row)
  if (outcome.gated && outcome.joined) await emitPullSourceJoinAudit('activate', integration, options.actorId)
  return integration
}

/** Metadata-only save: cannot change credentials, schedules, synchronization or access. */
export async function updateDirectoryIntegrationIdentity(
  integrationId: string,
  rawInput: unknown,
  adminUserId: string,
): Promise<DirectoryIntegrationSummary | null> {
  const allowed = new Set(['corpId', 'appKey', 'corpName', 'appName', 'confirm', 'appCorpId', 'appCorpName'])
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)
    || Object.keys(rawInput).some((key) => !allowed.has(key))) {
    throw new DirectoryValidationError('Identity metadata contains unsupported fields')
  }
  const input = rawInput as Record<string, unknown>
  if (input.confirm !== undefined && typeof input.confirm !== 'boolean') {
    throw new DirectoryValidationError('Identity confirmation must be a boolean')
  }
  for (const field of ['corpName', 'appName']) {
    if (typeof input[field] !== 'string' || input[field].trim().length > 200) {
      throw new DirectoryValidationError('Identity display names must be strings of at most 200 characters')
    }
  }
  const current = await getIntegrationRow(integrationId)
  if (!current || current.provider !== DEFAULT_PROVIDER) return null
  const rawConfig = parseJsonRecord(current.config)
  if (input.corpId !== current.corp_id || input.appKey !== rawConfig.appKey) {
    throw new DirectoryConflictError('Directory identity changed; reload before confirming')
  }
  const binding = {
    corpId: current.corp_id,
    appKey: normalizeText(rawConfig.appKey),
    corpName: normalizeOptionalText(input.corpName),
    appName: normalizeOptionalText(input.appName),
  }
  const identityVerification = input.confirm === true
    ? readDirectoryIdentityVerification({
      ...binding, appCorpId: input.appCorpId, appCorpName: input.appCorpName,
      source: 'admin_console', checkedAt: new Date().toISOString(), checkedBy: adminUserId,
    }, binding)
    : readDirectoryIdentityVerification(rawConfig.identityVerification, binding)
  if (input.confirm === true && !identityVerification) {
    throw new DirectoryValidationError('Confirm both names and the application owner in the DingTalk administrator console first')
  }
  const result = await query<DirectoryIntegrationRow>(
    `UPDATE directory_integrations
     SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb, updated_at = NOW()
     WHERE id = $1 AND config IS NOT DISTINCT FROM $3::jsonb AND corp_id = $4
     RETURNING id, org_id, provider, name, status, corp_id, config, sync_enabled, schedule_cron, schedule_timezone,
               default_deprovision_policy, last_sync_at, last_success_at, last_error, created_at, updated_at`,
    [integrationId, JSON.stringify({ corpName: binding.corpName, appName: binding.appName, identityVerification }),
      current.config === null ? null : JSON.stringify(rawConfig), current.corp_id],
  )
  if (!result.rows[0]) throw new DirectoryConflictError('Directory configuration changed; reload before confirming')
  return summarizeIntegration(result.rows[0])
}

async function resolveDirectoryTestCurrentConfig(input: DirectoryIntegrationTestInput): Promise<DirectoryIntegrationConfig | undefined> {
  const integrationId = normalizeText(input.integrationId)
  if (!integrationId) return undefined

  const current = await getIntegrationRow(integrationId)
  if (!current) {
    throw new DirectoryNotFoundError('Directory integration not found')
  }

  return parseIntegrationConfig(current)
}

export async function testDirectoryIntegration(input: DirectoryIntegrationTestInput): Promise<DirectoryIntegrationTestResult> {
  if (input.integrationId) await assertDirectoryConnectionEnabled(input.integrationId)
  const current = await resolveDirectoryTestCurrentConfig(input)
  const normalized = normalizeIntegrationInput(input, current)
  const adapter = resolveDirectoryAdapter(DIRECTORY_TEST_PROVIDER)
  if (!adapter.probeConnection) {
    throw new DirectoryValidationError('Directory provider does not support connection tests')
  }
  const probe = await adapter.probeConnection(normalized)

  return {
    corpId: normalized.corpId,
    rootDepartmentId: normalized.rootDepartmentId,
    appKey: normalized.appKey,
    ...probe,
  }
}

/**
 * §7.7 sync-performance telemetry: transport retries observed during THIS run's directory
 * pull, bucketed by the transport's failure reason so an operator can tell provider flow
 * control (HTTP-200 envelope errcode 90018 family) from HTTP 429 and from network failures.
 * Counts RETRIES (attempts the transport decided to repeat), not failures: the exhausted final
 * attempt of a call is not an event. The counters reach the run record only on the completion
 * write — a failed run carries no stats at all, and where the pull tolerates an exhausted call
 * (department detail enrichment) the run completes with no trace of that exhaustion here.
 */
export interface DirectoryPullRetryCounters {
  total: number
  flowControl: number
  http429: number
  network: number
  /** Every other retryable reason (transient 5xx, malformed 2xx body). `total` is the sum of all four. */
  other: number
}

export function createDirectoryPullRetryCounters(): DirectoryPullRetryCounters {
  return { total: 0, flowControl: 0, http429: 0, network: 0, other: 0 }
}

/** Bucket one transport retry event by its `reason` (the string the transport's warn line carries). */
export function recordDirectoryPullRetry(
  counters: DirectoryPullRetryCounters,
  event: { reason: string },
): void {
  counters.total += 1
  if (event.reason.startsWith('flow_control_errcode_')) {
    counters.flowControl += 1
  } else if (event.reason === 'http_429') {
    counters.http429 += 1
  } else if (event.reason === 'network_error') {
    counters.network += 1
  } else {
    counters.other += 1
  }
}

/** The stats-JSONB projection of the retry counters; `external*` prefix matches the call counters. */
export function summarizeDirectoryPullRetries(counters: DirectoryPullRetryCounters): {
  externalPullRetryCount: number
  externalPullRetryFlowControlCount: number
  externalPullRetryHttp429Count: number
  externalPullRetryNetworkCount: number
  externalPullRetryOtherCount: number
} {
  return {
    externalPullRetryCount: counters.total,
    externalPullRetryFlowControlCount: counters.flowControl,
    externalPullRetryHttp429Count: counters.http429,
    externalPullRetryNetworkCount: counters.network,
    externalPullRetryOtherCount: counters.other,
  }
}

export function buildDepartmentPathMap(departments: Map<string, DirectoryDepartmentRecord>): Map<string, string> {
  const cache = new Map<string, string>()

  const walk = (departmentId: string): string => {
    if (cache.has(departmentId)) return cache.get(departmentId) ?? ''
    const department = departments.get(departmentId)
    if (!department) return ''
    if (!department.parentId || !departments.has(department.parentId)) {
      cache.set(departmentId, department.name)
      return department.name
    }
    const parentPath = walk(department.parentId)
    const fullPath = parentPath ? `${parentPath} / ${department.name}` : department.name
    cache.set(departmentId, fullPath)
    return fullPath
  }

  for (const departmentId of departments.keys()) {
    walk(departmentId)
  }

  return cache
}

async function readIntegrationNameForAlert(integrationId: string): Promise<string> {
  try {
    const result = await query<{ name: string }>(
      `SELECT name FROM directory_integrations WHERE id = $1`,
      [integrationId],
    )
    return result.rows[0]?.name || integrationId
  } catch {
    return integrationId
  }
}

/** R-41: the fixed sentence a failed sync persists when its error carries no showable sentence or DingTalk code. */
const DIRECTORY_SYNC_FAILED_SENTENCE = 'Directory sync failed'

/**
 * R-41: takes the caught ERROR, not a message, so no caller can hand it raw text. The one text written to
 * `directory_sync_runs.error_message`, `directory_integrations.last_error` and `directory_sync_alerts.message`
 * — and delivered OUTBOUND to the DingTalk alert group — is the classified one (directoryFailureText): a typed
 * directory sentence, the fixed sentence plus DingTalk's numeric code, or the fixed sentence alone. The
 * original text is logged once, here.
 */
async function markSyncFailure(integrationId: string, runId: string, cause: unknown): Promise<void> {
  const message = directoryFailureText(cause, DIRECTORY_SYNC_FAILED_SENTENCE, { integrationId, runId })
  // DT-HARDEN-05: one transaction, run-row (lease release) first. As two bare
  // statements, a crash between them left the lease held until it went stale while
  // the integration already recorded the failure. No status guard on the run row on
  // purpose: if the lease was reclaimed while this run was alive, overwriting the
  // reclaimer's generic orphaned message with the real failure (e.g. the lease-lost
  // rollback) is the more truthful record — and the row is already 'failed', so no
  // state regresses.
  await transaction(async (client) => {
    await client.query(
      `UPDATE directory_sync_runs
       SET status = 'failed',
           finished_at = NOW(),
           error_message = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [runId, message],
    )
    await client.query(
      `UPDATE directory_integrations
       SET last_sync_at = NOW(),
           last_error = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [integrationId, message],
    )
  })
  try {
    await query(
      `INSERT INTO directory_sync_alerts (integration_id, run_id, level, code, message, details, created_at, updated_at)
       VALUES ($1, $2, 'error', 'sync_failed', $3, '{}'::jsonb, NOW(), NOW())`,
      [integrationId, runId, message],
    )
  } catch (error) {
    logger.warn(`Failed to persist directory alert: ${readErrorMessage(error, 'unknown error')}`)
  }

  // DT-OPS-03: the alert row is useless if nobody opens the table. Deliver it over the
  // channel the product already owns. Best-effort by construction — a failed sync must
  // never be made worse by a failed webhook.
  const integrationName = await readIntegrationNameForAlert(integrationId)
  await deliverDirectorySyncFailureAlert({ integrationId, integrationName, runId, message })
}

/**
 * Terminal run state for a DELIBERATE abort: the apply-time freeze recheck found an active
 * org transfer and rolled the apply back (see `DirectorySyncFrozenByTransferError`).
 *
 * A frozen source is a deliberate transfer state, not an outage — every other surface in this
 * lane already says so (the scheduler skips quietly, the route answers a deliberate 409 that
 * must never page monitoring). Routing this through `markSyncFailure` contradicted all of them
 * and, worse, was not self-healing: `directory_integrations.last_error` is only cleared inside
 * the SUCCESSFUL apply transaction, and the freeze is exactly what prevents a successful apply —
 * so a multi-day transfer (the designed steady state) left the integration reading "errored"
 * for its whole duration and fed `countConsecutiveFailedRuns` escalation.
 *
 * What this leaves behind instead:
 *  - the run reaches a TERMINAL, non-'running' state, so the partial unique index frees the
 *    lease immediately and nothing has to wait for stale-lease reclaim;
 *  - status is 'aborted', a distinct value: `countConsecutiveFailedRuns` filters
 *    `status IN ('completed','failed')`, so a deliberate abort can never drive failure
 *    escalation, and no migration is needed (the column is bare `text`, no CHECK constraint);
 *  - `error_message` stays NULL — the admin run panel styles that field as an error;
 *    the reason lives in `meta` (which no summary/toast surface reads);
 *  - `directory_integrations` is NOT touched at all: no `last_error`, no `last_sync_at` bump
 *    (nothing was synced);
 *  - no `directory_sync_alerts` 'sync_failed' row and therefore no failure-alert delivery.
 *
 * Unlike `markSyncFailure` this UPDATE IS guarded on `status = 'running'`: if the lease was
 * reclaimed while this run was alive, the row already carries the reclaimer's truthful
 * `failed`/orphaned record and this run no longer owns it — overwriting it with a softer
 * 'aborted' would erase a real liveness incident. Either way the row is terminal and the
 * lease is free.
 */
async function markSyncAbortedByFreeze(runId: string, transferId: string): Promise<void> {
  await query(
    `UPDATE directory_sync_runs
        SET status = 'aborted',
            finished_at = NOW(),
            meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object(
              'abortReason', 'frozen_by_org_transfer',
              'transferId', $2::text
            ),
            updated_at = NOW()
      WHERE id = $1
        AND status = 'running'`,
    [runId, transferId],
  )
  logger.info(
    `Directory sync run ${runId} aborted: source frozen by active org transfer ${transferId} (deliberate state, not a failure)`,
  )
}

export function buildUniqueLocalUserMatchMap(
  rows: LocalUserRow[],
  readKey: (row: LocalUserRow) => string,
): { uniqueMap: Map<string, string>; ambiguousKeys: Set<string> } {
  const idsByKey = new Map<string, Set<string>>()
  for (const row of rows) {
    const key = readKey(row)
    if (!key) continue
    const ids = idsByKey.get(key) ?? new Set<string>()
    ids.add(row.id)
    idsByKey.set(key, ids)
  }

  const uniqueMap = new Map<string, string>()
  const ambiguousKeys = new Set<string>()
  for (const [key, ids] of idsByKey.entries()) {
    if (ids.size === 1) {
      uniqueMap.set(key, Array.from(ids)[0])
    } else {
      ambiguousKeys.add(key)
    }
  }
  return { uniqueMap, ambiguousKeys }
}

/**
 * Every local user one synchronization of this integration may lock or write: the users linked to
 * its accounts, the users its fetched members and its stored accounts match by identity, email or
 * mobile. Read before the transaction, to be declared as its first lock, and again inside it.
 */
async function readDirectorySyncUserInventory(
  client: AccessGraphTransactionClient,
  options: {
    integrationId: string
    provider: string
    users: DirectoryMemberRecord[]
    /**
     * D21 (Y5a): the projected member-group markers this run can write
     * (`buildDirectoryProjectedMemberGroupMarkers` over the configured departments this run
     * fetched — the plans' marker set exactly). Their current members join the inventory, so
     * every version row the run's projection can take is in the ONE sorted bump below.
     */
    projectedGroupMarkers: string[]
  },
): Promise<string[]> {
  // A missing provider would bind NULL to the identity arm below and silently match nothing.
  if (!normalizeText(options.provider)) {
    throw new Error('lockDirectorySyncAccessGraphUsers requires a provider')
  }
  const externalKeys = Array.from(new Set(
    options.users
      .map((user) => normalizeText(user.unionId || user.openId || user.userId))
      .filter(Boolean),
  ))
  const unionIds = Array.from(new Set(
    options.users.map((user) => normalizeText(user.unionId)).filter(Boolean),
  ))
  const openIds = Array.from(new Set(
    options.users.map((user) => normalizeText(user.openId)).filter(Boolean),
  ))
  const emails = Array.from(new Set(
    options.users
      .map((user) => normalizeText(user.email).toLowerCase())
      .filter(Boolean),
  ))
  const mobiles = Array.from(new Set(
    options.users
      .map((user) => normalizeMobileIdentifier(user.mobile))
      .filter(Boolean),
  ))

  const candidates = await client.query(
    `SELECT DISTINCT candidate.local_user_id
       FROM (
         SELECT link.local_user_id
           FROM directory_account_links link
           JOIN directory_accounts account
             ON account.id = link.directory_account_id
          WHERE account.integration_id = $1::uuid
            AND link.local_user_id IS NOT NULL
         UNION ALL
         SELECT identity.local_user_id
           FROM user_external_identities identity
          WHERE identity.provider = $2::text
            AND (
              identity.external_key = ANY($3::text[])
              OR identity.provider_union_id = ANY($4::text[])
              OR identity.provider_open_id = ANY($5::text[])
            )
         UNION ALL
         SELECT candidate_user.id
           FROM users candidate_user
          WHERE lower(candidate_user.email) = ANY($6::text[])
             OR regexp_replace(candidate_user.mobile, '\\s+', '', 'g') = ANY($7::text[])
         UNION ALL
         -- D5 review P1: the payload-built arms above under-covered the loop, which iterates
         -- EVERY account of the integration (retained-but-departed included) and resolves
         -- against match maps built from all of them. One retained account whose email/mobile
         -- or identity keys newly matched a local user made the loop resolve a user the
         -- inventory never locked -> 'resolved after the mutex inventory' -> the whole run
         -- failed, and every subsequent run failed identically. These two DB-side arms make the
         -- inventory a superset of anything the loop can resolve; over-locking a user is safe,
         -- under-locking kills the run.
         SELECT db_identity.local_user_id
           FROM user_external_identities db_identity
           JOIN directory_accounts db_account
             ON db_account.integration_id = $1::uuid
            AND (
              db_identity.external_key = db_account.external_key
              OR (db_account.union_id IS NOT NULL AND db_identity.provider_union_id = db_account.union_id)
              OR (db_account.open_id IS NOT NULL AND db_identity.provider_open_id = db_account.open_id)
            )
          WHERE db_identity.provider = $2::text
         UNION ALL
         SELECT db_user.id
           FROM users db_user
           JOIN directory_accounts db_match
             ON db_match.integration_id = $1::uuid
          WHERE (db_match.email IS NOT NULL AND lower(db_user.email) = lower(db_match.email))
             OR (
               db_match.mobile IS NOT NULL
               AND db_user.mobile IS NOT NULL
               AND regexp_replace(db_user.mobile, '\\s+', '', 'g') = regexp_replace(db_match.mobile, '\\s+', '', 'g')
             )
         UNION ALL
         -- D21 (Y5a, refute [1]): the CURRENT members of the run's projected member groups. The
         -- projection removes a member the payload no longer places there and bumps that subject's
         -- version row first; a member outside every arm above (any user an administrator added
         -- to the group) was then a SECOND version-row statement in this transaction, after the
         -- inventory's. Against #6924's exception writers and #6934's activation route (one sorted
         -- statement over actor + target) that closed a 40P01 cycle on real PG14. With this arm
         -- the inventory's one sorted statement holds every row the projection can take; a member
         -- who joins after this read is refused fail-closed by the projection, not bumped late.
         SELECT projected_member.user_id
           FROM platform_member_group_members projected_member
           JOIN platform_member_groups projected_group
             ON projected_group.id = projected_member.group_id
          WHERE projected_group.description = ANY($8::text[])${isMultiOrgStrict()
            ? ' AND projected_group.org_id = (SELECT org_id FROM directory_integrations WHERE id = $1::uuid)'
            : ''}
       ) candidate
      WHERE candidate.local_user_id IS NOT NULL`,
    [
      options.integrationId,
      options.provider,
      externalKeys,
      unionIds,
      openIds,
      emails,
      mobiles,
      options.projectedGroupMarkers,
    ],
  )
  const candidateUserIds = candidates.rows
    .map((row) => normalizeText(row.local_user_id))
    .filter(Boolean)
  return candidateUserIds
}

async function lockDirectorySyncAccessGraphUsers(
  client: AccessGraphTransactionClient,
  options: {
    integrationId: string
    provider: string
    users: DirectoryMemberRecord[]
    /** The same markers the inventory reads: see `readDirectorySyncUserInventory`. */
    projectedGroupMarkers: string[]
  },
): Promise<{
  lockedUserIds: Set<string>
  /** The locked `users` rows themselves (post-lock state) — the membership gate reads these. */
  lockedUsers: Map<string, LockedAccessGraphUser>
  openRehireAccountIds: Set<string>
  priorAccessByExternalUserId: Map<string, DirectorySyncPriorAccessRow>
}> {
  // A missing provider would bind NULL to the identity arm below and silently match nothing.
  if (!normalizeText(options.provider)) {
    throw new Error('lockDirectorySyncAccessGraphUsers requires a provider')
  }
  const candidateUserIds = await readDirectorySyncUserInventory(client, options)
  const lockedUsers = await lockUsersForAccessGraphWrite(client, candidateUserIds)

  const recheckedPrior = await client.query(
    `SELECT account.id::text AS account_id,
            account.external_user_id,
            account.is_active,
            link.local_user_id,
            link.link_status
       FROM directory_accounts account
       LEFT JOIN directory_account_links link
         ON link.directory_account_id = account.id
      WHERE account.integration_id = $1::uuid`,
    [options.integrationId],
  )
  const priorAccessByExternalUserId = new Map<string, DirectorySyncPriorAccessRow>()
  for (const row of recheckedPrior.rows as DirectorySyncPriorAccessRow[]) {
    if (row.local_user_id && !lockedUsers.has(row.local_user_id)) {
      throw new DirectoryConflictError('Directory sync account binding changed before the user mutex was acquired; retry the run')
    }
    priorAccessByExternalUserId.set(row.external_user_id, row)
  }
  const openRehireEvidence = await client.query(
    `SELECT DISTINCT event.directory_account_id::text AS account_id
       FROM directory_deprovision_events event
       JOIN directory_account_links link
         ON link.directory_account_id = event.directory_account_id
        AND link.local_user_id = event.local_user_id
        AND link.link_status = 'linked'
      WHERE event.integration_id = $1::uuid
        AND event.status = 'applied'
        AND EXISTS (
          SELECT 1
            FROM directory_deprovision_effects effect
           WHERE effect.event_id = event.id
             AND effect.status = 'applied'
        )`,
    [options.integrationId],
  )

  return {
    lockedUserIds: new Set(lockedUsers.keys()),
    lockedUsers,
    openRehireAccountIds: new Set(
      openRehireEvidence.rows
        .map((row) => normalizeText(row.account_id))
        .filter(Boolean),
    ),
    priorAccessByExternalUserId,
  }
}

async function loadMatchMaps(
  accounts: DirectoryAccountRow[],
  provider: string,
  identityClient?: {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
  },
  orgId?: string,
) {
  // `WHERE provider = $1` with a NULL parameter matches nothing, so an empty provider must fail loudly.
  if (!normalizeText(provider)) {
    throw new Error('loadMatchMaps requires a provider')
  }
  const externalKeys = Array.from(new Set(accounts.map((account) => account.external_key).filter(Boolean)))
  const unionIds = Array.from(new Set(
    accounts
      .map((account) => normalizeText(account.union_id))
      .filter(Boolean),
  ))
  const openIds = Array.from(new Set(
    accounts
      .map((account) => normalizeText(account.open_id))
      .filter(Boolean),
  ))
  const emails = Array.from(new Set(
    accounts
      .map((account) => normalizeText(account.email).toLowerCase())
      .filter(Boolean),
  ))
  const mobiles = Array.from(new Set(
    accounts
      .map((account) => normalizeMobileIdentifier(account.mobile))
      .filter(Boolean),
  ))

  const externalIdentityPromise = externalKeys.length > 0 || unionIds.length > 0 || openIds.length > 0
    ? identityClient
      ? identityClient.query(
        `SELECT external_key, provider_union_id, provider_open_id, corp_id, local_user_id
         FROM user_external_identities
         WHERE provider = $1
           AND (
             external_key = ANY($2::text[])
             OR provider_union_id = ANY($3::text[])
             OR provider_open_id = ANY($4::text[])
           )`,
        [provider, externalKeys, unionIds, openIds],
      )
      : query<ExternalIdentityRow>(
        `SELECT external_key, provider_union_id, provider_open_id, corp_id, local_user_id
         FROM user_external_identities
         WHERE provider = $1
           AND (
             external_key = ANY($2::text[])
             OR provider_union_id = ANY($3::text[])
             OR provider_open_id = ANY($4::text[])
           )`,
        [provider, externalKeys, unionIds, openIds],
      )
    : Promise.resolve({ rows: [] })

  // Strict mode: only a member of the organization is suggested.
  const emailParams: unknown[] = [emails]
  const emailMembers = orgPeopleCondition({ actingOrgId: orgId }, 'users.id', emailParams)
  const mobileParams: unknown[] = [mobiles]
  const mobileMembers = orgPeopleCondition({ actingOrgId: orgId }, 'users.id', mobileParams)
  const [externalIdentities, emailUsers, mobileUsers] = await Promise.all([
    externalIdentityPromise,
    emails.length > 0
      ? query<LocalUserRow>(
        `SELECT id, email
         FROM users
         WHERE lower(email) = ANY($1::text[])${emailMembers}`,
        emailParams,
      )
      : Promise.resolve({ rows: [] } as Awaited<ReturnType<typeof query<LocalUserRow>>>),
    mobiles.length > 0
      ? query<LocalUserRow>(
        `SELECT id, mobile
         FROM users
         WHERE regexp_replace(mobile, '\\s+', '', 'g') = ANY($1::text[])${mobileMembers}`,
        mobileParams,
      )
      : Promise.resolve({ rows: [] } as Awaited<ReturnType<typeof query<LocalUserRow>>>),
  ])

  const scopedExternalIdentityMap = new Map<string, string>()
  const scopedUnionIdentityMap = new Map<string, string>()
  const scopedOpenIdentityMap = new Map<string, string>()
  const ambiguousScopedExternalIdentityKeys = new Set<string>()
  const ambiguousScopedUnionIdentityKeys = new Set<string>()
  const ambiguousScopedOpenIdentityKeys = new Set<string>()
  for (const rawRow of externalIdentities.rows) {
    const row = rawRow as ExternalIdentityRow
    addScopedIdentityCandidate(
      scopedExternalIdentityMap,
      ambiguousScopedExternalIdentityKeys,
      buildScopedIdentityKey(row.corp_id, row.external_key),
      row.local_user_id,
    )
    addScopedIdentityCandidate(
      scopedUnionIdentityMap,
      ambiguousScopedUnionIdentityKeys,
      buildScopedIdentityKey(row.corp_id, row.provider_union_id),
      row.local_user_id,
    )
    addScopedIdentityCandidate(
      scopedOpenIdentityMap,
      ambiguousScopedOpenIdentityKeys,
      buildScopedIdentityKey(row.corp_id, row.provider_open_id),
      row.local_user_id,
    )
  }

  const emailMatches = buildUniqueLocalUserMatchMap(
    emailUsers.rows,
    (row) => normalizeText(row.email).toLowerCase(),
  )
  const mobileMatches = buildUniqueLocalUserMatchMap(
    mobileUsers.rows,
    (row) => normalizeMobileIdentifier(row.mobile),
  )

  return {
    scopedExternalIdentityMap,
    scopedUnionIdentityMap,
    scopedOpenIdentityMap,
    ambiguousScopedExternalIdentityKeys,
    ambiguousScopedUnionIdentityKeys,
    ambiguousScopedOpenIdentityKeys,
    emailMap: emailMatches.uniqueMap,
    mobileMap: mobileMatches.uniqueMap,
    ambiguousEmailKeys: emailMatches.ambiguousKeys,
    ambiguousMobileKeys: mobileMatches.ambiguousKeys,
  }
}

/**
 * DT-HARDEN-05 — how often a running sync proves it is alive by touching
 * `last_heartbeat_at` on its run row. Env-tunable; any value that is not a finite
 * number of at least 5000ms is IGNORED and the 60-second default applies (a sub-5s
 * request is not floored up to 5s — it falls back entirely), so a misconfiguration
 * cannot hammer the pool.
 */
export const DIRECTORY_SYNC_HEARTBEAT_INTERVAL_MS = (() => {
  const raw = Number(process.env.DIRECTORY_SYNC_HEARTBEAT_INTERVAL_MS)
  return Number.isFinite(raw) && raw >= 5_000 ? Math.trunc(raw) : 60_000
})()

/**
 * DT-HARDEN-05 — how long a `running` run may go without a heartbeat before another
 * caller may assume its owner died and reclaim the lease. This keys off liveness
 * (`last_heartbeat_at`, falling back to `started_at` for a run that died before its
 * first beat), NOT total run age — a live large-tenant sync beats indefinitely and is
 * never reclaimed, while a crashed one is reclaimed within minutes instead of hours.
 * Clamped to at least 5x the heartbeat interval so a GC pause or one slow beat write
 * cannot cause a false reclaim in a multi-replica deployment.
 */
export const DIRECTORY_SYNC_LEASE_STALE_MINUTES = (() => {
  const raw = Number(process.env.DIRECTORY_SYNC_LEASE_STALE_MINUTES)
  const requested = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 10
  const floorMinutes = Math.ceil((DIRECTORY_SYNC_HEARTBEAT_INTERVAL_MS * 5) / 60_000)
  return Math.max(requested, floorMinutes)
})()

/** Thrown when another sync already holds the lease for this integration. */
export class DirectorySyncInProgressError extends Error {
  readonly statusCode = 409
  readonly code = 'DIRECTORY_SYNC_IN_PROGRESS'
  readonly activeRunId: string | null

  constructor(activeRunId: string | null) {
    super(
      activeRunId
        ? `A directory sync is already running for this integration (run ${activeRunId})`
        : 'A directory sync is already running for this integration',
    )
    this.name = 'DirectorySyncInProgressError'
    this.activeRunId = activeRunId
  }
}

/**
 * Async callers may reserve the run UUID before the request so a lost 202 response
 * never loses correlation with a destructive sync. Reusing that UUID is an
 * idempotent observation of the original run, not permission to execute it again.
 */
export class DirectorySyncRunReplayError extends Error {
  readonly code = 'DIRECTORY_SYNC_RUN_REPLAY'
  readonly runId: string

  constructor(runId: string) {
    super(`Directory sync run ${runId} already exists`)
    this.name = 'DirectorySyncRunReplayError'
    this.runId = runId
  }
}

/**
 * Transfer MVP T2 (§12.2): an ACTIVE org transfer freezes its SOURCE integration's sync. The
 * dangerous write a mid-transfer sync performs is the unconditional absence sweep — a source
 * tenant being emptied/migrated looks exactly like "everyone left", and the sweep would mark the
 * whole directory inactive. The cheap entry check runs BEFORE the run lease is claimed, so a
 * freeze already active at trigger time creates no run row and leaves nothing to reclaim. The
 * admin override (§12.2 "unless an explicit admin override is supplied") is the transfer row's
 * `freeze_source_sync` flag; the supported operator mutation surface is the platform-admin
 * PATCH .../source-sync-freeze API — flipping it to false un-freezes THIS transfer without
 * cancelling it.
 *
 * Linearization (P1 closeout): create / freeze=true refreeze and the sync local-apply
 * transaction share a transaction-scoped advisory lock keyed by source integration
 * (`directory:source-sync-freeze:${id}`). Inside the apply transaction the lock is acquired
 * FIRST and the active-freeze recheck runs before ANY local directory mutation (department
 * upsert, absence sweep, membership rewrite, identity/link write, local-user admission, group
 * projection, deprovision, integration completion write, run completion write). If freeze
 * linearized first, the apply rolls back and this error is thrown; if apply owns the lock
 * first, its local writes may commit before freeze becomes active.
 *
 * Honest late-race window: the entry check is still one-shot, so a transfer create / refreeze
 * that commits after entry may still allow the provider pull to run and a `failed` run row to
 * exist (lease already claimed). What must never happen is a local directory mutation
 * committing after a freeze that linearized first — that is what the shared lock + apply-time
 * recheck close. T1 fail-closed unregistered-adapter scan/apply and the DT-OPS-01 mass-
 * departure breaker remain independent safety nets; the runbook still orders the transfer
 * record BEFORE any provider-side draining.
 */
export class DirectorySyncFrozenByTransferError extends Error {
  readonly statusCode = 409
  readonly code = 'DIRECTORY_SYNC_FROZEN_BY_TRANSFER'
  readonly transferId: string

  constructor(transferId: string) {
    super(`Directory sync is frozen by an active org transfer for this integration (transfer ${transferId})`)
    this.name = 'DirectorySyncFrozenByTransferError'
    this.transferId = transferId
  }
}

type FreezeCheckClient = {
  query: <T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: T[] }>
}

/**
 * T2 freeze gate. `to_regclass` first: environments whose schema predates the T1 migration have
 * no transfer table and therefore no transfers — proceeding unfrozen is the semantically correct
 * outcome there (logged loudly so a mis-deployed production schema cannot stay silent), while a
 * bare query would brick every sync with a relation-not-found error.
 *
 * Used at entry (pool `query`) and again inside the local-apply transaction (transaction
 * client) after the shared source freeze lock is held. Removing the apply-time recheck
 * re-opens the create/refreeze-vs-sync race: the barrier suite must go red.
 */
async function assertDirectorySyncNotFrozenByTransfer(
  integrationId: string,
  /**
   * Optional transaction client. Entry uses the pool `query` helper (a bare function);
   * apply-time recheck must pass the transaction client so it observes freeze commits that
   * linearized under the shared source lock.
   */
  client?: FreezeCheckClient,
): Promise<void> {
  // Pool `query` is a bare function; transaction clients are `{ query }`. Normalize once.
  const q: FreezeCheckClient = client ?? { query: (sql, params) => query(sql, params) }
  const handoverTable = await q.query<{ reg: string | null }>(
    `SELECT to_regclass('directory_handovers')::text AS reg`,
  )
  if (handoverTable.rows[0]?.reg) {
    const handover = await q.query<{ id: string }>(
      `SELECT id FROM directory_handovers WHERE
        (source_integration_id=$1 AND state IN ('applied','finalized'))
        OR (target_integration_id=$1 AND state='applied') LIMIT 1`,
      [integrationId],
    )
    if (handover.rows.length) throw new DirectorySyncFrozenByTransferError(handover.rows[0].id)
  }
  const tableProbe = await q.query<{ reg: string | null }>(
    `SELECT to_regclass('provider_org_transfers')::text AS reg`,
  )
  if (!tableProbe.rows[0]?.reg) {
    logger.warn('provider_org_transfers table absent — T2 sync-freeze gate inert (schema predates the T1 migration?)')
    return
  }
  const frozen = await q.query<{ id: string }>(
    `SELECT id FROM provider_org_transfers
      WHERE source_integration_id = $1
        AND status NOT IN ('applied', 'cancelled')
        AND freeze_source_sync = true
      LIMIT 1`,
    [integrationId],
  )
  if (frozen.rows.length > 0) {
    throw new DirectorySyncFrozenByTransferError(frozen.rows[0].id)
  }
}

/**
 * Thrown when a run reaches its completion write only to find its row is no longer
 * `running` — the lease was reclaimed as stale while this process was still alive
 * (heartbeat starved: event-loop stall, saturated pool, network partition). Thrown
 * INSIDE the apply transaction so the zombie's writes roll back instead of racing
 * the new claimant's.
 */
export class DirectorySyncLeaseLostError extends Error {
  readonly code = 'DIRECTORY_SYNC_LEASE_LOST'

  constructor(runId: string) {
    super(
      `Directory sync run ${runId} lost its lease while still alive (reclaimed as stale by a newer trigger); its apply was rolled back`,
    )
    this.name = 'DirectorySyncLeaseLostError'
  }
}

/**
 * R-41: the error classes whose message a persisted or admin-returned directory failure may carry as it is —
 * each one's message is a developer-authored sentence by its class contract (some interpolate the caller's own
 * input or our own ids, never provider, transport or driver text). Declared here, after the last of the
 * directory classes, because class declarations are not hoisted.
 *
 * Deliberately NOT listed: DingTalkCorpNotAllowedError. This list serves only the sync failure
 * (markSyncFailure) and the three batch routes' `failed[].error`, and no code on those paths can throw it:
 * its only producer is assertDingTalkCorpAllowed (integrations/dingtalk/runtime-policy.ts), called by
 * normalizeIntegrationInput (create / update / test integration — admin routes only), by
 * readDingTalkOauthConfig (OAuth login, auth/dingtalk-oauth.ts — outside this module's import closure) and
 * by isDingTalkConfigured (which catches it). The directory-test route, where it IS reachable, lists it in
 * DIRECTORY_TEST_FIXED_SENTENCES (routes/admin-directory.ts). An entry nothing can reach is an entry nobody
 * re-checks — if a sync or batch path starts throwing it, add it back with a test in
 * tests/unit/directory-batch-fixed-sentence-members.test.ts.
 */
const DIRECTORY_FAILURE_FIXED_SENTENCES: readonly FixedSentenceErrorClass[] = [
  DirectoryValidationError,
  DirectoryNotFoundError,
  DirectoryConflictError,
  DirectoryTenantChangeBlockedError,
  DirectorySyncLeaseLostError,
  DirectoryUserPaginationError,
  RecoveryConflictError,
  LoginNameRuleError,
  PasswordPolicyError,
  LoginAliasClaimError,
  AccountLinkRefusedError,
]

/**
 * R-41: the text a directory failure may be persisted or returned with (see directory-failure-text.ts). A
 * typed sentence is returned as it is; anything else becomes `fallback` (plus DingTalk's numeric code for a
 * typed DingTalk failure), and its original text goes to the log — the only place it goes.
 */
function directoryFailureText(error: unknown, fallback: string, context: Record<string, unknown>): string {
  const failure = classifyDirectoryFailureText(error, { fallback, fixedSentenceClasses: DIRECTORY_FAILURE_FIXED_SENTENCES })
  if (failure.kind !== 'fixed_sentence') {
    logger.warn(fallback, {
      ...context,
      error: readErrorMessage(error, 'unknown error'),
      ...(failure.providerCode !== undefined
        ? { providerCode: failure.providerCode, providerCodeKind: failure.providerCodeKind }
        : {}),
    })
  }
  return failure.text
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
}

/**
 * A unique_violation from the directory_integrations INSERT / UPDATE is the caller colliding with an existing
 * row, not a system fault: answer it as a DirectoryConflictError whose sentence names the rule that fired and
 * never carries the driver text. Anything else is returned unchanged.
 */
function uniqueViolationAsConflict(error: unknown): unknown {
  if (!isUniqueViolation(error)) return error
  const constraint = (error as { constraint?: unknown }).constraint
  return new DirectoryConflictError(
    constraint === 'one_active_local_integration_per_org'
      ? 'This organization already has an active local directory integration'
      : 'A directory integration with this name already exists for this provider',
  )
}

/**
 * Close out `running` rows whose owner is gone (crash, redeploy, killed pod). Without
 * this a single crash would wedge the integration behind a lease nobody holds.
 * Exported so the scheduler can sweep once at boot rather than waiting for the next
 * manual trigger to unstick it.
 */
export async function reclaimStaleDirectorySyncRuns(integrationId?: string): Promise<number> {
  const params: unknown[] = [DIRECTORY_SYNC_LEASE_STALE_MINUTES]
  let scope = ''
  if (integrationId && normalizeText(integrationId)) {
    params.push(normalizeText(integrationId))
    scope = ` AND integration_id = $${params.length}`
  }

  const result = await query<{ id: string }>(
    `UPDATE directory_sync_runs
        SET status = 'failed',
            finished_at = NOW(),
            error_message = COALESCE(error_message, 'orphaned: sync lease heartbeat went stale; owner presumed crashed'),
            updated_at = NOW()
      WHERE status = 'running'
        AND COALESCE(last_heartbeat_at, started_at) < NOW() - ($1::int * INTERVAL '1 minute')${scope}
      RETURNING id`,
    params,
  )
  if (result.rows.length > 0) {
    logger.warn(`Reclaimed ${result.rows.length} stale directory sync run(s)`)
  }
  return result.rows.length
}

async function findActiveDirectorySyncRunId(integrationId: string): Promise<string | null> {
  const result = await query<{ id: string }>(
    `SELECT id
       FROM directory_sync_runs
      WHERE integration_id = $1 AND status = 'running'
      ORDER BY started_at DESC
      LIMIT 1`,
    [integrationId],
  )
  return result.rows[0]?.id ?? null
}

/**
 * Atomic lease claim: the partial unique index on (integration_id) WHERE status='running'
 * makes a concurrent second claim a unique violation, so exactly one caller proceeds.
 * A plain "SELECT then INSERT" check would race under READ COMMITTED.
 */
async function claimDirectorySyncRun(
  integrationId: string,
  triggeredBy: string,
  triggerSource: 'manual' | 'scheduler',
  requestedRunId?: string,
): Promise<{ rows: DirectoryRunRow[] }> {
  try {
    return await query<DirectoryRunRow>(
      `INSERT INTO directory_sync_runs (
         id, integration_id, status, started_at, stats, meta, triggered_by, trigger_source, created_at, updated_at
       )
       VALUES (COALESCE($4::uuid, gen_random_uuid()), $1, 'running', NOW(), '{}'::jsonb, '{}'::jsonb, $2, $3, NOW(), NOW())
       RETURNING id, integration_id, status, started_at, finished_at, stats, error_message, triggered_by, trigger_source, created_at, updated_at`,
      [integrationId, triggeredBy, triggerSource, requestedRunId ?? null],
    )
  } catch (error) {
    // MO-A1b: the run row is refused by a directory-source rule (B.2: the source is unbound, or another connection
    // of the enterprise owns its accounts or is syncing). Not a lease conflict, although one of them is a 23505.
    const sourceRefusal = directorySourceRefusalOf(error)
    if (sourceRefusal) throw sourceRefusal
    if (isUniqueViolation(error)) {
      if (requestedRunId) {
        const replay = await query<{ id: string }>(
          `SELECT id
             FROM directory_sync_runs
            WHERE id = $1
              AND integration_id = $2
            LIMIT 1`,
          [requestedRunId, integrationId],
        )
        if (replay.rows.length === 1) {
          const activeRunId = await findActiveDirectorySyncRunId(integrationId)
          if (activeRunId && activeRunId !== replay.rows[0].id) {
            throw new DirectorySyncInProgressError(activeRunId)
          }
          throw new DirectorySyncRunReplayError(requestedRunId)
        }
      }
      throw new DirectorySyncInProgressError(await findActiveDirectorySyncRunId(integrationId))
    }
    throw error
  }
}

export async function syncDirectoryIntegration(
  rawIntegrationId: string,
  triggeredBy: string,
  triggerSource: 'manual' | 'scheduler' = 'manual',
  /**
   * DT-OPS-02: fired the moment the run row exists, before the DingTalk pull begins. A
   * caller that wants to answer 202 needs the runId, and only the runId, up front — it
   * cannot wait for a large-tenant walk to finish inside an HTTP request.
   */
  hooks: { onRunStarted?: (runId: string) => void; requestedRunId?: string } = {},
): Promise<{
  integration: DirectoryIntegrationSummary
  run: DirectorySyncRunSummary
  autoAdmissionOnboardingPackets: DirectoryAutoAdmissionOnboardingPacket[]
}> {
  const governedUserIds = new Set<string>()
  const integration = await getIntegrationRow(rawIntegrationId)
  if (!integration) throw new DirectoryNotFoundError('Directory integration not found')
  // T2 lock-correctness P1: the manual-sync route passes req.params.integrationId VERBATIM
  // (admin-directory.ts). `directory_integrations.id` is a uuid column, so a case-variant
  // (e.g. uppercase) id still resolves THIS row via uuid casting — but the shared source
  // freeze advisory lock hashes the RAW TEXT key (`hashtext(sourceSyncFreezeLockKey(id))`),
  // so an uppercase caller would hash a DIFFERENT lock key than the transfer side's
  // DB-canonical `source.id` and silently lose sync↔freeze mutual exclusion (a freeze
  // committing after the entry check could race this sync's local apply). Canonicalize to
  // the DB-read-back id here, and use it for EVERYTHING downstream: entry freeze check,
  // stale-run reclaim, run-lease claim, apply-txn lock, under-lock recheck, and every write.
  const integrationId = integration.id

  if (integration.provider === 'dingtalk') await assertDirectoryConnectionEnabled(integrationId)
  const config = parseIntegrationConfig(integration)
  const adapter = resolveDirectoryAdapter(integration.provider)
  const directoryDeprovisionEnabled = isDirectoryDeprovisionEnabled()
  let directoryApplyCommitted = false
  // T2 (§12.2): cheap freeze gate BEFORE the lease claim — a freeze already active at entry
  // must not create a run row, consume provider quota, or reach local apply. The apply
  // transaction re-checks under the shared source freeze lock (see below) so a freeze that
  // commits after this entry check cannot still land directory mutations.
  await assertDirectorySyncNotFrozenByTransfer(integrationId)
  let deprovisionOutcome: DirectoryDeprovisionOutcome | null = null
  let approvalDepartureManagerContexts = new Map<string, ApprovalDepartureManagerContext>()
  // DT-HARDEN-05: claim the run lease BEFORE the first DingTalk call. The API pull that
  // follows is the expensive, quota-consuming part; a transaction-scoped lock around the
  // later apply would not protect it. Expired leases are reclaimed first so a crashed
  // run cannot wedge an integration forever.
  await reclaimStaleDirectorySyncRuns(integrationId)
  const runResult = await claimDirectorySyncRun(
    integrationId,
    triggeredBy,
    triggerSource,
    hooks.requestedRunId,
  )
  const runId = runResult.rows[0].id
  // R5: wall-clock anchor for stats.durationMs. Measured app-side from the lease claim to
  // just before the completion UPDATE (stats is serialized inside the transaction), so it
  // is immune to app/DB clock skew that started_at/finished_at arithmetic would inherit.
  const runStartedAtMs = Date.now()
  hooks.onRunStarted?.(runId)

  // DT-HARDEN-05 heartbeat: prove this run is alive for as long as it holds the lease.
  // A timer (rather than beats threaded through fetchAllDepartments/fetchAllUsers) also
  // covers the long apply transaction, and keeps runId out of the fetch helpers' scope.
  // The `status = 'running'` predicate keeps a late beat from resurrecting a row the
  // reclaimer already flipped. unref'd so a beat never keeps the process alive.
  const heartbeat = setInterval(() => {
    query(
      `UPDATE directory_sync_runs
          SET last_heartbeat_at = NOW(),
              updated_at = NOW()
        WHERE id = $1
          AND status = 'running'`,
      [runId],
    ).catch((error) => {
      // Best-effort by design: a missed beat only matters if EVERY beat inside the
      // staleness window misses, and reclaim then treats the run as dead — safe, loud.
      logger.warn(`Directory sync heartbeat failed for run ${runId}: ${readErrorMessage(error, 'unknown error')}`)
    })
  }, DIRECTORY_SYNC_HEARTBEAT_INTERVAL_MS)
  heartbeat.unref?.()

  // §7.7 telemetry: one counter set per run, incremented at each external directory-pull call
  // site (departments + users) so the N+1 detail fan-out is measurable on the run record.
  const apiCallCounters = createDirectorySyncApiCallCounters()
  // §7.7 per-phase timing + retry telemetry (additive stats keys; see the stats block below).
  // The pull wall-clock is the two provider pulls only — the local DB read between them and the
  // manual diagnostic sample are excluded, matching what `externalDirectoryPullCalls` covers.
  // The transport retry observer is scoped to the same two calls (token refreshes inside them
  // are observed too, although the call counters exclude the token fetch).
  const pullRetryCounters = createDirectoryPullRetryCounters()
  const observePullRetry = (event: { reason: string }) => recordDirectoryPullRetry(pullRetryCounters, event)
  let fetchDurationMs = 0

  try {
    // A run declares every local user it may touch; how many one run may declare is configured
    // where the process is assembled. Without it the run does not start.
    const userKeyCapacity = requireUserAccessBatchCapacity('directory-sync')
    const fetchDepartmentsStartedAtMs = Date.now()
    const departments = await adapter.observeRetries(
      observePullRetry,
      () => adapter.fetchDepartments(config, integration.name, { apiCalls: apiCallCounters }),
    )
    fetchDurationMs += Date.now() - fetchDepartmentsStartedAtMs
    const departmentPathMap = buildDepartmentPathMap(departments)
    // dept-head plumbing: capture last-known-good dept_manager_userid_list BEFORE the
    // whole-column upsert (raw = EXCLUDED.raw) overwrites raw, so a failed department/get
    // (managerUserIds left undefined) carries the prior value forward instead of wiping it.
    const priorDeptManagers = await capturePriorDeptManagers(integrationId, query)
    const fetchUsersStartedAtMs = Date.now()
    const users = await adapter.observeRetries(
      observePullRetry,
      () => adapter.fetchMembers(config, departments, { apiCalls: apiCallCounters }),
    )
    fetchDurationMs += Date.now() - fetchUsersStartedAtMs

    let directoryDiagnosticStats: JsonRecord = {}
    if (triggerSource === 'manual' && adapter.sampleDiagnostics) {
      try {
        const diagnosticSample = await adapter.sampleDiagnostics(config)
        directoryDiagnosticStats = {
          rootDepartmentChildCount: diagnosticSample.rootDepartmentChildCount,
          rootDepartmentDirectUserCount: diagnosticSample.rootDepartmentDirectUserCount,
          rootDepartmentDirectUserHasMore: diagnosticSample.rootDepartmentDirectUserHasMore,
          rootDepartmentDirectUserCountWithAccessLimit: diagnosticSample.rootDepartmentDirectUserCountWithAccessLimit,
          rootDepartmentDirectUserHasMoreWithAccessLimit:
            diagnosticSample.rootDepartmentDirectUserHasMoreWithAccessLimit,
          diagnosticCode: diagnosticSample.summary.code,
          diagnosticTitle: diagnosticSample.summary.title,
          diagnosticNextAction: diagnosticSample.summary.nextAction,
          diagnosticWarnings: diagnosticSample.warnings,
          sampledRootDepartmentUsers: diagnosticSample.sampledRootDepartmentUsers,
          sampledRootDepartmentUsersWithAccessLimit: diagnosticSample.sampledRootDepartmentUsersWithAccessLimit,
        }
      } catch (error) {
        directoryDiagnosticStats = {}
        logger.warn(
          `Failed to sample directory diagnostics for integration ${integrationId}: ${readErrorMessage(error, 'unknown error')}`,
        )
      }
    }

    const syncTimestamp = new Date().toISOString()
    const autoAdmissionInvites: Array<{ userId: string; email: string; inviteToken: string }> = []
    const autoAdmissionOnboardingPackets: DirectoryAutoAdmissionOnboardingPacket[] = []

    // O2-S2: the local-apply transaction writes users (admission / deprovision) — recovery-
    // authority tables. A marker 40001 (recovery lease held) re-raises as the named retryable
    // RecoveryConflictError; every other error, DirectorySyncLeaseLostError included,
    // rethrows unchanged.
    //
    // The local users of the run are read before the transaction, held against the capacity limit,
    // and declared by the transaction as its first lock. A transaction that meets a user it did
    // not declare is rolled back, and the run is planned and applied once more.
    // The users declared are
    // the users of the inventory the transaction reads again under its locks, and that inventory
    // holds the current members of the member groups this run can project. So the read before the
    // transaction names the same groups, by the same expression the transaction uses below.
    const projectedGroupMarkersOfRun = (): string[] => buildDirectoryProjectedMemberGroupMarkers({
      integrationId,
      memberGroupSyncMode: config.memberGroupSyncMode,
      memberGroupDepartmentIds: config.memberGroupDepartmentIds.filter((id) => departments.has(normalizeText(id))),
    })
    await applyWithDeclaredUsers({
      batch: 'directory-sync',
      capacity: userKeyCapacity,
      plan: () => readDirectorySyncUserInventory({ query }, { integrationId, provider: integration.provider, users: Array.from(users.values()), projectedGroupMarkers: projectedGroupMarkersOfRun() }),
      changed: isDirectorySyncUserSetChanged,
      unstable: (error) => (isDirectorySyncUserSetChanged(error)
        ? (error as Error)
        : new DirectoryConflictError('Directory sync local users changed while the run was applied; retry the run')),
    }, (declaredUserIds) => translateRecoveryConflict(() => transaction(async (client) => {
      // Every attempt starts from nothing: what a transaction that was rolled back collected for
      // the work after commit is dropped.
      autoAdmissionInvites.length = 0
      autoAdmissionOnboardingPackets.length = 0
      governedUserIds.clear()
      deprovisionOutcome = null
      approvalDepartureManagerContexts = new Map<string, ApprovalDepartureManagerContext>()
      // §7.7 per-phase timing: apply-transaction wall-clock anchor and the bcrypt time spent
      // inside it (accumulated at the admission hash site below). Not statements — the
      // isolation pin below is still the transaction's first statement.
      const applyTransactionStartedAtMs = Date.now()
      let bcryptMsInTransaction = 0
      // T2 lock-correctness P2 (PB4-3 idiom — see local-directory-org.ts's reparent guard): the
      // pool wrapper issues a bare BEGIN, so on a deployment where default_transaction_isolation
      // is 'repeatable read' this transaction's snapshot would be taken by the
      // pg_advisory_xact_lock SELECT itself — BEFORE the lock is granted — and the post-lock
      // freeze recheck below would read a pre-freeze snapshot, missing a freeze that committed
      // while we waited on the lock. Pin READ COMMITTED as the FIRST statement (SET TRANSACTION
      // must precede the transaction's first query) so the recheck takes a fresh per-statement
      // snapshot. Under the production RC default this is a no-op; its mechanism is proven in
      // directory-source-freeze-lock-correctness.db.test.ts (RR-default pool harness).
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      // The local users of the run, declared as a complete set: the first lock of the transaction,
      // ahead of the source freeze lock.
      await declareUsersForAccessGraphWrite(client, declaredUserIds, { complete: true })
      // T2 P1: shared source freeze lock is the first REAL operation of the local-apply
      // transaction (nothing but the isolation pin and the declaration above may precede it).
      // Transfer create / freeze=true refreeze take the same key before writing freeze state.
      // Re-check under the lock before ANY directory upsert, absence sweep, membership rewrite,
      // identity/link write, local-user admission, group projection, deprovision, integration
      // completion write, or run completion write. Bypass/remove either the lock or the recheck
      // → the two-connection create/refreeze-vs-sync barrier suite reds.
      await acquireSourceSyncFreezeLock(client, integrationId)
      if (integration.provider === 'dingtalk') await assertDirectoryConnectionEnabled(integrationId, client)
      await assertDirectorySyncNotFrozenByTransfer(integrationId, client as FreezeCheckClient)
      // D21 (Y5a): only a configured department this run fetched gets a plan (the plans skip the
      // rest), so the inventory reads exactly the markers the projection can write. A configured
      // department missing from this payload adds no member to the inventory and no version row.
      const projectedGroupMarkers = buildDirectoryProjectedMemberGroupMarkers({
        integrationId,
        memberGroupSyncMode: config.memberGroupSyncMode,
        memberGroupDepartmentIds: config.memberGroupDepartmentIds.filter((id) => departments.has(normalizeText(id))),
      })
      // D21 (Y5a), the subject-layer writer rule of authz-version-protocol.ts: locks outside the
      // holder's set come BEFORE the version rows. The projection's governance INSERTs
      // (member, default role) rows. On a schema that still carries the legacy 033 FK
      // user_roles.role_id -> roles(id), that INSERT takes FOR KEY SHARE on the role row after the
      // inventory's bump. A role delete holds the same row FOR UPDATE and then bumps the role's
      // members, one of whom the inventory holds, and the two transactions deadlock (40P01).
      // Taking the default roles' rows here, sorted, in one statement, makes one side wait for the
      // other before either holds a version row the other wants. A role delete or PUT of a default
      // role therefore waits for the run (or the run for it). No statement when nothing is
      // projected or no default role is configured.
      const projectedDefaultRoleIds = projectedGroupMarkers.length > 0
        ? normalizeMemberGroupDefaultRoleIds(config.memberGroupDefaultRoleIds)
        : []
      if (projectedDefaultRoleIds.length > 0) {
        await client.query(
          'SELECT id FROM roles WHERE id = ANY($1::text[]) ORDER BY id FOR KEY SHARE',
          [projectedDefaultRoleIds],
        )
      }
      const syncAccess = await lockDirectorySyncAccessGraphUsers(client, {
        integrationId,
        provider: integration.provider,
        users: Array.from(users.values()),
        projectedGroupMarkers,
      })
      const priorAccessByAccountId = new Map(
        Array.from(syncAccess.priorAccessByExternalUserId.values())
          .map((row) => [row.account_id, row] as const),
      )
      const changedAccessGraphUserIds = new Set<string>()
      const alreadySupersededUserIds = new Set<string>()
      const newlyAdmittedUserIds = new Set<string>()
      // Local-account snapshot of each user created in THIS transaction: those rows were not
      // part of the mutex inventory, so the membership gate reads the creation result instead.
      const newlyAdmittedUserSnapshots = new Map<string, DirectorySyncLocalAccountSnapshot>()
      // Membership confirmations the local-account gate declined this run (existing users that
      // fail the shared authentication gate, and users created in pending-activation mode).
      let membershipWritesSkippedLocalAccountGateCount = 0

      // R5: created-vs-updated split for the run summary. `departmentsSynced`/`accountsSynced`
      // conflate "0 new" and "500 new"; the discriminator is `(xmax = 0)` on the upserted row —
      // a freshly INSERTed tuple has xmax 0, an ON CONFLICT DO UPDATE tuple carries the updating
      // transaction's xid (pg-only repo, standard PostgreSQL trick). Read defensively
      // (`rows[0]?.created === true`) so a fake client answering empty rows in unit suites
      // falls into the "updated" bucket instead of throwing.
      let departmentsCreatedCount = 0
      let departmentsUpdatedCount = 0
      for (const department of departments.values()) {
        const departmentUpsert = await client.query(
          `INSERT INTO directory_departments (
             integration_id, provider, external_department_id, external_parent_department_id, name,
             full_path, order_index, is_active, raw, last_seen_at, created_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8::jsonb, $9, NOW(), NOW())
           ON CONFLICT (integration_id, external_department_id)
           DO UPDATE SET
             external_parent_department_id = EXCLUDED.external_parent_department_id,
             name = EXCLUDED.name,
             full_path = EXCLUDED.full_path,
             order_index = EXCLUDED.order_index,
             is_active = true,
             raw = EXCLUDED.raw,
             last_seen_at = EXCLUDED.last_seen_at,
             updated_at = NOW()
           RETURNING (xmax = 0) AS created`,
          [
            integrationId,
            integration.provider,
            department.id,
            department.parentId,
            department.name,
            departmentPathMap.get(department.id) ?? department.name,
            department.order,
            JSON.stringify(
              mergeDeptManagerIntoRaw(
                department.source,
                resolveManagerListForDept(department.managerUserIds, priorDeptManagers.get(department.id)),
              ),
            ),
            syncTimestamp,
          ],
        )
        if (departmentUpsert.rows[0]?.created === true) departmentsCreatedCount += 1
        else departmentsUpdatedCount += 1
      }

      let accountsCreatedCount = 0
      let accountsUpdatedCount = 0
      const userList = Array.from(users.values())
      const otherOwners = await findOtherDirectoryAccountOwners(client, integration,
        userList.map((user) => normalizeText(user.unionId || user.openId || user.userId)), true)
      const blockedUserIds = new Set<string>()
      let ownershipRetainedCount = 0
      for (const user of userList) {
        const externalKey = normalizeText(user.unionId || user.openId || user.userId)
        const owner = otherOwners.get(externalKey)
        if (owner !== undefined) {
          blockedUserIds.add(user.userId)
          if (owner) {
            const retained = await recordDirectoryAccountOwnerConflict(client, {
              targetIntegrationId: integrationId, runId, ...owner, externalKey,
            })
            if (retained) ownershipRetainedCount += 1
          }
          continue
        }
        const accountUpsert = await client.query(
          DIRECTORY_ACCOUNT_UPSERT_SQL,
          [
            integrationId,
            integration.provider,
            integration.corp_id,
            user.userId,
            normalizeOptionalText(user.unionId),
            normalizeOptionalText(user.openId),
            externalKey,
            user.name,
            normalizeOptionalText(user.nick),
            normalizeOptionalText(user.email),
            normalizeOptionalText(user.mobile),
            normalizeOptionalText(user.jobNumber),
            normalizeOptionalText(user.title),
            normalizeOptionalText(user.avatarUrl),
            JSON.stringify(user.source),
            syncTimestamp,
          ],
        )
        if (accountUpsert.rows[0]?.created === true) accountsCreatedCount += 1
        else accountsUpdatedCount += 1
      }

      // R5, mirroring the DT-OPS-01 account sweep below: `AND is_active = true` makes this a
      // TRANSITION (departments that departed in THIS run), not a re-stamp of every
      // long-gone department on every sync — without it the per-run count would report the
      // same departed department forever. The resulting state is identical for already-
      // inactive rows (nothing reads directory_departments.updated_at); only the honest
      // count is new.
      const deactivatedDepartmentsResult = await client.query(
        `UPDATE directory_departments
         SET is_active = false, updated_at = NOW()
         WHERE integration_id = $1 AND last_seen_at < $2 AND is_active = true
         RETURNING id`,
        [integrationId, syncTimestamp],
      )
      const departmentsDeactivatedCount = deactivatedDepartmentsResult.rows.length
      // DT-OPS-01: `AND is_active = true` makes this a TRANSITION, not a re-stamp of the
      // whole backlog. Without it the deprovision executor re-processed every account ever
      // deactivated on every sync — audit spam, and it would stomp a reactivation.
      // RETURNING gives the executor exactly the accounts that departed in THIS run.
      //
      // W4-PRE-1c (owner 裁决②, #4522 rev3 review, 2026-07-22 — resolves the #4526-review open
      // gap this comment used to describe): this sweep ALONE still flips only
      // `directory_accounts.is_active` — it never itself deactivates `user_orgs`. A single
      // missed sync (one account absent from one fetch) must never, by itself, revoke
      // membership — owner 裁决② per issuecomment-5042388830: "不因单次同步缺失撤销
      // membership". The deprovision
      // executor below (`applyDirectoryDeprovisionPolicies`, OFF by default) is the ONLY path
      // that may deactivate `user_orgs` for a swept account, and only once ALL of its own gates
      // clear: circuit breaker passed, `DIRECTORY_DEPROVISION_ENABLED=true`, AND the resolved
      // policy actually executes a write (`disable_grant_only` / `mark_inactive`; `manual_review`
      // never writes — see that function's own `manual_review` branch, which instead exposes a
      // pending-confirmation state on `manualReviewPending`).
      const deactivatedAccountsResult = await client.query(
        `UPDATE directory_accounts
         SET is_active = false, updated_at = NOW()
         WHERE integration_id = $1 AND last_seen_at < $2 AND is_active = true
           AND NOT (external_user_id = ANY($3::text[]))
         RETURNING id::text AS id`,
        [integrationId, syncTimestamp, Array.from(blockedUserIds)],
      )
      const deactivatedAccountIds = (deactivatedAccountsResult.rows as Array<{ id: string }>).map((row) => row.id)
      // F4-E: preserve only the departed account's source position before the membership rebuild
      // below removes it. The manager itself is deliberately NOT resolved yet — the post-commit
      // consumer performs that live read after the exact `user_changed` signal is durable.
      if (directoryDeprovisionEnabled && deactivatedAccountIds.length > 0) {
        approvalDepartureManagerContexts = await captureApprovalDepartureManagerContexts(
          deactivatedAccountIds,
          (sql, params) => client.query(sql, params),
        )
      }
      for (const accountId of deactivatedAccountIds) {
        const priorAccess = priorAccessByAccountId.get(accountId)
        if (priorAccess?.link_status === 'linked' && priorAccess.local_user_id) {
          changedAccessGraphUserIds.add(priorAccess.local_user_id)
        }
      }

      const [departmentRows, accountRows] = await Promise.all([
        client.query(
          `SELECT id, external_department_id, name, full_path
           FROM directory_departments
           WHERE integration_id = $1`,
          [integrationId],
        ),
        client.query(
          `SELECT id, corp_id, external_user_id, union_id, open_id, external_key, name, email, mobile, is_active
           FROM directory_accounts
           WHERE integration_id = $1`,
          [integrationId],
        ),
      ])

      const departmentIdMap = new Map<string, string>()
      for (const row of departmentRows.rows as DirectoryDepartmentRow[]) {
        departmentIdMap.set(row.external_department_id, row.id)
      }

      const accountIdMap = new Map<string, DirectoryAccountRow>()
      for (const row of accountRows.rows as DirectoryAccountRow[]) {
        if (blockedUserIds.has(row.external_user_id)) continue
        accountIdMap.set(row.external_user_id, row)
      }

      await client.query(
        `DELETE FROM directory_account_departments
         WHERE directory_account_id IN (
           SELECT id FROM directory_accounts WHERE integration_id = $1
             AND NOT (external_user_id = ANY($2::text[]))
         )`,
        [integrationId, Array.from(blockedUserIds)],
      )

      await upsertDirectoryAccountDepartments(client, {
        users: users.values(),
        accountIdMap,
        departmentIdMap,
      })

      // Phase A mixed-version safety: until the corp-scoped identity indexes from Phase B are
      // deployed, the database cannot reject a second same-scope union/open identity. Serialize
      // the match snapshot with every INSERT/UPDATE/DELETE writer by taking a table lock that
      // conflicts with ROW EXCLUSIVE. The query below must use THIS transaction client; taking
      // the lock here and reading through the global pool would leave the original TOCTOU open.
      // SHARE ROW EXCLUSIVE also serializes concurrent directory applies, avoiding lock-upgrade
      // deadlocks when both later create identities.
      await client.query('LOCK TABLE user_external_identities IN SHARE ROW EXCLUSIVE MODE')
      const {
        scopedExternalIdentityMap,
        scopedUnionIdentityMap,
        scopedOpenIdentityMap,
        ambiguousScopedExternalIdentityKeys,
        ambiguousScopedUnionIdentityKeys,
        ambiguousScopedOpenIdentityKeys,
        emailMap,
        mobileMap,
        ambiguousEmailKeys,
        ambiguousMobileKeys,
      } = await loadMatchMaps(
        Array.from(accountIdMap.values()),
        integration.provider,
        client,
        integration.org_id,
      )

      const existingLinksResult = await client.query(
        `SELECT directory_account_id, local_user_id, link_status, match_strategy
         FROM directory_account_links
         WHERE directory_account_id = ANY($1::uuid[])`,
        [Array.from(accountIdMap.values()).map((account) => account.id)],
      )
      const existingLinks = new Map(
        (existingLinksResult.rows as DirectoryAccountLinkRow[]).map((row) => [row.directory_account_id, row]),
      )

      let linkedCount = 0
      let pendingCount = 0
      let unmatchedCount = 0
      let autoAdmissionCandidateCount = 0
      let autoAdmittedCount = 0
      let autoAdmittedNoEmailCount = 0
      let autoAdmittedWithoutGrantCount = 0
      let autoAdmissionSkippedMissingEmailCount = 0
      let autoAdmissionExcludedCount = 0
      let autoAdmissionFailedCount = 0
      // Accounts pulled in THIS run whose link row carries an administrator's explicit unbind
      // and was therefore left alone. Counted for pulled accounts only, which is the same
      // population `previewDirectorySyncIntegration` walks, so the two keys are comparable
      // (this loop also visits retained-but-departed accounts; preview never sees those).
      let adminUnboundHeldCount = 0
      const linkedUserIdByExternalUserId = new Map<string, string>()
      const strict = isMultiOrgStrict()
      // Strict mode: an enterprise that is not in force brings nobody in. Links that are there stay as they are.
      const admitsPeople = !strict || await isDirectoryAdmitting(client, integration.org_id, [integrationId])
      const inUseNotes = new Map<string, string>()
      for (const account of accountIdMap.values()) {
        const directoryUser = users.get(account.external_user_id)
        const existing = existingLinks.get(account.id)
        let localUserId: string | null = existing?.local_user_id ?? null
        let linkStatus = existing?.link_status ?? 'pending'
        let matchStrategy = existing?.match_strategy ?? null

        const identityMatch = resolveDirectoryIdentityMatch(
          {
            corpId: account.corp_id,
            externalKey: account.external_key,
            unionId: account.union_id,
            openId: account.open_id,
            email: account.email,
            mobile: account.mobile,
          },
          existing,
          {
            scopedExternalIdentityMap,
            scopedUnionIdentityMap,
            scopedOpenIdentityMap,
            ambiguousScopedExternalIdentityKeys,
            ambiguousScopedUnionIdentityKeys,
            ambiguousScopedOpenIdentityKeys,
            emailMap,
            mobileMap,
            ambiguousEmailKeys,
            ambiguousMobileKeys,
          },
        )

        if (identityMatch.matched !== 'already_linked') {
          if (identityMatch.matched === 'admin_unbound') {
            // An administrator explicitly unbound this account: keep the persisted row exactly
            // as it is (the link write below is skipped for this outcome too). This branch must
            // stay explicit — the chain below ends in auto-admission, and an outcome that is
            // not named here would fall through into it.
            localUserId = null
            linkStatus = existing?.link_status ?? 'unmatched'
            matchStrategy = existing?.match_strategy ?? null
            if (directoryUser) adminUnboundHeldCount += 1
          } else if (identityMatch.matched === 'external_identity') {
            localUserId = admitsPeople ? identityMatch.localUserId : null
            linkStatus = admitsPeople ? 'linked' : 'unmatched'
            matchStrategy = admitsPeople ? 'external_identity' : 'none'
          } else if (identityMatch.matched === 'email') {
            localUserId = identityMatch.localUserId
            linkStatus = 'pending'
            matchStrategy = 'email'
          } else if (identityMatch.matched === 'mobile') {
            localUserId = identityMatch.localUserId
            linkStatus = 'pending'
            matchStrategy = 'mobile'
          } else if (identityMatch.matched === 'ambiguous') {
            localUserId = null
            linkStatus = 'unmatched'
            matchStrategy = 'none'
          } else if (identityMatch.matched === 'none') {
            const autoAdmission = evaluateDirectoryAutoAdmissionEligibility({
              admissionMode: config.admissionMode,
              admissionDepartmentIds: config.admissionDepartmentIds,
              excludeDepartmentIds: config.excludeDepartmentIds,
              userDepartmentIds: directoryUser?.departmentIds ?? [],
              departments,
              email: account.email,
            })
            if (autoAdmission.inScope) autoAdmissionCandidateCount += 1
            if (autoAdmission.excluded) autoAdmissionExcludedCount += 1

            if (autoAdmission.inScope && directoryUser) {
              try {
                if (!admitsPeople) throw new DirectoryConflictError(DIRECTORY_NOT_ADMITTING)
                const cleanName = sanitizeDirectoryAdmissionName(account.name)
                const cleanEmail = account.email ? sanitizeDirectoryAdmissionEmail(account.email) : null
                const generatedUsername = cleanEmail
                  ? null
                  : buildDirectoryAutoAdmissionUsername({
                      id: account.id,
                      external_user_id: account.external_user_id,
                      union_id: account.union_id,
                      open_id: account.open_id,
                    })
                const cleanMobile = sanitizeDirectoryAdmissionMobile(account.mobile)
                // T1 pending mode: unusable hash, no temp password, no invite/onboarding packet.
                // Default-off path (compatibility mode only) keeps temporary password + invite semantics for activated users.
                const pendingMode = admissionWaitsForActivation()
                let generatedPassword: string | null = null
                let passwordHash: string
                const passwordHashStartedAtMs = Date.now()
                if (pendingMode) {
                  passwordHash = await buildUnusablePasswordHash()
                } else {
                  generatedPassword = generateDirectoryAdmissionTemporaryPassword()
                  passwordHash = await bcrypt.hash(generatedPassword, getBcryptSaltRounds())
                }
                bcryptMsInTransaction += Date.now() - passwordHashStartedAtMs
                // DT-HARDEN-02: mirror assertDirectoryAccountCanEnableDingTalkGrant's
                // condition instead of hardcoding grant=true. A corp-scoped account
                // (corp_id set) without an openId cannot use DingTalk login and would
                // make the downstream bind throw — previously that threw AFTER the
                // users row was inserted (swallowed catch → committed orphan). Now such
                // an account is admitted with the grant OFF (directory binding still
                // happens), and the assertion is enforced before INSERT (see
                // createDirectoryAdmittedUserInTransaction) so no orphan can be created.
                // The predicate and the pre-INSERT assertion read the SAME object. Its
                // linked_identity_open_id is null by construction: this branch is only reached
                // on `matched: 'none'`, i.e. no identity with this corp+unionId exists under the
                // LOCK TABLE above, so the linked-openId source cannot hold a value here. (The
                // bind's own re-check loads it from the DB; the predicate only widens with it,
                // so that re-check can never reject what this one accepted.)
                const admissionAccount: DirectoryBindingTargetAccountRow = {
                  id: account.id,
                  integration_id: integrationId,
                  provider: integration.provider,
                  corp_id: account.corp_id,
                  external_user_id: account.external_user_id,
                  union_id: account.union_id,
                  open_id: account.open_id,
                  linked_identity_open_id: null,
                  external_key: account.external_key,
                  name: account.name,
                  email: account.email,
                  mobile: account.mobile,
                  is_active: account.is_active,
                }
                const canGrantDingTalkLogin = pendingMode
                  ? false
                  : resolveDirectoryAutoAdmissionCanGrantDingTalkLogin(admissionAccount)
                const created = await createDirectoryAdmittedUserInTransaction(client, {
                  account: admissionAccount,
                  adminUserId: triggeredBy,
                  name: cleanName,
                  email: cleanEmail,
                  username: generatedUsername,
                  mobile: cleanMobile,
                  passwordHash,
                  mustChangePassword: !pendingMode,
                  enableDingTalkGrant: canGrantDingTalkLogin,
                })
                if (!pendingMode) {
                  let inviteToken: string | null = null
                  if (cleanEmail) {
                    inviteToken = issueInviteToken({
                      userId: created.userId,
                      email: cleanEmail,
                      presetId: null,
                    })
                    autoAdmissionInvites.push({
                      userId: created.userId,
                      email: cleanEmail,
                      inviteToken,
                    })
                  } else if (generatedPassword) {
                    autoAdmittedNoEmailCount += 1
                    autoAdmissionOnboardingPackets.push({
                      userId: created.userId,
                      name: cleanName,
                      email: cleanEmail,
                      username: generatedUsername,
                      mobile: cleanMobile,
                      temporaryPassword: generatedPassword,
                      onboarding: buildOnboardingPacket({
                        email: cleanEmail,
                        accountLabel: resolveDirectoryAdmissionAccountLabel({
                          email: cleanEmail,
                          username: generatedUsername,
                          mobile: cleanMobile,
                          userId: created.userId,
                        }),
                        temporaryPassword: generatedPassword,
                        preset: null,
                        inviteToken,
                      }),
                    })
                  }
                }
                localUserId = created.userId
                newlyAdmittedUserIds.add(created.userId)
                newlyAdmittedUserSnapshots.set(created.userId, {
                  isActive: created.isActive,
                  role: created.role,
                  activationStatus: created.activationStatus,
                  deletedAt: null,
                  purgedAt: null,
                })
                if (
                  existing?.local_user_id
                  && existing.local_user_id !== created.userId
                ) {
                  alreadySupersededUserIds.add(existing.local_user_id)
                }
                linkStatus = 'linked'
                matchStrategy = 'auto_admit'
                autoAdmittedCount += 1
                if (!canGrantDingTalkLogin) autoAdmittedWithoutGrantCount += 1
                if (cleanEmail) emailMap.set(cleanEmail.toLowerCase(), created.userId)
                if (cleanMobile) mobileMap.set(cleanMobile, created.userId)
                if (cleanEmail) ambiguousEmailKeys.delete(cleanEmail.toLowerCase())
                if (cleanMobile) ambiguousMobileKeys.delete(cleanMobile)
                const scopedExternalIdentityKey = buildScopedIdentityKey(account.corp_id, account.external_key)
                addScopedIdentityCandidate(
                  scopedExternalIdentityMap,
                  ambiguousScopedExternalIdentityKeys,
                  scopedExternalIdentityKey,
                  created.userId,
                )
                const scopedOpenIdentityKey = buildScopedIdentityKey(account.corp_id, account.open_id)
                addScopedIdentityCandidate(
                  scopedOpenIdentityMap,
                  ambiguousScopedOpenIdentityKeys,
                  scopedOpenIdentityKey,
                  created.userId,
                )
                const scopedUnionIdentityKey = buildScopedIdentityKey(account.corp_id, account.union_id)
                addScopedIdentityCandidate(
                  scopedUnionIdentityMap,
                  ambiguousScopedUnionIdentityKeys,
                  scopedUnionIdentityKey,
                  created.userId,
                )
              } catch (error) {
                // A local user the run did not declare is not a failed admission: the whole
                // transaction stops and the run is planned again.
                if (error instanceof UserAccessUndeclaredError) throw error
                autoAdmissionFailedCount += 1
                logger.warn(`Failed to auto-admit DingTalk directory account ${account.id}: ${readErrorMessage(error, 'unknown error')}`)
                const note = strict ? inUseNoteOf(error) : undefined
                if (note) inUseNotes.set(account.id, note)
                localUserId = null
                linkStatus = 'unmatched'
                matchStrategy = 'none'
              }
            } else {
              if (autoAdmission.missingEmail) autoAdmissionSkippedMissingEmailCount += 1
              localUserId = null
              linkStatus = 'unmatched'
              matchStrategy = 'none'
            }
          } else {
            // Exhaustiveness: a new cascade outcome must be handled above by name; it must never
            // reach auto-admission by falling through.
            const unhandled: never = identityMatch
            throw new Error(`Unhandled directory identity match outcome: ${JSON.stringify(unhandled)}`)
          }
        }

        // MO-A3a: a person of another organization takes nothing from this connection: no new link, membership,
        // projected group, default role or admission, only a review row; the run carries on. A link already there is
        // left as it is.
        const belongsElsewhere = linkStatus === 'linked' && localUserId !== null
          && !newlyAdmittedUserIds.has(localUserId)
          && await isHomeOrgElsewhere(client, { userId: localUserId, orgId: integration.org_id })
        if (belongsElsewhere) {
          if (account.is_active) {
            await client.query(
              `INSERT INTO directory_home_org_reviews AS review (integration_id, account_id, user_id, org_id, last_run_id)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (integration_id, account_id) DO UPDATE SET
                 user_id = excluded.user_id, org_id = excluded.org_id, last_run_id = excluded.last_run_id, seen_at = now()`,
              [integrationId, account.id, localUserId, integration.org_id, runId],
            )
          }
          if (existing?.link_status !== 'linked' || existing.local_user_id !== localUserId) {
            if (strict && account.is_active) inUseNotes.set(account.id, IDENTITY_IN_USE_NOTE)
            localUserId = null
            linkStatus = 'unmatched'
            matchStrategy = 'none'
          }
        }

        if (linkStatus === 'linked') linkedCount += 1
        else if (linkStatus === 'pending') pendingCount += 1
        else unmatchedCount += 1

        if (linkStatus === 'linked' && localUserId && directoryUser && !belongsElsewhere) {
          // MO-A3a: once enforced, a pending account is given no projected group, role or admission. Its home is
          // decided at activation, and what it already held could not be traced to an organization by then; it gets
          // them from the first run after it is activated.
          const awaitingActivation = (newlyAdmittedUserSnapshots.get(localUserId)
            ?? syncAccess.lockedUsers.get(localUserId))?.activationStatus === 'pending_activation'
          if (!awaitingActivation || !(await isSingleHomeEnforced(client))) {
            linkedUserIdByExternalUserId.set(account.external_user_id, localUserId)
          }
        }

        if (
          localUserId
          && !newlyAdmittedUserIds.has(localUserId)
          && !syncAccess.lockedUserIds.has(localUserId)
        ) {
          throw new DirectoryConflictError(
            'Directory sync resolved a local user after the mutex inventory; retry the run',
          )
        }
        // The local account this sync may act on: the row locked by the mutex inventory, or the
        // creation snapshot of a user admitted in this transaction. Evaluated once per account
        // and reused by the entering-side evidence rule below and the membership write.
        const localUser: DirectorySyncLocalAccountSnapshot | undefined = localUserId
          ? (newlyAdmittedUserSnapshots.get(localUserId) ?? syncAccess.lockedUsers.get(localUserId))
          : undefined
        const localAccountDenial = localUser ? evaluateDirectorySyncLocalAccountGate(localUser) : null
        const localAccountPassesGate = localUser !== undefined && localAccountDenial === null

        const priorLinkedUserId =
          existing?.link_status === 'linked' ? existing.local_user_id : null
        const nextLinkedUserId = linkStatus === 'linked' ? localUserId : null
        if (
          priorLinkedUserId !== nextLinkedUserId
          || existing?.link_status !== linkStatus
        ) {
          if (priorLinkedUserId) changedAccessGraphUserIds.add(priorLinkedUserId)
          // Entering side: a link that now points at a local account counts as an access-graph
          // change (and supersedes that user's applied deprovision evidence) only when the local
          // account itself passes the shared authentication gate. A link confirmed for an
          // inactive, recycled or pending account changes no access, so it keeps its evidence
          // and its access generation. The leaving side above is unchanged.
          if (
            nextLinkedUserId
            && !newlyAdmittedUserIds.has(nextLinkedUserId)
            && localAccountPassesGate
          ) {
            changedAccessGraphUserIds.add(nextLinkedUserId)
          }
        }

        // W4-PRE-1b item A: an `external_identity` re-match confirms a PRE-EXISTING user against
        // this account without going through `applyDirectoryAccountBindInTransaction` (that
        // helper only runs for the manual-bind / admit call sites) — this is the "auto-match"
        // writer named in the owner's #4522 review comment. Gated on the ACTUAL outcome
        // (`linkStatus === 'linked' && localUserId`), not on `matchStrategy`, so it also covers
        // `auto_admit` (already-active via `createDirectoryAdmittedUserInTransaction`'s own call
        // into that helper — this second upsert is then an idempotent no-op, not a double-write)
        // without hand-maintaining a strategy allowlist. `pending` email/mobile candidate matches
        // are correctly excluded: they never held an ACTIVE membership through this account (item
        // A activates membership only for `linked`), so no upsert is due until a human confirms.
        //
        // Post-#4526-review fix: additionally gated on `account.is_active` (the account's state
        // AS OF THIS SYNC — the DT-OPS-01 sweep above already ran, so this reflects the sweep's
        // result within the same transaction, not a stale pre-sweep value). Without this, an
        // account that DEPARTED the directory long ago but is still walked every sync (this loop
        // iterates ALL accounts for the integration, not just this run's batch) short-circuits to
        // `already_linked` (`resolveDirectoryIdentityMatch` returns early on an existing `linked`
        // row without inspecting `directory_accounts.is_active`) and would otherwise silently
        // resurrect a deliberately-unbound `user_orgs` row to ACTIVE on every subsequent resync —
        // reopening the exact stale-access half of the owner's original P1 finding via this line's
        // OWN new write point (review finding, #4526). A currently-inactive account never confirms
        // membership through this writer; only a live account does.
        const preservesOpenRehireEvidence =
          syncAccess.openRehireAccountIds.has(account.id)
          && existing?.link_status === 'linked'
          && existing.local_user_id === localUserId
          && linkStatus === 'linked'
        //
        // Local-account gate (directory-sync-membership-gate.ts): on top of the link, account
        // and open-rehire conditions above, the membership is confirmed only for a local account
        // that passes the shared user authentication gate. An external directory member who is
        // locally inactive, in the recycle bin, role-disabled or pending activation does not
        // receive an active membership from sync; activation and restore are their own flows.
        // A user created in pending-activation mode in this transaction is declined here for
        // the same reason (its creation snapshot is pending), matching the admission helper.
        const membershipDecision = resolveDirectorySyncMembershipWrite({
          linkStatus,
          localUserId,
          accountActive: account.is_active,
          preservesOpenRehireEvidence,
          localUser,
        })
        if (membershipDecision.write && localUserId && !belongsElsewhere && admitsPeople) {
          const membershipChanged = await upsertActiveUserOrgMembership(client, {
            userId: localUserId,
            orgId: integration.org_id,
          })
          if (membershipChanged && !newlyAdmittedUserIds.has(localUserId)) {
            changedAccessGraphUserIds.add(localUserId)
          }
        } else if (membershipDecision.write === false && membershipDecision.reason === 'local_account_gate') {
          membershipWritesSkippedLocalAccountGateCount += 1
        }

        // A row an administrator explicitly unbound is not written at all (every column,
        // `updated_at` included, stays as the unbind left it). For every other row the write
        // is conditional on the row's LATEST committed version not carrying that intent: the
        // link rows were read above without row locks, and an unbind of an account this run
        // did not pull (and that has no local user to serialize on) can commit in between.
        // `ON CONFLICT ... DO UPDATE ... WHERE` is evaluated after the conflicting row is
        // locked, against its current version, so such an unbind is honoured without the
        // sync taking link-row locks before it writes.
        if (identityMatch.matched !== 'admin_unbound') {
          await client.query(
            `INSERT INTO directory_account_links (
               directory_account_id, local_user_id, link_status, match_strategy, created_at, updated_at
             )
             VALUES ($1, $2, $3, $4, NOW(), NOW())
             ON CONFLICT (directory_account_id)
             DO UPDATE SET
               local_user_id = EXCLUDED.local_user_id,
               link_status = EXCLUDED.link_status,
               match_strategy = EXCLUDED.match_strategy,
               updated_at = NOW()
             WHERE ${DIRECTORY_LINK_NOT_ADMIN_UNBOUND_SQL}`,
            [account.id, localUserId, linkStatus, matchStrategy],
          )
        }
      }
      if (strict) {
        // The notes of this run; one of an earlier run goes once its reason has passed.
        await client.query(
          `UPDATE directory_account_links SET review_note = found.note
             FROM directory_accounts account
             LEFT JOIN unnest($2::uuid[], $3::text[]) AS found(account_id, note) ON found.account_id = account.id
            WHERE account.integration_id = $1
              AND directory_account_links.directory_account_id = account.id
              AND directory_account_links.review_note IS DISTINCT FROM found.note
              AND (found.note IS NOT NULL OR directory_account_links.review_note = ANY($4::text[]))
              AND ${DIRECTORY_LINK_NOT_ADMIN_UNBOUND_SQL}`,
          [integrationId, [...inUseNotes.keys()], [...inUseNotes.values()], [...IN_USE_NOTES]],
        )
      }

      for (const userId of alreadySupersededUserIds) {
        changedAccessGraphUserIds.delete(userId)
      }
      for (const userId of newlyAdmittedUserIds) {
        changedAccessGraphUserIds.delete(userId)
      }
      if (changedAccessGraphUserIds.size > 0) {
        await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
          userIds: Array.from(changedAccessGraphUserIds),
          actorId: triggeredBy,
          reason: 'directory synchronization changed account or binding state',
        })
      }

      const memberGroupPlans = buildDirectoryProjectedMemberGroupPlans({
        integrationId,
        integrationName: integration.name,
        memberGroupSyncMode: config.memberGroupSyncMode,
        memberGroupDepartmentIds: config.memberGroupDepartmentIds,
        departments,
        departmentPathMap,
        userDepartmentIdsByExternalUserId: new Map(
          Array.from(users.values()).map((user) => [user.userId, user.departmentIds]),
        ),
        linkedUserIdByExternalUserId,
      })
      if (isMultiOrgStrict() && memberGroupPlans.length) {
        // A directory link can survive a disabled local account or an inactive membership.
        const active = new Set(await filterActiveMembers(
          (sql, params) => client.query(sql, params), integration.org_id,
          [...new Set(memberGroupPlans.flatMap(plan => plan.memberUserIds))],
        ))
        for (const plan of memberGroupPlans) plan.memberUserIds = plan.memberUserIds.filter(id => active.has(id))
      }
      const memberGroupProjection = await syncProjectedDepartmentMemberGroupsInTransaction(
        client,
        memberGroupPlans,
        {
          orgId: integration.org_id,
          defaultRoleIds: config.memberGroupDefaultRoleIds,
          defaultNamespaces: config.memberGroupDefaultNamespaces,
          heldUserIds: new Set([...syncAccess.lockedUserIds, ...newlyAdmittedUserIds]),
        },
        triggeredBy,
        new Set(Array.from(blockedUserIds).flatMap((id) => {
          const prior = syncAccess.priorAccessByExternalUserId.get(id)
          return prior?.link_status === 'linked' && prior.local_user_id ? [prior.local_user_id] : []
        })),
      )
      for (const userId of memberGroupProjection.governedUserIds) {
        const normalizedUserId = normalizeText(userId)
        if (normalizedUserId) governedUserIds.add(normalizedUserId)
      }

      // MO-A3a: a review row this run did not write again is settled (the person is no longer skipped).
      await client.query(
        `DELETE FROM directory_home_org_reviews WHERE integration_id = $1 AND last_run_id <> $2`,
        [integrationId, runId],
      )

      // DT-OPS-01: run after the link loop so the linked/unmatched state is final.
      // Default-off: this only counts what it WOULD do unless explicitly enabled.
      deprovisionOutcome = await applyDirectoryDeprovisionPolicies(client, {
        integrationId,
        runId,
        triggeredBy,
        deactivatedAccountIds,
        // The circuit breaker's input: how many accounts DingTalk actually returned. Zero
        // means the fetch is broken, not that the company evacuated.
        syncedAccountCount: users.size,
        integrationDefaultPolicy: integration.default_deprovision_policy,
        enabled: directoryDeprovisionEnabled,
      })

      // R5: per-run manager-binding snapshot. The live GET /manager-coverage endpoint
      // (#3914) answers "what is coverage NOW"; persisting the same numbers here answers
      // "what did THIS run leave it at", so admins can see the trend across runs. Runs
      // through the transaction client on purpose: it must see this run's (uncommitted)
      // final link state, and `getDirectoryManagerBindingCoverage`'s queryFn is injectable
      // for exactly this. Placed after the link loop, member-group projection and
      // deprovision so it is the end-of-run snapshot.
      const managerBindingCoverage = await getDirectoryManagerBindingCoverage(
        integrationId,
        (sql, params) => client.query(sql, params),
      )

      // §7.7: snapshot the apply-transaction window BEFORE the stats literal (whose `durationMs`
      // reads the clock first) so the per-phase values can never add up past `durationMs`.
      const applyTransactionMs = Date.now() - applyTransactionStartedAtMs
      const stats = {
        departmentsSynced: departments.size,
        accountsSynced: accountsCreatedCount + accountsUpdatedCount,
        ...(blockedUserIds.size > 0 ? {
          ownershipConflictCount: blockedUserIds.size - ownershipRetainedCount,
        } : {}),
        ...(ownershipRetainedCount > 0 ? { ownershipRetainedCount } : {}),
        // §7.7 sync-performance telemetry — external directory-pull call counts for THIS run.
        // `externalUserDetailCalls` is the N+1: compare it against `accountsSynced` (≈ equal
        // means one `user/get` per account). Makes the eventual `user/list` staging fix
        // provable via before/after on this number. Additive; all pre-existing keys kept.
        ...summarizeDirectorySyncApiCalls(apiCallCounters),
        // R5 per-run change summary — all additive; every pre-existing key above/below is kept.
        departmentsCreatedCount,
        departmentsUpdatedCount,
        departmentsDeactivatedCount,
        accountsCreatedCount,
        accountsUpdatedCount,
        accountsDeactivatedCount: deactivatedAccountIds.length,
        managerCount: managerBindingCoverage.managerCount,
        linkedManagerCount: managerBindingCoverage.linkedManagerCount,
        managerCoverage: managerBindingCoverage.coverage,
        durationMs: Date.now() - runStartedAtMs,
        // §7.7 per-phase timing — additive; every pre-existing key is kept. `fetchDurationMs`:
        // the two provider pulls (departments + users) only. `applyTransactionMs`: from the apply
        // transaction's first line to THIS serialization point — the completion UPDATEs and the
        // COMMIT that follow cannot be included in a value written inside the transaction.
        // `bcryptMsInTransaction`: wall-clock spent hashing admission passwords inside that
        // window (0 unless auto-admission candidates were hashed this run).
        fetchDurationMs,
        applyTransactionMs,
        bcryptMsInTransaction,
        // §7.7 transport retries observed during the pull, by failure reason (all 0 on a clean run).
        ...summarizeDirectoryPullRetries(pullRetryCounters),
        deprovisionApplied: deprovisionOutcome.applied,
        // W4-PRE-1d (owner P2 item 1/3): org-membership candidates — the circuit breaker's own
        // input. See `DirectoryDeprovisionOutcome.candidateCount`'s doc-comment.
        deprovisionCandidateCount: deprovisionOutcome.candidateCount,
        deprovisionManualReviewCount: deprovisionOutcome.manualReviewCount,
        // W4-PRE-1d (owner P2 item 2, two-candidate-set observability): the GLOBAL candidate
        // count — non-manual_review org-membership candidates who ALSO have no other active
        // binding anywhere, i.e. eligible for the grant/platform-user actions below.
        deprovisionGlobalCandidateCount: deprovisionOutcome.globalCandidateCount,
        deprovisionGrantsDisabledCount: deprovisionOutcome.grantsDisabledCount,
        deprovisionUsersDeactivatedCount: deprovisionOutcome.usersDeactivatedCount,
        // W4-PRE-1c (owner 裁决②, review-finding observability gap): the new user_orgs
        // consequence, surfaced on its own so an operator does not have to infer it from
        // `deprovisionGrantsDisabledCount`. See `membershipDeactivationAttemptedCount`'s own
        // doc-comment for what "attempted" does and does not mean.
        deprovisionMembershipDeactivationAttemptedCount: deprovisionOutcome.membershipDeactivationAttemptedCount,
        ...(deprovisionOutcome.strictDeprovisionCandidateCount > 0
          ? { deprovisionStrictCandidateCount: deprovisionOutcome.strictDeprovisionCandidateCount }
          : {}),
        deprovisionAbortedReason: deprovisionOutcome.abortedReason,
        // Identities, not just a number: an operator deciding whether to flip
        // DIRECTORY_DEPROVISION_ENABLED needs to see WHO would lose access, and there is no
        // reactivation path if they guess wrong. Capped so a pathological run cannot bloat
        // the stats JSONB.
        deprovisionAffected: deprovisionOutcome.affected.slice(0, 100),
        deprovisionAffectedTruncated: deprovisionOutcome.affected.length > 100,
        // W4-PRE-1c item B (owner 裁决②): manual_review candidates never appear in
        // `deprovisionAffected` above (nothing was written for them) — this is the minimal
        // read-only exposure of WHO is pending manual confirmation, org/membership-scoped,
        // on this same existing queryable surface (`GET /integrations/:integrationId/runs`).
        // No new table, no new endpoint, no new UI. Values-free: ids only.
        //
        // Scope, read carefully (review finding — this is a per-run snapshot, not a queue):
        // this array is written ONCE, into THIS run's `directory_sync_runs.stats` row, and
        // reflects only the accounts THIS run's own sweep transitioned to inactive AND
        // resolved to `manual_review` (see `deactivatedAccountIds`'s own "this run's
        // transitions, not the lifetime backlog" contract above). A person who is still
        // pending confirmation after this run does NOT reappear here on the NEXT run (their
        // `directory_accounts.is_active` is already `false`, so they no longer satisfy the
        // sweep's `AND is_active = true` transition filter). There is no aggregate "who is
        // currently still pending" view and no confirm/resolve marker anywhere in this repo
        // — an operator must enumerate PAST runs' `stats` blobs to find unresolved
        // manual_review candidates. Acceptable as a minimal read-only exposure per the
        // owner's "暴露待人工确认状态" bar, but flagged: this is a one-shot audit trail entry,
        // not a live pending-queue.
        deprovisionManualReviewPending: deprovisionOutcome.manualReviewPending.slice(0, 100),
        deprovisionManualReviewPendingTruncated: deprovisionOutcome.manualReviewPending.length > 100,
        linkedCount,
        pendingCount,
        unmatchedCount,
        autoAdmissionCandidateCount,
        autoAdmittedCount,
        autoAdmittedNoEmailCount,
        autoAdmittedWithoutGrantCount,
        autoAdmissionSkippedMissingEmailCount,
        autoAdmissionExcludedCount,
        autoAdmissionFailedCount,
        adminUnboundHeldCount,
        // Additive: membership confirmations the local-account gate declined this run (see the
        // write site in the link loop). Counts existing users that fail the shared
        // authentication gate and users created in pending-activation mode.
        membershipWritesSkippedLocalAccountGateCount,
        memberGroupsCreatedCount: memberGroupProjection.memberGroupsCreatedCount,
        memberGroupsSyncedCount: memberGroupProjection.memberGroupsSyncedCount,
        memberGroupMembershipsUpdatedCount: memberGroupProjection.memberGroupMembershipsUpdatedCount,
        memberGroupGovernedUserCount: memberGroupProjection.memberGroupGovernedUserCount,
        memberGroupDefaultRoleAssignmentsCount: memberGroupProjection.memberGroupDefaultRoleAssignmentsCount,
        ...(memberGroupProjection.memberGroupDefaultRolesSkippedCount > 0
          ? { memberGroupDefaultRolesSkippedCount: memberGroupProjection.memberGroupDefaultRolesSkippedCount }
          : {}),
        memberGroupDefaultNamespaceAdmissionsCount: memberGroupProjection.memberGroupDefaultNamespaceAdmissionsCount,
        ...directoryDiagnosticStats,
      }

      await client.query(
        `UPDATE directory_integrations
         SET last_sync_at = NOW(),
             last_success_at = NOW(),
             last_error = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [integrationId],
      )
      // The lease may have been reclaimed while this run was alive-but-silent (starved
      // heartbeat). Completing unconditionally would resurrect the reclaimed row AND
      // commit an apply that races the new claimant's — so the guard is on status, and
      // a miss aborts the whole transaction.
      const completion = await client.query(
        `UPDATE directory_sync_runs
         SET status = 'completed',
             finished_at = NOW(),
             stats = $2::jsonb,
             updated_at = NOW()
         WHERE id = $1
           AND status = 'running'
         RETURNING id`,
        [runId, JSON.stringify(stats)],
      )
      if (completion.rows.length === 0) {
        throw new DirectorySyncLeaseLostError(runId)
      }
    })))
    directoryApplyCommitted = true

    // F4-E — consume the exact durable `user_changed` effects immediately after the directory
    // transaction commits. No later post-commit sibling may strand these signals. The dispatcher
    // isolates per-user failures; this guard also covers module/bootstrap failures. Counts are
    // values-free and give operators a bounded manual-recovery signal.
    if (deprovisionOutcome?.applied && deprovisionOutcome.affected.length > 0) {
      try {
        const { dispatchApprovalDepartureTransfersForRun } = await import(
          '../approvals/approval-departure-transfer-dispatch'
        )
        const dispatchResult = await dispatchApprovalDepartureTransfersForRun({
          runId,
          integrationId,
          managerContexts: approvalDepartureManagerContexts,
        })
        if (
          dispatchResult.failedCount > 0
          || dispatchResult.unresolvedContextCount > 0
          || dispatchResult.signalCount !== deprovisionOutcome.usersDeactivatedCount
        ) {
          logger.warn('Approval departure dispatch completed with unresolved work', {
            signalCount: dispatchResult.signalCount,
            expectedSignalCount: deprovisionOutcome.usersDeactivatedCount,
            failedCount: dispatchResult.failedCount,
            unresolvedContextCount: dispatchResult.unresolvedContextCount,
          })
        }
      } catch (_error) {
        logger.warn(
          'Approval departure dispatch failed after directory commit; manual recovery required',
          { reason: 'departure_dispatch_failed' },
        )
      }
    }

    for (const invite of autoAdmissionInvites) {
      try {
        await recordInvite({
          userId: invite.userId,
          email: invite.email,
          presetId: null,
          productMode: 'platform',
          roleId: null,
          invitedBy: triggeredBy,
          inviteToken: invite.inviteToken,
          orgId: integration.org_id,
        })
      } catch (_error) {
        logger.warn(
          'Directory auto-admission invite ledger failed after directory commit',
          { reason: 'invite_ledger_failed' },
        )
      }
    }

    // DT-OPS-01: audit offboarding AFTER the transaction commits, alongside the isolated invite
    // ledger, and only for effects that actually happened. A revoked grant or a
    // deactivated user must leave a trail — this is the access-closure record.
    if (deprovisionOutcome?.applied && deprovisionOutcome.affected.length > 0) {
      // Imported lazily on purpose. The audit stack binds a repository to the shared pg
      // pool when it loads, and directory-sync is imported by unit suites that mock
      // `db/pg` down to { query, transaction } — an eager import made them fail at module
      // load. That is a module-graph coupling, not a behavioural one, and the lazy form is
      // also the honest one: the audit stack is only needed once an offboarding took effect.
      const { auditLog } = await import('../audit/audit')

      for (const affected of deprovisionOutcome.affected) {
        // No try/catch: `auditLog` catches internally and never rejects (audit/audit.ts:22-40),
        // so a wrapper here would be dead code pretending to be a safety net. A lost audit
        // write surfaces as that module's own `warn`, which is the honest state of affairs.
        // The durable record of *who* triggered this lives in `meta.triggeredBy`, because
        // `audit.user_id` is numeric and our `users.id` is TEXT — an upstream limitation,
        // recorded here rather than papered over.
        await auditLog({
          // Also run by the scheduler, without a session.
          orgId: integration.org_id,
          actorId: triggeredBy,
          actorType: triggeredBy.startsWith('system:') ? 'system' : 'user',
          action: 'deprovision',
          resourceType: 'directory-account-link',
          resourceId: affected.directoryAccountId,
          meta: {
            integrationId,
            directoryAccountId: affected.directoryAccountId,
            localUserId: affected.localUserId,
            policy: affected.policy,
            // W4-PRE-1d (owner P2 item 2): NO LONGER unconditionally true — grant-disable and
            // platform-user deactivation only actually ran when this person was also globally
            // clear (no other active binding anywhere). A false here truthfully records that
            // this org's membership was (maybe) deactivated but the grant/platform account
            // were left untouched because the person is still active elsewhere.
            grantDisabled: affected.globallyClear,
            userDeactivated: affected.policy === 'mark_inactive' && affected.globallyClear,
            globallyClear: affected.globallyClear,
            // W4-PRE-1d: every entry in `deprovisionOutcome.affected` (this loop's source)
            // attempted the org-membership (user_orgs) deactivation unconditionally when
            // `applied` is true — this is now a SEPARATE gate from `grantDisabled` above (owner
            // P2 item 1 vs item 2 split), see `membershipDeactivationAttemptedCount`'s
            // doc-comment. Attempted, not necessarily flipped (the org-scoped sibling check at
            // write time may have no-op'd it).
            membershipDeactivationAttempted: true,
            triggeredBy,
          },
        })
        // A deactivated or grant-revoked user must not keep cached permissions.
        invalidateUserPerms(affected.localUserId)
      }
    }

    for (const userId of governedUserIds) {
      invalidateUserPerms(userId)
    }

    const [updatedIntegration, updatedRun] = await Promise.all([
      getIntegrationRow(integrationId),
      query<DirectoryRunRow>(
        `SELECT id, integration_id, status, started_at, finished_at, stats, error_message, triggered_by, trigger_source, created_at, updated_at
         FROM directory_sync_runs
         WHERE id = $1`,
        [runId],
      ),
    ])

    if (!updatedIntegration || !updatedRun.rows[0]) {
      throw new Error('Directory sync completed but summary reload failed')
    }

    // B7 Q6 (owner ruling): after a SUCCESSFUL sync commit, reflect remote-department liveness
    // onto this integration's bindings — NARROWED to the integration that just synced. Strictly
    // best-effort BY RULING: the sync above already succeeded and committed, so a sweep failure
    // must never fail (or fail-mark) it — it logs VALUES-FREE BY CONSTRUCTION and the admin sweep
    // endpoint (`POST /api/admin/directory/department-bindings/sweep`) is the retry path.
    try {
      const sweep = await sweepStaleDepartmentBindings(updatedIntegration.org_id, {
        remoteIntegrationId: integrationId,
      })
      if (sweep.staled > 0 || sweep.healed > 0) {
        logger.info(`Department-binding sweep after sync: staled=${sweep.staled} healed=${sweep.healed}`, {
          integrationId,
        })
      }
    } catch (_error) {
      // Values-free BY CONSTRUCTION: fixed message + closed meta only. Never log error.message,
      // error.name, code, stack, relation, SQL, or any adapter-derived text — those are mutable /
      // attacker-or-adapter-controlled and can carry values. Admin sweep endpoint is the retry path.
      logger.warn(
        'Department-binding sweep after successful sync failed (sync unaffected; retry via admin sweep endpoint)',
        { integrationId, reason: 'sweep_failed' },
      )
    }

    return {
      integration: summarizeIntegration(updatedIntegration),
      run: summarizeRun(updatedRun.rows[0]),
      autoAdmissionOnboardingPackets,
    }
  } catch (error) {
    // A freeze that linearized first is a DELIBERATE abort, not an integration failure —
    // the apply already rolled back, so there is nothing to alert on. Take the terminal
    // abort path (see `markSyncAbortedByFreeze`) and re-throw the error UNCHANGED, so the
    // route's deliberate 409 mapping and the scheduler's quiet info-skip are untouched.
    if (error instanceof DirectorySyncFrozenByTransferError) {
      await markSyncAbortedByFreeze(runId, error.transferId)
      throw error
    }
    if (directoryApplyCommitted) {
      logger.warn(
        'Directory sync post-commit processing failed; committed run remains completed',
        { reason: 'post_commit_processing_failed' },
      )
      throw error
    }
    // A run refused for the capacity limit is logged with the line of its refusal, and recorded
    // and alerted with a sentence that names which of the two it was. The caller gets the refusal
    // itself, with its own code.
    const capacityRefusal = describeUserAccessBatchRefusal(error)
    if (capacityRefusal) logger.error(`${capacityRefusal} integrationId=${integrationId} runId=${runId}`)
    const recorded = error instanceof UserAccessBatchCapacityNotConfiguredError
      ? new DirectoryConflictError('Directory sync did not run: the capacity limit of batch runs is not configured')
      : error instanceof UserAccessBatchCapacityExceededError
        ? new DirectoryConflictError('Directory sync did not run: it covers more accounts than one run may change')
        : error
    await markSyncFailure(integrationId, runId, recorded)
    throw error
  } finally {
    clearInterval(heartbeat)
  }
}

/**
 * DT-OPS-02 — what a sync WOULD do, without doing it.
 *
 * Applying a sync is not a reversible act: `auto_for_scoped_departments` creates local
 * users on the spot, and the `last_seen_at` sweep deactivates directory accounts. There
 * was no way to look before leaping — the roadmap's "auto-admission can be safely reviewed
 * before apply".
 *
 * This pulls the DingTalk directory exactly as the sync does (so it consumes the same API
 * quota, and its numbers are the real ones) and then compares against the database
 * WITHOUT WRITING ANYTHING: no run row, no lease, no upsert, no user. `autoAdmissionCandidateCount`
 * walks the exact same `resolveDirectoryIdentityMatch` cascade apply uses (already-linked,
 * external-identity, unique-email, unique-mobile, ambiguous, THEN eligibility) instead of the
 * eligibility check alone, so preview no longer counts accounts that are already linked or
 * would merely be linked (not created).
 *
 * Same-batch duplicates: apply mutates its match maps as it auto-admits users within a
 * single run, so a second brand-new in-scope pulled account that shares an email/mobile/
 * external-identity with one already counted resolves matched:'email'/'mobile'/
 * 'external_identity' against the FIRST account's freshly-created user, not matched:'none'
 * again. Preview mirrors that below with a sentinel userId (`'preview-would-admit'`)
 * written into `identityMatchMaps` right after counting an in-scope candidate, using the
 * same normalizeText/normalizeMobileIdentifier keying `resolveDirectoryIdentityMatch`
 * itself uses — so the next iteration's cascade call sees exactly what apply's would see.
 *
 * Residual known gap (fail-safe, over-counts only): this cannot foresee an apply-side
 * creation FAILURE (e.g. `createDirectoryAdmittedUserInTransaction` throwing mid-run) —
 * apply's catch block skips its map mutation for a failed account, so a later same-batch
 * duplicate would still resolve against it as a candidate on the apply side too, while
 * preview (which cannot know a future apply run will fail) always mutates the maps. Preview
 * and apply only diverge here when apply itself fails partway through a run.
 */

/**
 * Placeholder written into `identityMatchMaps` in place of a real `created.userId` (preview
 * never creates anything). Only ever compared as a map VALUE by `matched-kind` branching —
 * never read back as a real user id or returned in any preview response field. Distinctive on
 * purpose so it is unmistakable in a debugger or log if that invariant is ever violated.
 */
const PREVIEW_ADMIT_SENTINEL_USER_ID = 'preview-would-admit'

export type DirectorySyncPreview = {
  integrationId: string
  integrationName: string
  departmentsSeen: number
  accountsSeen: number
  wouldCreateAccounts: number
  existingOwnerAccountCount?: number
  wouldDeactivateAccounts: number
  /** Deactivations that still hold a linked local user — the offboardings (see DT-OPS-01). */
  wouldDeactivateLinkedAccounts: number
  autoAdmissionMode: DirectoryAdmissionMode
  autoAdmissionCandidateCount: number
  autoAdmissionSkippedMissingEmailCount: number
  autoAdmissionExcludedCount: number
  /**
   * Pulled accounts whose link row carries an administrator's explicit unbind; apply leaves
   * them alone and reports the same key (same definition: pulled accounts only) in run stats.
   */
  adminUnboundHeldCount: number
  sampledOwnedAccounts?: DirectoryPreviewMember[]
  sampledNewAccounts: DirectoryPreviewMember[]
  sampledDeactivations: Array<{ externalUserId: string; name: string; linked: boolean }>
}

type ExistingAccountPreviewRow = {
  external_user_id: string
  name: string
  is_active: boolean
  linked: boolean
  /** NULL for an account without a link row (LEFT JOIN). */
  local_user_id: string | null
  link_status: string | null
  match_strategy: string | null
}

export async function previewDirectorySyncIntegration(integrationId: string): Promise<DirectorySyncPreview> {
  const integration = await getIntegrationRow(integrationId)
  if (!integration) throw new DirectoryNotFoundError('Directory integration not found')

  // DT-OPS-02 / R3: refuse a preview while a real sync holds the lease for this
  // integration. Preview pulls the FULL DingTalk directory (same API quota `syncDirectoryIntegration`
  // consumes — see the doc-comment above) with no lease check at all; running one during an
  // in-flight sync doubles the shared quota consumption the lease exists to bound. This is a
  // READ-ONLY refusal: unlike apply, preview never calls `claimDirectorySyncRun` — it only asks
  // whether a run is currently `running` and, if so, declines before making any outbound call.
  const activeRunId = await findActiveDirectorySyncRunId(integrationId)
  if (activeRunId) throw new DirectorySyncInProgressError(activeRunId)

  if (integration.provider === 'dingtalk') await assertDirectoryConnectionEnabled(integration.id)
  const config = parseIntegrationConfig(integration)
  const adapter = resolveDirectoryAdapter(integration.provider)
  const departments = await adapter.fetchDepartments(config, integration.name)
  const users = await adapter.fetchMembers(config, departments)

  const existingResult = await query<ExistingAccountPreviewRow>(
    `SELECT a.external_user_id,
            a.name,
            a.is_active,
            (l.local_user_id IS NOT NULL AND l.link_status = 'linked') AS linked,
            l.local_user_id,
            l.link_status,
            l.match_strategy
       FROM directory_accounts a
       LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
      WHERE a.integration_id = $1`,
    [integrationId],
  )
  const existingByExternalId = new Map(existingResult.rows.map((row) => [row.external_user_id, row]))

  // Build the same match maps (external-identity / unique-email / unique-mobile / ambiguous)
  // `syncDirectoryIntegration` builds, from synthetic account rows shaped exactly like the
  // ones apply upserts (external_key = unionId||openId||userId, corp_id = integration.corp_id
  // — see apply lines ~2236/2262). `loadMatchMaps` only reads external_key/union_id/open_id/
  // email/mobile off each row, so the synthetic `id` is never consulted.
  const pulledAccountsForMatching = Array.from(users.values()).map((user) => ({
    id: user.userId,
    corp_id: integration.corp_id,
    external_user_id: user.userId,
    union_id: normalizeOptionalText(user.unionId),
    open_id: normalizeOptionalText(user.openId),
    external_key: normalizeText(user.unionId || user.openId || user.userId),
    name: user.name,
    email: normalizeOptionalText(user.email),
    mobile: normalizeOptionalText(user.mobile),
    // Synthetic "as if pulled from the directory right now" row for match-map building only —
    // `loadMatchMaps` never reads `is_active` (only external_key/union_id/open_id/email/mobile),
    // so this is a type-shape fill, not a semantic claim about persisted account state.
    is_active: true,
  }))
  const otherOwners = await findOtherDirectoryAccountOwners({ query }, integration,
    pulledAccountsForMatching.map((account) => account.external_key), false)
  const writableAccounts = pulledAccountsForMatching.filter((account) => !otherOwners.has(account.external_key))
  const existingOwnerAccountCount = pulledAccountsForMatching.length - writableAccounts.length
  const identityMatchMaps = await loadMatchMaps(writableAccounts, integration.provider, undefined, integration.org_id)

  const newMemberSample: DirectoryMemberRecord[] = []
  let wouldCreateAccounts = 0
  let autoAdmissionCandidateCount = 0
  let autoAdmissionSkippedMissingEmailCount = 0
  let autoAdmissionExcludedCount = 0
  let adminUnboundHeldCount = 0

  for (const account of writableAccounts) {
    const user = users.get(account.external_user_id)
    if (!user) continue

    if (!existingByExternalId.has(user.userId)) {
      wouldCreateAccounts += 1
      if (newMemberSample.length < 10) newMemberSample.push(user)
    }

    // Walk the exact cascade apply walks: only an account apply would reach the
    // auto-admission branch for ('none' matched — not already-linked, not identity/email/
    // mobile/ambiguous-matched) can possibly be an auto-admission candidate.
    // Pass the real link row (apply passes `existingLinks.get(account.id)`): the cascade's
    // early outcomes read `local_user_id`, `link_status` AND `match_strategy`, so a synthetic
    // `linked` stand-in would hide an administrator-unbound row from preview. An account
    // without a link row has NULL `link_status` through the LEFT JOIN; apply passes
    // `undefined` for it, so pass `null` here — identical cascade result.
    const existingRow = existingByExternalId.get(user.userId)
    const existingLink = existingRow && existingRow.link_status !== null
      ? {
        local_user_id: existingRow.local_user_id,
        link_status: existingRow.link_status,
        match_strategy: existingRow.match_strategy,
      }
      : null
    const identityMatch = resolveDirectoryIdentityMatch(
      {
        corpId: account.corp_id,
        externalKey: account.external_key,
        unionId: account.union_id,
        openId: account.open_id,
        email: account.email,
        mobile: account.mobile,
      },
      existingLink,
      identityMatchMaps,
    )
    if (identityMatch.matched === 'admin_unbound') adminUnboundHeldCount += 1
    if (identityMatch.matched !== 'none') continue

    const eligibility = evaluateDirectoryAutoAdmissionEligibility({
      admissionMode: config.admissionMode,
      admissionDepartmentIds: config.admissionDepartmentIds,
      excludeDepartmentIds: config.excludeDepartmentIds,
      userDepartmentIds: user.departmentIds,
      departments,
      email: account.email,
    })
    if (eligibility.excluded) autoAdmissionExcludedCount += 1
    // Mirror apply exactly: missingEmail only means "skipped" in the branch apply does NOT
    // create a user (apply creates a user for an in-scope account regardless of missing
    // email — it falls back to a generated username). Counting it whenever `missingEmail`
    // is true (independent of inScope) would over-count vs. apply here too.
    if (eligibility.inScope) {
      autoAdmissionCandidateCount += 1
      // Same-batch duplicate fix: mirror apply's post-admit map mutations (see the
      // `emailMap.set` / `mobileMap.set` / ambiguous-key deletes / identity-map sets right
      // after `createDirectoryAdmittedUserInTransaction` succeeds, above) onto
      // `identityMatchMaps` with a sentinel userId instead of a real one — preview writes
      // nothing, so there is no real created.userId to use, only a placeholder that proves
      // "an account was admitted here" to the next iteration's `resolveDirectoryIdentityMatch`
      // call. Keyed with the SAME normalizeText/normalizeMobileIdentifier helpers
      // `resolveDirectoryIdentityMatch` uses internally (lines ~1129-1130 above), so a later
      // pulled account in this same pull that shares this one's email/mobile/external-identity
      // resolves matched:'email'/'mobile'/'external_identity' against it — exactly as it would
      // resolve against the real user apply creates for this account — instead of independently
      // resolving matched:'none' and being double-counted.
      const emailKey = normalizeText(account.email).toLowerCase()
      const mobileKey = normalizeMobileIdentifier(account.mobile)
      if (emailKey) {
        identityMatchMaps.emailMap.set(emailKey, PREVIEW_ADMIT_SENTINEL_USER_ID)
        identityMatchMaps.ambiguousEmailKeys.delete(emailKey)
      }
      if (mobileKey) {
        identityMatchMaps.mobileMap.set(mobileKey, PREVIEW_ADMIT_SENTINEL_USER_ID)
        identityMatchMaps.ambiguousMobileKeys.delete(mobileKey)
      }
      const scopedExternalIdentityKey = buildScopedIdentityKey(account.corp_id, account.external_key)
      addScopedIdentityCandidate(
        identityMatchMaps.scopedExternalIdentityMap,
        identityMatchMaps.ambiguousScopedExternalIdentityKeys,
        scopedExternalIdentityKey,
        PREVIEW_ADMIT_SENTINEL_USER_ID,
      )
      const scopedOpenIdentityKey = buildScopedIdentityKey(account.corp_id, account.open_id)
      addScopedIdentityCandidate(
        identityMatchMaps.scopedOpenIdentityMap,
        identityMatchMaps.ambiguousScopedOpenIdentityKeys,
        scopedOpenIdentityKey,
        PREVIEW_ADMIT_SENTINEL_USER_ID,
      )
      const scopedUnionIdentityKey = buildScopedIdentityKey(account.corp_id, account.union_id)
      addScopedIdentityCandidate(
        identityMatchMaps.scopedUnionIdentityMap,
        identityMatchMaps.ambiguousScopedUnionIdentityKeys,
        scopedUnionIdentityKey,
        PREVIEW_ADMIT_SENTINEL_USER_ID,
      )
    } else if (eligibility.missingEmail) {
      autoAdmissionSkippedMissingEmailCount += 1
    }
  }

  const sampledDeactivations: DirectorySyncPreview['sampledDeactivations'] = []
  let wouldDeactivateAccounts = 0
  let wouldDeactivateLinkedAccounts = 0

  for (const row of existingResult.rows) {
    // Already inactive rows are not a *change*; only a live account vanishing is.
    if (!row.is_active || users.has(row.external_user_id)) continue
    wouldDeactivateAccounts += 1
    if (row.linked) wouldDeactivateLinkedAccounts += 1
    if (sampledDeactivations.length < 10) {
      sampledDeactivations.push({ externalUserId: row.external_user_id, name: row.name, linked: Boolean(row.linked) })
    }
  }

  // New accounts keep priority in the ten-member preview. Only return an existing owner's
  // upstream details when its directory row and the requested connection share an organization.
  const ownedMemberSample: DirectoryMemberRecord[] = []
  for (const user of users.values()) {
    if (newMemberSample.length + ownedMemberSample.length >= 10) break
    const owner = otherOwners.get(normalizeText(user.unionId || user.openId || user.userId))
    if (owner && !existingByExternalId.has(user.userId)) ownedMemberSample.push(user)
  }
  const memberSample = await previewAddedMembers(integration, [...newMemberSample, ...ownedMemberSample], departments, users)
  return {
    integrationId,
    integrationName: integration.name,
    departmentsSeen: departments.size,
    accountsSeen: users.size,
    ...(existingOwnerAccountCount > 0 ? { existingOwnerAccountCount } : {}),
    wouldCreateAccounts,
    wouldDeactivateAccounts,
    wouldDeactivateLinkedAccounts,
    autoAdmissionMode: config.admissionMode,
    autoAdmissionCandidateCount,
    autoAdmissionSkippedMissingEmailCount,
    autoAdmissionExcludedCount,
    adminUnboundHeldCount,
    sampledNewAccounts: memberSample.slice(0, newMemberSample.length),
    ...(ownedMemberSample.length ? { sampledOwnedAccounts: memberSample.slice(newMemberSample.length) } : {}),
    sampledDeactivations,
  }
}

export async function listDirectorySyncRuns(
  integrationId: string,
  pagination: { limit: number; offset: number },
): Promise<{ items: DirectorySyncRunSummary[]; total: number }> {
  const [totalResult, rowsResult] = await Promise.all([
    query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM directory_sync_runs
       WHERE integration_id = $1`,
      [integrationId],
    ),
    query<DirectoryRunRow>(
      `SELECT id, integration_id, status, started_at, finished_at, stats, error_message, triggered_by, trigger_source, created_at, updated_at
       FROM directory_sync_runs
       WHERE integration_id = $1
       ORDER BY started_at DESC
       LIMIT $2 OFFSET $3`,
      [integrationId, pagination.limit, pagination.offset],
    ),
  ])

  return {
    items: rowsResult.rows.map(summarizeRun),
    total: Number(totalResult.rows[0]?.total ?? 0),
  }
}

export async function getDirectorySyncRun(
  integrationId: string,
  runId: string,
): Promise<DirectorySyncRunSummary | null> {
  const result = await query<DirectoryRunRow>(
    `SELECT id, integration_id, status, started_at, finished_at, stats, error_message, triggered_by, trigger_source, created_at, updated_at
       FROM directory_sync_runs
      WHERE integration_id = $1
        AND id = $2
      LIMIT 1`,
    [integrationId, runId],
  )
  return result.rows[0] ? summarizeRun(result.rows[0]) : null
}

export async function listDirectorySyncAlerts(
  integrationId: string,
  pagination: { limit: number; offset: number },
  filter: DirectorySyncAlertFilter = 'all',
): Promise<{
  items: DirectorySyncAlertSummary[]
  total: number
  counts: {
    total: number
    pending: number
    acknowledged: number
  }
}> {
  const normalizedIntegrationId = normalizeText(integrationId)
  if (!normalizedIntegrationId) throw new DirectoryValidationError('integrationId is required')

  const normalizedFilter: DirectorySyncAlertFilter = filter === 'pending' || filter === 'acknowledged' ? filter : 'all'
  const whereClauses: string[] = ['integration_id = $1']
  const params: unknown[] = [normalizedIntegrationId]
  if (normalizedFilter === 'pending') whereClauses.push('acknowledged_at IS NULL')
  if (normalizedFilter === 'acknowledged') whereClauses.push('acknowledged_at IS NOT NULL')

  const whereSql = whereClauses.join(' AND ')
  const [countResult, countsResult, rowsResult] = await Promise.all([
    query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM directory_sync_alerts
       WHERE ${whereSql}`,
      params,
    ),
    query<{
      total_count: number
      pending_count: number
      acknowledged_count: number
    }>(
      `SELECT
         COUNT(*)::int AS total_count,
         COUNT(*) FILTER (WHERE acknowledged_at IS NULL)::int AS pending_count,
         COUNT(*) FILTER (WHERE acknowledged_at IS NOT NULL)::int AS acknowledged_count
       FROM directory_sync_alerts
       WHERE integration_id = $1`,
      [normalizedIntegrationId],
    ),
    query<DirectorySyncAlertRow>(
      `SELECT
          id,
          integration_id,
          run_id,
          level,
          code,
          message,
          details,
          sent_to_webhook,
          acknowledged_at,
          acknowledged_by,
          created_at,
          updated_at
       FROM directory_sync_alerts
       WHERE ${whereSql}
       ORDER BY acknowledged_at IS NULL DESC, created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pagination.limit, pagination.offset],
    ),
  ])

  const countsRow = countsResult.rows[0]
  return {
    items: rowsResult.rows.map(summarizeAlert),
    total: Number(countResult.rows[0]?.total ?? 0),
    counts: {
      total: Number(countsRow?.total_count ?? 0),
      pending: Number(countsRow?.pending_count ?? 0),
      acknowledged: Number(countsRow?.acknowledged_count ?? 0),
    },
  }
}

export async function acknowledgeDirectorySyncAlert(
  alertId: string,
  acknowledgedBy: string,
): Promise<DirectorySyncAlertSummary | null> {
  const normalizedAlertId = normalizeText(alertId)
  const normalizedAcknowledgedBy = normalizeText(acknowledgedBy)
  if (!normalizedAlertId) throw new DirectoryValidationError('alertId is required')
  if (!normalizedAcknowledgedBy) throw new DirectoryValidationError('acknowledgedBy is required')

  const result = await query<DirectorySyncAlertRow>(
    `UPDATE directory_sync_alerts
     SET acknowledged_at = COALESCE(acknowledged_at, NOW()),
         acknowledged_by = COALESCE(acknowledged_by, $2),
         updated_at = NOW()
     WHERE id = $1
     RETURNING
       id,
       integration_id,
       run_id,
       level,
       code,
       message,
       details,
       sent_to_webhook,
       acknowledged_at,
       acknowledged_by,
       created_at,
       updated_at`,
    [normalizedAlertId, normalizedAcknowledgedBy],
  )

  const row = result.rows[0]
  return row ? summarizeAlert(row) : null
}

function readScheduleObservation(
  integration: DirectoryIntegrationRow,
  lastManualRun: DirectoryRunRow | null,
  lastAutomaticRun: DirectoryRunRow | null,
): Pick<DirectorySyncScheduleSnapshot, 'cronValid' | 'nextExpectedRunAt' | 'observationStatus' | 'observationMessage'> {
  if (!integration.sync_enabled) {
    return {
      cronValid: normalizeText(integration.schedule_cron).length > 0,
      nextExpectedRunAt: null,
      observationStatus: 'disabled',
      observationMessage: '自动同步未启用。',
    }
  }

  const cronExpression = normalizeText(integration.schedule_cron)
  if (!cronExpression) {
    return {
      cronValid: false,
      nextExpectedRunAt: null,
      observationStatus: 'missing_cron',
      observationMessage: '已启用自动同步，但尚未配置 cron 表达式。',
    }
  }

  try {
    // Roadmap §7.8: report the next-run estimate in the integration's OWN configured
    // timezone (defaults to 'UTC' — byte-identical to the pre-§7.8 hardcoded literal for
    // every integration that has never set one), so this observation never disagrees with
    // what the scheduler actually runs (`directory-sync-scheduler.ts` resolves the same way).
    const parser = new SimpleCronExpression(cronExpression, resolveDirectoryScheduleTimezone(integration.schedule_timezone))
    const nextRun = parser.next()
    if (lastAutomaticRun) {
      return {
        cronValid: true,
        nextExpectedRunAt: nextRun?.toISOString() ?? null,
        observationStatus: 'auto_observed',
        observationMessage: `已观察到自动触发记录（${lastAutomaticRun.trigger_source}）。`,
      }
    }

    if (lastManualRun) {
      return {
        cronValid: true,
        nextExpectedRunAt: nextRun?.toISOString() ?? null,
        observationStatus: 'manual_only',
        observationMessage: '当前只观察到 manual 触发记录；尚未看到自动执行。',
      }
    }

    return {
      cronValid: true,
      nextExpectedRunAt: nextRun?.toISOString() ?? null,
      observationStatus: 'configured_no_runs',
      observationMessage: '已保存自动同步配置，但尚未看到任何执行记录。',
    }
  } catch {
    return {
      cronValid: false,
      nextExpectedRunAt: null,
      observationStatus: 'invalid_cron',
      observationMessage: 'cron 表达式无效，当前无法推算下次自动同步时间。',
    }
  }
}

export async function getDirectorySyncScheduleSnapshot(
  integrationId: string,
): Promise<DirectorySyncScheduleSnapshot | null> {
  const normalizedIntegrationId = normalizeText(integrationId)
  if (!normalizedIntegrationId) throw new DirectoryValidationError('integrationId is required')

  const integration = await getIntegrationRow(normalizedIntegrationId)
  if (!integration) return null

  const [lastRunResult, lastManualRunResult, lastAutomaticRunResult] = await Promise.all([
    query<DirectoryRunRow>(
      `SELECT id, integration_id, status, started_at, finished_at, stats, error_message, triggered_by, trigger_source, created_at, updated_at
       FROM directory_sync_runs
       WHERE integration_id = $1
       ORDER BY started_at DESC
       LIMIT 1`,
      [normalizedIntegrationId],
    ),
    query<DirectoryRunRow>(
      `SELECT id, integration_id, status, started_at, finished_at, stats, error_message, triggered_by, trigger_source, created_at, updated_at
       FROM directory_sync_runs
       WHERE integration_id = $1 AND trigger_source = 'manual'
       ORDER BY started_at DESC
       LIMIT 1`,
      [normalizedIntegrationId],
    ),
    query<DirectoryRunRow>(
      `SELECT id, integration_id, status, started_at, finished_at, stats, error_message, triggered_by, trigger_source, created_at, updated_at
       FROM directory_sync_runs
       WHERE integration_id = $1 AND trigger_source = 'scheduler'
       ORDER BY started_at DESC
       LIMIT 1`,
      [normalizedIntegrationId],
    ),
  ])

  const lastRun = lastRunResult.rows[0] ?? null
  const lastManualRun = lastManualRunResult.rows[0] ?? null
  const lastAutomaticRun = lastAutomaticRunResult.rows[0] ?? null
  const observation = readScheduleObservation(integration, lastManualRun, lastAutomaticRun)

  return {
    integrationId: normalizedIntegrationId,
    syncEnabled: Boolean(integration.sync_enabled),
    scheduleCron: integration.schedule_cron,
    scheduleTimezone: integration.schedule_timezone,
    cronValid: observation.cronValid,
    nextExpectedRunAt: observation.nextExpectedRunAt,
    lastRun: lastRun ? summarizeRun(lastRun) : null,
    lastManualRun: lastManualRun ? summarizeRun(lastManualRun) : null,
    lastAutomaticRun: lastAutomaticRun ? summarizeRun(lastAutomaticRun) : null,
    observationStatus: observation.observationStatus,
    observationMessage: observation.observationMessage,
  }
}

function buildReviewFilterSql(filter: DirectoryReviewItemFilter): string {
  if (filter === 'inactive_linked') {
    return '(a.is_active = FALSE AND l.local_user_id IS NOT NULL)'
  }
  if (filter === 'missing_identifier') {
    return "(COALESCE(a.union_id, '') = '' AND COALESCE(a.open_id, '') = '')"
  }
  if (filter === 'pending_binding') {
    return "(l.local_user_id IS NULL OR COALESCE(l.link_status, 'pending') <> 'linked')"
  }
  return `(
    (COALESCE(a.union_id, '') = '' AND COALESCE(a.open_id, '') = '')
    OR (a.is_active = FALSE AND l.local_user_id IS NOT NULL)
    OR (l.local_user_id IS NULL OR COALESCE(l.link_status, 'pending') <> 'linked')
  )`
}

export async function listDirectoryReviewItems(
  integrationId: string,
  pagination: { limit: number; offset: number },
  filter: DirectoryReviewItemFilter = 'all',
): Promise<{ items: DirectoryReviewItemSummary[]; total: number }> {
  const normalizedIntegrationId = normalizeText(integrationId)
  if (!normalizedIntegrationId) throw new DirectoryValidationError('integrationId is required')

  const normalizedFilter: DirectoryReviewItemFilter = filter === 'pending_binding' || filter === 'inactive_linked' || filter === 'missing_identifier'
    ? filter
    : 'all'
  const filterSql = buildReviewFilterSql(normalizedFilter)

  const [countResult, rowsResult] = await Promise.all([
    query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM directory_accounts a
       LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
       WHERE a.integration_id = $1 AND ${filterSql}`,
      [normalizedIntegrationId],
    ),
    query<DirectoryReviewItemRow>(
      `SELECT
          a.integration_id,
          a.provider,
          a.corp_id,
          a.id AS directory_account_id,
          a.external_user_id,
          a.union_id,
          a.open_id,
          ${buildDirectoryAccountLinkedIdentityOpenIdSql('a')} AS linked_identity_open_id,
          a.external_key,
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
          u.id AS local_user_id,
          u.email AS local_user_email,
          u.username AS local_user_username,
          u.name AS local_user_name,
          COALESCE(array_remove(array_agg(DISTINCT d.full_path), NULL), ARRAY[]::text[]) AS department_paths,
          CASE
            WHEN COALESCE(a.union_id, '') = '' AND COALESCE(a.open_id, '') = '' THEN 'missing_identifier'
            WHEN a.is_active = FALSE AND u.id IS NOT NULL THEN 'inactive_linked'
            ELSE 'pending_binding'
          END AS review_kind,
          CASE
            WHEN COALESCE(a.union_id, '') = '' AND COALESCE(a.open_id, '') = '' THEN '目录成员缺少 unionId/openId，无法用于钉钉登录绑定。'
            WHEN a.is_active = FALSE AND u.id IS NOT NULL THEN '目录成员已停用，但仍绑定本地用户，需要停权处理。'
            WHEN u.id IS NULL THEN '目录成员尚未绑定本地用户。'
            ELSE '目录成员当前不是已确认绑定状态，建议复核。'
          END AS review_reason,
          (COALESCE(a.union_id, '') = '') AS missing_union_id
       FROM directory_accounts a
       LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
       LEFT JOIN users u ON u.id = l.local_user_id${shownLocalUserCondition()}
       LEFT JOIN directory_account_departments ad ON ad.directory_account_id = a.id
       LEFT JOIN directory_departments d ON d.id = ad.directory_department_id
       WHERE a.integration_id = $1 AND ${filterSql}
       GROUP BY
         a.integration_id, a.provider, a.corp_id, a.id, a.external_user_id, a.union_id, a.open_id, a.external_key,
         a.name, a.email, a.mobile, a.is_active, a.updated_at,
         l.link_status, l.match_strategy, l.reviewed_by, l.review_note, l.updated_at,
         u.id, u.email, u.username, u.name
       ORDER BY
         CASE
           WHEN COALESCE(a.union_id, '') = '' AND COALESCE(a.open_id, '') = '' THEN 0
           WHEN a.is_active = FALSE AND u.id IS NOT NULL THEN 1
           ELSE 2
         END,
         a.name ASC,
         a.external_user_id ASC
       LIMIT $2 OFFSET $3`,
      [normalizedIntegrationId, pagination.limit, pagination.offset],
    ),
  ])

  const recommendationsByAccount = await loadDirectoryReviewRecommendations(rowsResult.rows)

  return {
    items: rowsResult.rows.map((row) => summarizeReviewItem(
      row,
      recommendationsByAccount.get(row.directory_account_id) ?? null,
    )),
    total: Number(countResult.rows[0]?.total ?? 0),
  }
}

export async function getDirectoryReviewItem(
  accountId: string,
): Promise<DirectoryReviewItemSummary | null> {
  const normalizedAccountId = normalizeText(accountId)
  if (!normalizedAccountId) throw new DirectoryValidationError('accountId is required')

  const rowsResult = await query<DirectoryReviewItemRow>(
    `SELECT
        a.integration_id,
        a.provider,
        a.corp_id,
        a.id AS directory_account_id,
        a.external_user_id,
        a.union_id,
        a.open_id,
        ${buildDirectoryAccountLinkedIdentityOpenIdSql('a')} AS linked_identity_open_id,
        a.external_key,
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
        u.id AS local_user_id,
        u.email AS local_user_email,
        u.username AS local_user_username,
        u.name AS local_user_name,
        COALESCE(array_remove(array_agg(DISTINCT d.full_path), NULL), ARRAY[]::text[]) AS department_paths,
        CASE
          WHEN COALESCE(a.union_id, '') = '' AND COALESCE(a.open_id, '') = '' THEN 'missing_identifier'
          WHEN a.is_active = FALSE AND u.id IS NOT NULL THEN 'inactive_linked'
          ELSE 'pending_binding'
        END AS review_kind,
        CASE
          WHEN COALESCE(a.union_id, '') = '' AND COALESCE(a.open_id, '') = '' THEN '目录成员缺少 unionId/openId，无法用于钉钉登录绑定。'
          WHEN a.is_active = FALSE AND u.id IS NOT NULL THEN '目录成员已停用，但仍绑定本地用户，需要停权处理。'
          WHEN u.id IS NULL THEN '目录成员尚未绑定本地用户。'
          ELSE '目录成员当前不是已确认绑定状态，建议复核。'
        END AS review_reason,
        (COALESCE(a.union_id, '') = '') AS missing_union_id
     FROM directory_accounts a
     LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
     LEFT JOIN users u ON u.id = l.local_user_id${shownLocalUserCondition()}
     LEFT JOIN directory_account_departments ad ON ad.directory_account_id = a.id
     LEFT JOIN directory_departments d ON d.id = ad.directory_department_id
     WHERE a.id = $1
     GROUP BY
       a.integration_id, a.provider, a.corp_id, a.id, a.external_user_id, a.union_id, a.open_id, a.external_key,
       a.name, a.email, a.mobile, a.is_active, a.updated_at,
       l.link_status, l.match_strategy, l.reviewed_by, l.review_note, l.updated_at,
       u.id, u.email, u.username, u.name`,
    [normalizedAccountId],
  )

  const row = rowsResult.rows[0]
  if (!row) return null
  const recommendationsByAccount = await loadDirectoryReviewRecommendations([row])
  return summarizeReviewItem(row, recommendationsByAccount.get(row.directory_account_id) ?? null)
}

/**
 * DT-HARDEN-04: batch bind/unbind commit one account per transaction. A fail-fast loop
 * threw on the first bad item, so the caller never learned which items had already
 * COMMITTED — and the route, which wrote its audit entries only after the whole batch
 * returned, silently dropped the audit trail for every one of them. Compliance gap.
 *
 * Each item is now isolated: a failure is a per-item outcome, never a lost success.
 * Partial failure is a normal batch result, so callers can audit every success and
 * report exactly which items failed and why.
 */
/**
 * One item of a batch that was not done. `retryable` is present only when the wait for an account ran
 * out before the item wrote anything: that item may be submitted again as it is. `code` is present then,
 * and when an administrator may not link that account.
 */
export type DirectoryAccountBatchFailure = { accountId: string; error: string; code?: string; retryable?: true }

function directoryBatchFailure(accountId: string, error: unknown, fallback: string): DirectoryAccountBatchFailure {
  if (isUserAccessBusyError(error)) {
    return { accountId, error: USER_ACCESS_BUSY_MESSAGE, code: USER_ACCESS_BUSY_HTTP_CODE, retryable: true }
  }
  // R-41: `failed[].error` is answered at 200 — a typed sentence or the fixed one, never caught text.
  const failure = { accountId, error: directoryFailureText(error, fallback, { accountId }) }
  return error instanceof AccountLinkRefusedError ? { ...failure, code: error.code } : failure
}

export type DirectoryAccountBatchOutcome = {
  succeeded: DirectoryAccountMutationResult[]
  failed: DirectoryAccountBatchFailure[]
  /**
   * #6163 S6: what each `failed` entry was thrown as, index-aligned with `failed`. A batch that commits
   * nothing is answered like the single-item route: the route rethrows `failedErrors[0]`, so the status
   * comes from the error's TYPE (DirectoryValidationError 400 / DirectoryNotFoundError 404 /
   * DirectoryConflictError 409; anything else a fixed-sentence 500), not from a regex over
   * `failed[0].error`. Kept beside `failed` rather than inside it: the routes send `failed` as it is and
   * never this array.
   */
  failedErrors: unknown[]
}

export async function batchUnbindDirectoryAccounts(
  directoryAccountIds: string[],
  input: DirectoryAccountUnbindInput,
): Promise<DirectoryAccountBatchOutcome> {
  const normalizedIds = Array.from(new Set(directoryAccountIds.map((item) => normalizeText(item)).filter(Boolean)))
  if (normalizedIds.length === 0) throw new DirectoryValidationError('accountIds are required')

  const outcome: DirectoryAccountBatchOutcome = { succeeded: [], failed: [], failedErrors: [] }
  for (const directoryAccountId of normalizedIds) {
    try {
      outcome.succeeded.push(await unbindDirectoryAccount(directoryAccountId, input))
    } catch (error) {
      outcome.failed.push(directoryBatchFailure(directoryAccountId, error, 'Failed to unbind directory account'))
      outcome.failedErrors.push(error)
    }
  }
  return outcome
}

export async function batchBindDirectoryAccounts(
  entries: DirectoryAccountBatchBindEntry[],
  input: { adminUserId: string },
): Promise<DirectoryAccountBatchOutcome> {
  const normalizedEntries = entries
    .map((entry) => ({
      accountId: normalizeText(entry.accountId),
      localUserRef: normalizeText(entry.localUserRef),
      enableDingTalkGrant: entry.enableDingTalkGrant !== false,
      proof: entry.proof,
    }))
    .filter((entry) => entry.accountId.length > 0 && entry.localUserRef.length > 0)

  if (normalizedEntries.length === 0) throw new DirectoryValidationError('bindings are required')

  const refs = normalizedEntries.map((entry) => entry.localUserRef)
  const candidates = oncePerConnection((integrationId) => loadBindingCandidates(refs, integrationId))

  // DT-HARDEN-04: per-item isolation — see DirectoryAccountBatchOutcome.
  const outcome: DirectoryAccountBatchOutcome = { succeeded: [], failed: [], failedErrors: [] }
  for (const entry of normalizedEntries) {
    try {
      outcome.succeeded.push(await bindDirectoryAccount(entry.accountId, {
        localUserRef: entry.localUserRef,
        adminUserId: input.adminUserId,
        enableDingTalkGrant: entry.enableDingTalkGrant,
        proof: entry.proof,
      }, candidates))
    } catch (error) {
      outcome.failed.push(directoryBatchFailure(entry.accountId, error, 'Failed to bind directory account'))
      outcome.failedErrors.push(error)
    }
  }
  return outcome
}

/**
 * P2-1 (post-#3972 review): "only admit pending items with no local user and no
 * recommendation candidate" is enforced ONLY in the Vue computed
 * (`selectedReviewAdmissionIds` in DirectoryManagementView.vue) — a direct POST to
 * batch-admit-users bypasses it entirely. This mirrors that rule at the minimum-safe
 * level for the server: reject an account that is already linked to a local user, or
 * whose email/mobile (case-insensitively — recommendations themselves are built from a
 * case-insensitive email match, see loadDirectoryReviewRecommendations) already maps to
 * an existing active user, instead of silently admitting a duplicate or overwriting an
 * existing link.
 */
async function assertDirectoryAccountEligibleForBatchAdmission(
  account: Pick<DirectoryBindingTargetAccountRow, 'id' | 'integration_id' | 'email' | 'mobile'>,
  sameContact?: PerConnection<ContactRow[]>,
): Promise<void> {
  const linkResult = await query<{ link_status: string | null; local_user_id: string | null }>(
    `SELECT link_status, local_user_id
     FROM directory_account_links
     WHERE directory_account_id = $1::uuid
     LIMIT 1`,
    [account.id],
  )
  const link = linkResult.rows[0]
  if (link?.link_status === 'linked' && normalizeText(link.local_user_id)) {
    throw new DirectoryConflictError('Directory account is already linked to a local user')
  }

  const normalizedEmail = normalizeText(account.email).toLowerCase()
  const normalizedMobile = normalizeText(account.mobile)
  if (!normalizedEmail && !normalizedMobile) return

  const matchResult = sameContact ? {
    rows: (await sameContact(account.integration_id)).filter((user) =>
      (normalizedEmail !== '' && user.email?.toLowerCase() === normalizedEmail) || (normalizedMobile !== '' && user.mobile === normalizedMobile)),
  } : await query<{ id: string }>(
    `SELECT id
     FROM users
     WHERE COALESCE(is_active, TRUE) = TRUE
       AND (
         ($1::text <> '' AND lower(email) = $1::text)
         OR ($2::text <> '' AND mobile = $2::text)
       )
     LIMIT 1`,
    [normalizedEmail, normalizedMobile],
  )
  if (matchResult.rows.length > 0) {
    throw new DirectoryConflictError('A local user with this email or mobile already exists; confirm the recommended binding instead of admitting a new account')
  }
}

export async function batchAdmitDirectoryAccountUsers(
  directoryAccountIds: string[],
  input: DirectoryAccountBatchAdmissionInput,
): Promise<DirectoryAccountBatchAdmissionOutcome> {
  const normalizedIds = Array.from(new Set(directoryAccountIds.map((item) => normalizeText(item)).filter(Boolean)))
  const normalizedAdminUserId = normalizeText(input.adminUserId)
  if (normalizedIds.length === 0) throw new DirectoryValidationError('accountIds are required')
  if (!normalizedAdminUserId) throw new DirectoryValidationError('adminUserId is required')

  const sameContact = oncePerConnection((integrationId) => loadMembersWithContactOf(normalizedIds, integrationId))
  const outcome: DirectoryAccountBatchAdmissionOutcome = { succeeded: [], failed: [], failedErrors: [] }
  for (const accountId of normalizedIds) {
    try {
      const account = await loadDirectoryBindingTargetAccount(accountId)
      if (!account) throw new DirectoryNotFoundError('Directory account not found')
      await assertDirectoryAccountEligibleForBatchAdmission(account, sameContact)
      const fallbackName = normalizeText(account.external_user_id) || account.id
      const admissionName = normalizeText(account.name).length >= 2 ? account.name : fallbackName
      outcome.succeeded.push(await admitDirectoryAccountUser(account.id, {
        adminUserId: normalizedAdminUserId,
        name: admissionName,
        email: account.email ?? undefined,
        username: account.email
          ? undefined
          : buildDirectoryAutoAdmissionUsername({
            id: account.id,
            external_user_id: account.external_user_id,
            union_id: account.union_id,
            open_id: account.open_id,
          }),
        mobile: account.mobile,
        enableDingTalkGrant: input.enableDingTalkGrant === true,
      }))
    } catch (error) {
      outcome.failed.push(directoryBatchFailure(accountId, error, 'Failed to create and bind local user for directory account'))
      outcome.failedErrors.push(error)
    }
  }
  return outcome
}

type MembershipWriteClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
}

/**
 * W4-PRE-1b (owner CHANGES_REQUESTED on the W4 re-ratify PR, 2026-07-21, item A): resolve the
 * KNOWN AUTHORITATIVE org for a directory account from its OWN `directory_integrations` row —
 * never a client-supplied value, never a silent 'default' guess. Fail-closed BEFORE any write if
 * the integration row cannot be found (foreign-key-orphaned `integration_id`). Shared by every
 * bind-shaped writer below so the resolution logic (and its fail-closed behavior) lives in
 * exactly one place. Mirrors the inline resolution #4521 (W4-PRE-1) originally wrote only inside
 * `createDirectoryAdmittedUserInTransaction`.
 */
async function resolveDirectoryAccountOrgId(client: MembershipWriteClient, integrationId: string): Promise<string> {
  const orgResult = await client.query(
    `SELECT org_id
     FROM directory_integrations
     WHERE id = $1::uuid
     LIMIT 1`,
    [integrationId],
  )
  const orgId = (orgResult.rows[0] as { org_id?: string } | undefined)?.org_id
  if (!orgId) {
    throw new DirectoryNotFoundError('Directory integration not found for account org resolution')
  }
  return orgId
}

/** Who may be offered or found for an account of this connection (`orgPeopleCondition`); no statement in compatibility mode. */
async function integrationPeopleCondition(integrationId: string, params: unknown[]): Promise<string> {
  if (!isMultiOrgStrict()) return ''
  return orgPeopleCondition({ actingOrgId: await resolveDirectoryAccountOrgId({ query }, integrationId) }, 'users.id', params)
}

/** What the items of a batch look up about a connection. */
type PerConnection<T> = (integrationId: string) => Promise<T>

/**
 * Strict mode: the look-up of a batch, made for all of its items when the first of a connection needs it; a failed one is
 * made again for the next item. Each item is checked again in its own transaction. Compatibility mode has none: every
 * item asks by itself, as before.
 */
function oncePerConnection<T>(read: PerConnection<T>): PerConnection<T> | undefined {
  if (!isMultiOrgStrict()) return undefined
  const known = new Map<string, T>()
  return async (integrationId) => {
    if (!known.has(integrationId)) known.set(integrationId, await read(integrationId))
    return known.get(integrationId) as T
  }
}

/** The members of the connection's organization whom one of `refs` may mean, as `resolveDirectoryBindingUser` reads one. */
async function loadBindingCandidates(refs: readonly string[], integrationId: string): Promise<DirectoryBindingUserRow[]> {
  const params: unknown[] = [refs, refs.map((ref) => ref.toLowerCase()), refs.map(normalizeMobileIdentifier)]
  const members = await integrationPeopleCondition(integrationId, params)
  return (await query<DirectoryBindingUserRow>(
    `SELECT id, email, username, mobile, name, COALESCE(role, 'user') AS role, COALESCE(is_active, TRUE) AS is_active
       FROM users
      WHERE (id = ANY($1::text[]) OR LOWER(email) = ANY($2::text[]) OR LOWER(username) = ANY($2::text[])
             OR regexp_replace(mobile, '\\s+', '', 'g') = ANY($3::text[]))${members}`,
    params,
  )).rows
}

type ContactRow = { email: string | null; mobile: string | null }

/** The e-mail addresses and phones of the active members of the connection's organization that one of the accounts has too. */
async function loadMembersWithContactOf(accountIds: readonly string[], integrationId: string): Promise<ContactRow[]> {
  const params: unknown[] = [integrationId, accountIds.map((id) => id.toLowerCase())]
  const members = await integrationPeopleCondition(integrationId, params)
  return (await query<ContactRow>(
    `WITH asked AS (SELECT lower(btrim(a.email)) AS email, btrim(a.mobile) AS mobile FROM directory_accounts a
                     WHERE a.integration_id = $1::uuid AND a.id::text = ANY($2::text[]))
     SELECT email, mobile FROM users
      WHERE (lower(email) IN (SELECT email FROM asked) OR mobile IN (SELECT mobile FROM asked))${members}`,
    params,
  )).rows
}

/**
 * Strict mode: a list shows the local user of a suggestion only while that is a member of the connection's
 * organization. A confirmed link stays visible.
 */
function shownLocalUserCondition(): string {
  if (!isMultiOrgStrict()) return ''
  const org = '(SELECT i.org_id FROM directory_integrations i WHERE i.id = a.integration_id)'
  return ` AND (l.link_status = 'linked' OR ${activeMemberInOrgSql('l.local_user_id', org)})`
}

/**
 * Strict mode: an administrator may link an account that exists when it is at home in the organization, holds no
 * administrative rights, and its owner confirmed the link. No confirmation is needed where the link gives no new way to
 * sign in: the stored identity is that of the directory account already, and a permission to sign in that is asked for
 * is on. Answers whether the link is a confirmed one.
 */
async function assertExistingAccountLinkable(
  client: MembershipWriteClient,
  link: {
    userId: string
    orgId: string
    account: DirectoryBindingTargetAccountRow
    enablesGrant: boolean
    /** The locked row of an account that exists, with the proof its owner made for this link, if one was sent. */
    confirmation?: { owner: LockedAccessGraphUser; proof: unknown }
  },
): Promise<boolean> {
  const { userId, orgId, account, confirmation } = link
  if (!await isAtHomeInOrg((sql, params) => client.query(sql, params), userId, orgId)) {
    throw new AccountLinkRefusedError('PRINCIPAL_NOT_IN_ORG')
  }
  const { privilegeClass } = await assessSecurityActionPrivilege({
    query: async (sql, params) => ({ rowCount: null, ...await client.query(sql, params) }),
  }, userId)
  if (privilegeClass !== 'standard') throw new AccountLinkRefusedError('LINK_TARGET_PRIVILEGED')
  if (confirmation && isProofSent(confirmation.proof)) {
    await consumeLinkConfirmation(client, { ...confirmation, directoryAccountId: account.id })
    return true
  }
  const toConfirm = await accountsGivenNewSignIn(client, {
    provider: account.provider, userIds: [userId], permission: link.enablesGrant,
    isSameIdentity: (stored) => doesExternalIdentityMatchAccount(stored, account),
  })
  if (toConfirm.length > 0) throw new AccountLinkRefusedError('LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
  return false
}

/**
 * W4-PRE-1b item A: same-transaction upsert of an ACTIVE `user_orgs` membership for a user who
 * is now (or still) bound to a directory account in `orgId`. `ON CONFLICT (user_id, org_id) DO
 * UPDATE SET is_active = EXCLUDED.is_active` — the branch #4521's own review (P3) noted was DEAD
 * for the brand-new-user admission path (a fresh user can never already hold a `user_orgs` row)
 * is made LIVE here: an existing user who was previously deactivated in this org (§ below) and is
 * now rebound reactivates through this exact conflict path. Shape matches #4521's writer
 * (admin-users.ts, `INSERT INTO user_orgs ... ON CONFLICT (user_id, org_id) DO UPDATE SET
 * is_active = EXCLUDED.is_active`).
 */
export async function upsertActiveUserOrgMembership(
  client: MembershipWriteClient,
  options: { userId: string; orgId: string },
): Promise<boolean> {
  // D21 (Y5a): subject version row first; the conflict path updates a `user_orgs` row an admission
  // holds FOR SHARE, and the trigger alone would bump only after that row lock (a cycle). Callers
  // that already hold the access-graph mutex re-acquire a held row here and wait for nothing.
  await bumpSubjectAuthorizationVersions(client, [options.userId])
  const result = await client.query(
    `INSERT INTO user_orgs (user_id, org_id, is_active)
     VALUES ($1::text, $2::text, TRUE)
     ON CONFLICT (user_id, org_id)
     DO UPDATE SET is_active = EXCLUDED.is_active
     WHERE user_orgs.is_active IS DISTINCT FROM TRUE
     RETURNING user_id`,
    [options.userId, options.orgId],
  )
  // A first membership names the home, as the command that sets one does.
  if (result.rows.length > 0) {
    await endInvitesAwayFromHome((sql, params) => client.query(sql, params), options.userId, { firstMembership: true })
  }
  return result.rows.length > 0
}

/**
 * W4-PRE-1b item B: safe deactivation. Flips `user_orgs.is_active` to FALSE for
 * (userId, orgId) ONLY WHEN the user holds no OTHER active, linked directory account anywhere in
 * THIS org. Deliberately ORG-SCOPED — and, as of W4-PRE-1d (owner P2 item 1, #4530 review,
 * issuecomment-5043752399), so is `applyDirectoryDeprovisionPolicies`'s own org-membership
 * candidate-selection guard now (~L1491-1516, joins `directory_integrations.org_id`): the two
 * predicates are deliberately mirrored (same three clauses: linked, active, same org) so
 * candidate SELECTION and this WRITE agree on who still "works here". Only
 * `applyDirectoryDeprovisionPolicies`'s SEPARATE global "no active binding ANYWHERE" guard
 * (~L1587, gating the DingTalk grant / `users.is_active` writes, not this one) stays GLOBAL, for
 * rehire protection: a user can be active in org A and inactive in org B independently, so the
 * sibling search HERE spans BOTH `local` and `dingtalk` directory accounts of THIS org only (via
 * the `directory_integrations.org_id` join) — never accounts in a different org. Call this AFTER
 * the triggering link mutation has already been written in the same transaction, so a
 * just-severed/reassigned row correctly
 * self-excludes from the NOT EXISTS.
 *
 * Boundary (this PR's own reading, presented to the owner as evidence — NOT an adjudicated owner
 * ruling; see the PR body's "Deactivation boundary semantics" section): only a BINDING event
 * (unbind / directory-side link removal / same-account rebind that displaces a prior holder) is
 * treated as calling this. A user's `users.is_active` PATCH (deactivation) never touches
 * `user_orgs` — the RD-3 dual-is_active read filter (`user_orgs.is_active=true AND
 * users.is_active=true`) already excludes a deactivated user from every count and gate without a
 * membership-row write.
 *
 * Concurrency (#4526 review fix — cross-transaction write skew): a plain
 * `UPDATE ... WHERE ... AND NOT EXISTS (...)` is atomic only for ITS OWN target row; the NOT
 * EXISTS subquery reads OTHER rows (sibling `directory_account_links`/`directory_accounts`)
 * through this transaction's own READ COMMITTED snapshot, which cannot see a concurrent sibling-
 * severing transaction's still-uncommitted write. Two concurrent unbinds of a double-bound user's
 * two DIFFERENT accounts can each legitimately see the OTHER's account as still linked+active
 * (neither has committed yet), so BOTH skip deactivation — write skew converging to an ACTIVE
 * `user_orgs` row with ZERO live bindings. The `SELECT ... FOR UPDATE` below serializes the two
 * calls on the shared (userId, orgId) row: whichever call reaches it second BLOCKS until the
 * first commits, then re-reads with a FRESH read-committed snapshot that includes the first call's
 * already-committed severance — so the second call's NOT EXISTS correctly observes both siblings
 * gone and performs the deactivation. (The first call legitimately still sees the second's sibling
 * as not-yet-severed and no-ops — that is correct, not a bug: "no other active binding" only
 * becomes true once BOTH severances are durable, and the lock guarantees exactly one of the two
 * racing calls observes that fully-converged state.) If no `user_orgs` row exists yet, the lock
 * finds nothing and the UPDATE below is a no-op either way.
 */
export async function deactivateUserOrgMembershipIfNoOtherActiveBinding(
  client: MembershipWriteClient,
  options: { userId: string; orgId: string },
): Promise<void> {
  // D21 (Y5a): subject version row BEFORE the `user_orgs … FOR UPDATE` below (an admission locks
  // subject → user_orgs; a revocation of the membership is a Layer-2 authority change).
  await bumpSubjectAuthorizationVersions(client, [options.userId])
  await client.query(
    `SELECT 1 FROM user_orgs WHERE user_id = $1::text AND org_id = $2::text FOR UPDATE`,
    [options.userId, options.orgId],
  )
  await client.query(
    `UPDATE user_orgs
     SET is_active = FALSE
     WHERE user_id = $1::text
       AND org_id = $2::text
       AND is_active = TRUE
       AND NOT ${orgVouchExists({ user: '$1::text', prospectiveParam: 3, orgParam: 2 })}`,
    [options.userId, options.orgId, noProspectiveDeactivation()],
  )
}

/**
 * `resolveDirectoryAccountOrgId` additionally exposed here (alongside the two functions that are
 * ALSO directly exported above for ordinary runtime consumers like `local-directory-org.ts`) so
 * tests can drive the org-resolution seam directly without a full bind/unbind call.
 */
export const __userOrgsMembershipInternalsForTests = {
  resolveDirectoryAccountOrgId,
  upsertActiveUserOrgMembership,
  deactivateUserOrgMembershipIfNoOtherActiveBinding,
}

async function lockAuthoritativeDirectoryBindingAccount(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  directoryAccountId: string,
): Promise<DirectoryBindingTargetAccountRow | null> {
  const result = await client.query(
    `SELECT
       account.id,
       account.integration_id,
       account.provider,
       account.corp_id,
       account.external_user_id,
       account.union_id,
       account.open_id,
       ${DIRECTORY_ACCOUNT_LINKED_IDENTITY_OPEN_ID_SQL} AS linked_identity_open_id,
       account.external_key,
       account.name,
       account.email,
       account.mobile,
       account.is_active,
       integration.provider AS integration_provider,
       integration.corp_id AS integration_corp_id
     FROM directory_accounts account
     JOIN directory_integrations integration ON integration.id = account.integration_id
     WHERE account.id = $1::uuid
     FOR UPDATE OF account, integration`,
    [directoryAccountId],
  )
  const row = result.rows[0] as (
    DirectoryBindingTargetAccountRow
    & { integration_provider: string; integration_corp_id: string }
  ) | undefined
  if (!row) return null

  const accountCorpId = normalizeText(row.corp_id)
  const integrationCorpId = normalizeText(row.integration_corp_id)
  if (
    normalizeText(row.provider) !== normalizeText(row.integration_provider)
    || !accountCorpId
    || !integrationCorpId
    || accountCorpId !== integrationCorpId
  ) {
    throw new DirectoryConflictError('Directory account tenant scope is inconsistent; synchronize or repair it before binding')
  }

  return {
    ...row,
    corp_id: accountCorpId,
  }
}

async function applyDirectoryAccountBindInTransaction(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  options: {
    normalizedAccountId: string
    normalizedAdminUserId: string
    enableDingTalkGrant: boolean
    expectedPriorLocalUserId: string | null
    supersedeTargetUser?: boolean
    /**
     * T1 pending create: link + identity only — no active user_orgs until activate (Action C).
     * Default false preserves W4-PRE-1b membership maintenance for normal bind/admit.
     */
    skipUserOrgMembership?: boolean
  } & (
    /** The account was created in this transaction. */
    | { targetIsNew: true; localUser: Pick<DirectoryBindingUserRow, 'id' | 'email' | 'username' | 'name'> }
    /** The account exists. `proof`: the one in which its owner confirmed the link, if one was sent. */
    | { targetIsNew?: false; localUser: LockedAccessGraphUser; proof?: unknown }
  ),
): Promise<void> {
  const {
    normalizedAccountId,
    normalizedAdminUserId,
    enableDingTalkGrant,
    localUser,
    expectedPriorLocalUserId,
    supersedeTargetUser = true,
    skipUserOrgMembership = false,
  } = options
  const account = await lockAuthoritativeDirectoryBindingAccount(client, normalizedAccountId)
  if (!account) throw new DirectoryNotFoundError('Directory account not found')
  if (!account.is_active) throw new DirectoryConflictError('Directory account is inactive and cannot be bound')
  // Keyed on the SAME openId the grant check resolves (own openId, else the one a DingTalk login
  // recorded for this corp+unionId), so a re-bind keeps the corp:openId key that login wrote
  // instead of flipping it to corp:unionId (and back on the next login, superseding evidence).
  const identityExternalKey = buildDingTalkIdentityExternalKey(
    account.corp_id,
    resolveDirectoryAccountGrantOpenId(account),
    account.union_id,
  )
  if (!identityExternalKey) {
    throw new DirectoryValidationError('Directory account is missing DingTalk openId/unionId and cannot be pre-bound for DingTalk login')
  }
  assertDirectoryAccountCanEnableDingTalkGrant(account, enableDingTalkGrant)

  // W4-PRE-1b item A: resolve the account's KNOWN AUTHORITATIVE org up front (fail-closed,
  // shared helper — see `resolveDirectoryAccountOrgId` above) so every caller of this function
  // (manual bind, admit-over-existing-account, batch variants) maintains `user_orgs` the same
  // way #4521 already does for brand-new admissions.
  const orgId = await resolveDirectoryAccountOrgId(client, account.integration_id)
  const strict = isMultiOrgStrict()
  // The connection row is locked above, so what is judged here stays so until the link is written.
  if (strict && !await isDirectoryConnectionInUse(client, orgId, account.integration_id)) {
    throw new DirectoryConflictError(DIRECTORY_NOT_ADMITTING)
  }
  // The identity is stored without a confirmation only with an account that is made here and waits for activation: its
  // owner takes it over by activating it. Every other account keeps the identity it has, unless its owner confirmed.
  const madeHereAndWaits = options.targetIsNew === true && skipUserOrgMembership
  const keepsIdentity = strict && !madeHereAndWaits && !await assertExistingAccountLinkable(client, {
    userId: localUser.id, orgId, account,
    confirmation: options.targetIsNew === true ? undefined : { owner: options.localUser, proof: options.proof },
    enablesGrant: enableDingTalkGrant && await connectionAdmitsLegacyGrant(client, account.integration_id),
  })

  // W4-PRE-1b item B (same-account rebind displacement): capture whoever THIS account is
  // CURRENTLY linked to, BEFORE the link upsert below overwrites it. `ON CONFLICT
  // (directory_account_id) DO UPDATE local_user_id = EXCLUDED.local_user_id` a few statements
  // down silently reassigns the account from its prior holder to `localUser` in one step — the
  // prior holder must be re-evaluated for org-membership deactivation, exactly as an explicit
  // unbind-then-bind would. Scoped to `link_status = 'linked'` on purpose: a 'pending' email/
  // mobile match candidate (directory-sync.ts's own sync loop can set `local_user_id` on a
  // 'pending' row) never held an ACTIVE membership via this account in the first place (item A
  // only activates membership for 'linked'), so it must not trigger a deactivation.
  const priorLinkResult = await client.query(
    `SELECT local_user_id
     FROM directory_account_links
     WHERE directory_account_id = $1::uuid
       AND link_status = 'linked'
     FOR UPDATE
     LIMIT 1`,
    [normalizedAccountId],
  )
  const priorLocalUserId = (priorLinkResult.rows[0] as { local_user_id?: string | null } | undefined)?.local_user_id ?? null
  if (priorLocalUserId !== expectedPriorLocalUserId) {
    throw new DirectoryConflictError('Directory account binding changed; retry the operation')
  }

  const profile = JSON.stringify({
    source: 'directory_admin_bind',
    integrationId: account.integration_id,
    corpId: account.corp_id,
    externalUserId: account.external_user_id,
    unionId: account.union_id,
    openId: account.open_id,
    externalKey: account.external_key,
    name: account.name,
    email: account.email,
    mobile: account.mobile,
  })

  const conflictingIdentityResult = await client.query(
    `SELECT local_user_id
     FROM user_external_identities
     WHERE provider = $1::text
       AND local_user_id <> $5::text
       AND (
         (external_key = $2::text
           AND NULLIF(BTRIM(corp_id), '') IS NOT DISTINCT FROM NULLIF(BTRIM($4::text), ''))
         OR ($3::text IS NOT NULL
           AND provider_union_id = $3::text
           AND NULLIF(BTRIM(corp_id), '') IS NOT DISTINCT FROM NULLIF(BTRIM($4::text), ''))
         OR ($6::text IS NOT NULL
           AND provider_open_id = $6::text
           AND NULLIF(BTRIM(corp_id), '') IS NOT DISTINCT FROM NULLIF(BTRIM($4::text), ''))
         OR (external_key = $7::text
           AND NULLIF(BTRIM(corp_id), '') IS NOT DISTINCT FROM NULLIF(BTRIM($4::text), ''))
       )
     LIMIT 1`,
    [
      account.provider,
      identityExternalKey,
      account.union_id,
      account.corp_id,
      localUser.id,
      account.open_id,
      account.external_key,
    ],
  )
  if (conflictingIdentityResult.rows.length > 0) {
    throw new DirectoryConflictError('DingTalk account is already bound to another local user')
  }

  const conflictingLinkResult = await client.query(
    `SELECT l.directory_account_id
     FROM directory_account_links l
     JOIN directory_accounts a ON a.id = l.directory_account_id
     WHERE a.provider = $1::text
       AND l.local_user_id = $2::text
       AND l.link_status = 'linked'
       AND l.directory_account_id <> $3::uuid
     LIMIT 1`,
    [account.provider, localUser.id, normalizedAccountId],
  )
  if (conflictingLinkResult.rows.length > 0) {
    throw new DirectoryConflictError('Local user is already linked to another DingTalk directory account')
  }

  const existingIdentityResult = await client.query(
    `SELECT id
     FROM user_external_identities
     WHERE provider = $1::text AND local_user_id = $2::text
     LIMIT 1`,
    [account.provider, localUser.id],
  )

  if (keepsIdentity) {
    // The stored identity is that of this directory account already, and stays as it is.
  } else if (existingIdentityResult.rows.length > 0) {
    // The directory row usually has no openId (通讯录 user/get never returns one), while the
    // identity may hold the openId a real DingTalk login recorded. Writing $5 verbatim erased it
    // on every re-bind. Keep the old openId only while the identity still describes the SAME
    // person in the SAME corp (unionId and corp_id unchanged); otherwise it belongs to whoever
    // the identity described before and must not survive onto this person.
    await client.query(
      `UPDATE user_external_identities
       SET external_key = $3::text,
           provider_union_id = $4::text,
           provider_open_id = COALESCE(
             NULLIF($5::text, ''),
             CASE
               WHEN provider_union_id = $4::text
                 AND corp_id IS NOT DISTINCT FROM $6::text
               THEN NULLIF(provider_open_id, '')
             END
           ),
           corp_id = $6::text,
           profile = $7::jsonb,
           bound_by = COALESCE(bound_by, $8::text),
           updated_at = NOW()
       WHERE provider = $1::text AND local_user_id = $2::text`,
      [
        account.provider,
        localUser.id,
        identityExternalKey,
        account.union_id,
        account.open_id,
        account.corp_id,
        profile,
        normalizedAdminUserId,
      ],
    )
  } else {
    await client.query(
      `INSERT INTO user_external_identities (
         provider,
         external_key,
         provider_union_id,
         provider_open_id,
         corp_id,
         local_user_id,
         profile,
         bound_by,
         created_at,
         updated_at
       )
       VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::jsonb, $8::text, NOW(), NOW())`,
      [
        account.provider,
        identityExternalKey,
        account.union_id,
        account.open_id,
        account.corp_id,
        localUser.id,
        profile,
        normalizedAdminUserId,
      ],
    )
  }

  if (enableDingTalkGrant && await connectionAdmitsLegacyGrant(client, account.integration_id)) {
    await client.query(
      `INSERT INTO user_external_auth_grants (provider, local_user_id, enabled, granted_by, created_at, updated_at)
       VALUES ($1::text, $2::text, TRUE, $3::text, NOW(), NOW())
       ON CONFLICT (provider, local_user_id)
       DO UPDATE SET enabled = TRUE, granted_by = EXCLUDED.granted_by, updated_at = NOW()`,
      [account.provider, localUser.id, normalizedAdminUserId],
    )
  }

  await client.query(
    `INSERT INTO directory_account_links (
       directory_account_id, local_user_id, link_status, match_strategy, reviewed_by, review_note, created_at, updated_at
     )
     VALUES ($1::uuid, $2::text, 'linked', 'manual_admin', $3::text, NULL, NOW(), NOW())
     ON CONFLICT (directory_account_id)
     DO UPDATE SET
       local_user_id = EXCLUDED.local_user_id,
       link_status = EXCLUDED.link_status,
       match_strategy = EXCLUDED.match_strategy,
       reviewed_by = EXCLUDED.reviewed_by,
       review_note = EXCLUDED.review_note,
       updated_at = NOW()`,
    [normalizedAccountId, localUser.id, normalizedAdminUserId],
  )

  // W4-PRE-1b item A: the account is now linked to `localUser` — maintain their ACTIVE
  // membership in the SAME transaction. Skipped for pending_activation creates (T1 design lock).
  if (!skipUserOrgMembership) {
    // MO-A3a: a membership outside the person's home refuses the whole bind or admission.
    await refusingOutsideHome(upsertActiveUserOrgMembership(client, { userId: localUser.id, orgId }))
  }

  // W4-PRE-1b item B: if this account previously belonged to a DIFFERENT local user, the link
  // upsert above just displaced them — deactivate their membership in THIS org unless they hold
  // another active linked account here (org-scoped sibling check, see the helper doc-comment).
  if (priorLocalUserId && priorLocalUserId !== localUser.id) {
    await deactivateUserOrgMembershipIfNoOtherActiveBinding(client, { userId: priorLocalUserId, orgId })
  }

  const supersededUserIds = [
    ...(supersedeTargetUser ? [localUser.id] : []),
    ...(priorLocalUserId && priorLocalUserId !== localUser.id ? [priorLocalUserId] : []),
  ]
  if (supersededUserIds.length > 0) {
    await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
      userIds: supersededUserIds,
      actorId: normalizedAdminUserId,
      reason: 'directory account binding changed by an administrator',
    })
  }
}

async function createDirectoryAdmittedUserInTransaction(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  options: {
    account: DirectoryBindingTargetAccountRow
    adminUserId: string
    name: string
    email: string | null
    username: string | null
    mobile: string | null
    passwordHash: string
    mustChangePassword: boolean
    enableDingTalkGrant: boolean
    expectedPriorLocalUserId?: string | null
  },
): Promise<{
  userId: string
  /** The created row's activation axis, as written — the sync loop's membership gate reads it. */
  isActive: boolean
  activationStatus: 'pending_activation' | 'activated'
  role: 'user'
}> {
  const userId = crypto.randomUUID()
  // T1: pending-create runtime is default OFF. When enabled, and always in strict mode, admit creates
  // pending users (is_active=false, no active user_orgs, grant off). When off, preserve pre-T1 behavior.
  const pendingMode = admissionWaitsForActivation()
  const enableDingTalkGrant = pendingMode ? false : options.enableDingTalkGrant
  const isActive = pendingMode ? false : true
  const activationStatus = pendingMode ? 'pending_activation' : 'activated'
  const localPasswordSet = pendingMode ? false : true
  // DT-HARDEN-02: assert grant feasibility BEFORE inserting the users row — the cheapest
  // and most common orphan cause (grant requested for an account that cannot hold one).
  // But this alone is not sufficient: applyDirectoryAccountBindInTransaction (called AFTER
  // the INSERT below) still throws when the account has no openId/unionId at all — even with
  // grant disabled — or when its identity is already bound to another local user. Those
  // throws, swallowed by the sync loop's catch, historically committed an orphan. The
  // SAVEPOINT around INSERT+bind (below) makes the whole admission all-or-nothing: a bind
  // that throws for ANY reason rolls the users row back, so the loop's swallow is safe.
  assertDirectoryAccountCanEnableDingTalkGrant(options.account, enableDingTalkGrant)
  if (options.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(options.email)) {
    throw new DirectoryValidationError('Invalid email format')
  }
  // #6259: shared login-name rule; throws LoginNameRuleError (message unchanged) so a route can
  // answer 400 INVALID_USERNAME by type instead of matching the English sentence.
  assertLoginName(options.username)
  if (!options.email && !options.username && !options.mobile) {
    throw new DirectoryValidationError('At least one account identifier (email, username, or mobile) is required')
  }

  if (options.email) {
    // Case-insensitive on purpose: directory sync's own account↔user matching (see
    // loadDirectoryReviewRecommendations, LOWER(email) = ANY(...)) and AuthService's login
    // lookup (lower(email) = $1) both treat email identity as case-insensitive, but
    // AuthService.register stores the raw-case value and the `idx_users_email` unique index is
    // ALSO case-sensitive — so it does not backstop this at the DB layer. A case-sensitive
    // check here let a differently-cased admission (e.g. `alice@x.com` vs a stored
    // `Alice@x.com`) slip past and create a second `users` row for the same person. Matches
    // the users_email_lower_idx (lower(email)) index already in place for this exact lookup
    // shape.
    const existingUserResult = await client.query(
      `SELECT id
       FROM users
       WHERE lower(email) = lower($1::text)
       LIMIT 1`,
      [options.email],
    )
    if (existingUserResult.rows.length > 0) {
      throw new DirectoryConflictError('User with this email already exists')
    }
  }

  if (options.username) {
    const existingUsernameResult = await client.query(
      `SELECT id
       FROM users
       WHERE lower(username) = lower($1::text)
       LIMIT 1`,
      [options.username],
    )
    if (existingUsernameResult.rows.length > 0) {
      throw new DirectoryConflictError('User with this username already exists')
    }
  }

  if (options.mobile) {
    const existingMobileResult = await client.query(
      `SELECT id
       FROM users
       WHERE mobile = $1::text
       LIMIT 1`,
      [options.mobile],
    )
    if (existingMobileResult.rows.length > 0) {
      throw new DirectoryConflictError('User with this mobile already exists')
    }
  }

  if (isMultiOrgStrict()) {
    // The account claims its login names when it is activated. One that is taken is refused now, where somebody sees it.
    const names = [options.email, options.username, options.mobile].map(normalizeLoginIdentifier).filter((name) => name !== null)
    const taken = await client.query('SELECT 1 FROM user_login_aliases WHERE normalized_value = ANY($1::text[]) LIMIT 1', [names])
    if (taken.rows.length > 0) throw new LoginAliasClaimError('ALIAS_CONFLICT')
  }

  let expectedPriorLocalUserId = options.expectedPriorLocalUserId
  if (expectedPriorLocalUserId === undefined) {
    const priorLinkResult = await client.query(
      `SELECT local_user_id
         FROM directory_account_links
        WHERE directory_account_id = $1::uuid
          AND link_status = 'linked'
        LIMIT 1`,
      [options.account.id],
    )
    expectedPriorLocalUserId =
      (priorLinkResult.rows[0] as { local_user_id?: string | null } | undefined)?.local_user_id
      ?? null
  }
  if (expectedPriorLocalUserId) {
    const lockedPriorUsers = await lockUsersForAccessGraphWrite(client, [expectedPriorLocalUserId])
    if (!lockedPriorUsers.has(expectedPriorLocalUserId)) {
      throw new DirectoryConflictError('Directory account binding changed; retry the operation')
    }
  }

  // DT-HARDEN-02: INSERT + bind are one all-or-nothing unit. A bind throw after the INSERT
  // (missing openId/unionId, or an identity already bound to another local user) would
  // otherwise leave a committed orphan once the sync loop swallows the error — the exact
  // hazard this ticket exists to close, and the one the pre-INSERT assert above does not cover.
  // W4-PRE-1 extended the same all-or-nothing unit to user_orgs: a user_orgs write failure must
  // also roll the users row back (fresh-DB atomicity leg, §3.3 item 3), not just a bind failure.
  // W4-PRE-1b: the org resolution + user_orgs write that #4521 inlined HERE now lives inside
  // `applyDirectoryAccountBindInTransaction` (single site, shared by every bind-shaped writer —
  // see that function's own comments) — still inside this SAME savepoint, so the atomicity
  // guarantee is unchanged; only the resolution failure message text moved with it
  // ('Directory integration not found for account org resolution').
  await client.query('SAVEPOINT directory_admit_user')
  try {
    // The row inserted next is a user this transaction creates: it goes on to write its facts.
    noteUserBornInTransaction(userId)
    await client.query(
      `INSERT INTO users (
         id, email, username, name, mobile, password_hash, must_change_password,
         role, permissions, is_active, is_admin,
         activation_status, local_password_set,
         created_at, updated_at
       )
       VALUES (
         $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::boolean,
         'user', $8::jsonb, $9::boolean, FALSE,
         $10::text, $11::boolean,
         NOW(), NOW()
       )`,
      [
        userId,
        options.email,
        options.username,
        options.name,
        options.mobile,
        options.passwordHash,
        options.mustChangePassword,
        JSON.stringify([]),
        isActive,
        activationStatus,
        localPasswordSet,
      ],
    )

    await applyDirectoryAccountBindInTransaction(client, {
      normalizedAccountId: options.account.id,
      normalizedAdminUserId: options.adminUserId,
      enableDingTalkGrant,
      localUser: {
        id: userId,
        email: options.email,
        username: options.username,
        name: options.name,
      },
      expectedPriorLocalUserId,
      supersedeTargetUser: false,
      skipUserOrgMembership: pendingMode,
      targetIsNew: true,
    })

    // Alias full-writer: claim only when admission creates an activated user.
    // pending_activation must claim nothing until T3 activate (design lock).
    // Load-bearing: removing this branch must fail directory_admit activated writer tests.
    if (activationStatus === 'activated') {
      await claimNonEmptyLoginAliasesOrThrow({
        userId,
        email: options.email,
        username: options.username,
        mobile: options.mobile,
        source: 'directory_admit',
        client,
      })
    }
  } catch (error) {
    // Undo the users INSERT (and recover the transaction if the throw came from a failed
    // statement), then release, so the outer sync transaction stays usable for the next account.
    await client.query('ROLLBACK TO SAVEPOINT directory_admit_user')
    await client.query('RELEASE SAVEPOINT directory_admit_user')
    throw error
  }
  await client.query('RELEASE SAVEPOINT directory_admit_user')

  return { userId, isActive, activationStatus, role: 'user' }
}

/** Narrow internal seams for invariants that are not independently observable at public APIs. */
export const __directorySyncInternalsForTests = {
  DIRECTORY_ACCOUNT_UPSERT_SQL,
  assertDirectoryAccountCanEnableDingTalkGrant,
  createDirectoryAdmittedUserInTransaction,
  doesExternalIdentityMatchAccount,
  loadMatchMaps,
  lockDirectorySyncAccessGraphUsers,
  syncProjectedDepartmentMemberGroupsInTransaction,
}

async function applyDirectoryProjectedMemberGroupGovernanceInTransaction(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  options: {
    orgId: string
    plans: DirectoryProjectedMemberGroupPlan[]
    defaultRoleIds: string[]
    defaultNamespaces: string[]
    adminUserId: string
  },
): Promise<{
  governedUserIds: string[]
  defaultRoleAssignmentsCount: number
  defaultRolesSkippedCount: number
  defaultNamespaceAdmissionsCount: number
}> {
  const planned = buildDirectoryProjectedGovernanceGrantSet({
    plans: options.plans,
    defaultRoleIds: options.defaultRoleIds,
    defaultNamespaces: options.defaultNamespaces,
  })
  // The run writes for the organization of its integration: others keep the rights they have.
  const run = (sql: string, params?: unknown[]) => client.query(sql, params)
  const grantSet = {
    ...planned,
    userIds: await keepGrantTargets(run, options.orgId, planned.userIds),
    roleIds: await keepOrgRoles(run, options.orgId, planned.roleIds),
  }
  // A role can gain YiDa authority after configuration. The run already holds
  // the role rows FOR KEY SHARE against the editor's FOR UPDATE until commit.
  const skipped = grantSet.userIds.length > 0 && grantSet.roleIds.length > 0
    ? await findYidaOperatorRoleIds(client, grantSet.roleIds)
    : new Set<string>()
  const roleIds = grantSet.roleIds.filter((id) => !skipped.has(id))
  if (
    grantSet.userIds.length === 0
    || (roleIds.length === 0 && grantSet.namespaces.length === 0)
  ) {
    return {
      governedUserIds: [],
      defaultRoleAssignmentsCount: 0,
      defaultRolesSkippedCount: skipped.size,
      defaultNamespaceAdmissionsCount: 0,
    }
  }

  const auditUserId = normalizeDirectorySyncAuditUserId(options.adminUserId)
  let defaultRoleAssignmentsCount = 0
  let defaultNamespaceAdmissionsCount = 0

  if (roleIds.length > 0) {
    // Keep the validated defaults independent of namespace admissions.
    const governanceScope: RoleAssignmentScope = { kind: 'fixed', roleIds }
    for (const roleId of roleIds) {
      const assigned = await assignUserRoles({
        userIds: grantSet.userIds,
        roleId,
        scope: governanceScope,
        executor: client,
      })
      defaultRoleAssignmentsCount += assigned.affectedUserIds.length
    }
  }

  if (grantSet.namespaces.length > 0) {
    const existingAdmissionsResult = await client.query(
      `SELECT user_id, namespace, enabled
       FROM user_namespace_admissions
       WHERE user_id = ANY($1::text[])
         AND namespace = ANY($2::text[])`,
      [grantSet.userIds, grantSet.namespaces],
    )
    const existingEnabledPairs = new Set(
      existingAdmissionsResult.rows
        .filter((row) => row.enabled === true)
        .map((row) => `${normalizeText(row.user_id)}:${normalizeNamespace(row.namespace)}`),
    )
    for (const userId of grantSet.userIds) {
      for (const namespace of grantSet.namespaces) {
        if (!existingEnabledPairs.has(`${userId}:${namespace}`)) {
          defaultNamespaceAdmissionsCount += 1
        }
      }
    }

    // D21 (Y5a): canonical sorted subject bump before the multi-user admission upsert, so the
    // trigger bumps that follow (in unnest order) never acquire a subject row the admission holder
    // or a concurrent writer takes in another order.
    await bumpSubjectAuthorizationVersions(client, grantSet.userIds)
    await client.query(
      `INSERT INTO user_namespace_admissions (
         user_id, namespace, enabled, source, granted_by, updated_by, created_at, updated_at
       )
       SELECT u.user_id, n.namespace, TRUE, $3, $4, $4, NOW(), NOW()
       FROM unnest($1::text[]) AS u(user_id)
       CROSS JOIN unnest($2::text[]) AS n(namespace)
       ON CONFLICT (user_id, namespace)
       DO UPDATE SET
         enabled = TRUE,
         source = EXCLUDED.source,
         granted_by = EXCLUDED.granted_by,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [grantSet.userIds, grantSet.namespaces, 'directory_member_group_sync', auditUserId],
    )
  }

  return {
    governedUserIds: grantSet.userIds,
    defaultRoleAssignmentsCount,
    defaultRolesSkippedCount: skipped.size,
    defaultNamespaceAdmissionsCount,
  }
}

async function syncProjectedDepartmentMemberGroupsInTransaction(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  plans: DirectoryProjectedMemberGroupPlan[],
  options: {
    orgId: string
    defaultRoleIds: string[]
    defaultNamespaces: string[]
    /**
     * D21 (Y5a): the subjects whose version rows this transaction already holds — the mutex
     * inventory plus the users it admitted. A membership change for anyone else is refused before
     * its bump: that bump would be a second version-row statement (a 40P01 cycle against a writer
     * holding that row and waiting on an inventory row).
     */
    heldUserIds: ReadonlySet<string>
  },
  adminUserId: string,
  preserveMembershipFor: ReadonlySet<string> = new Set(),
): Promise<{
  memberGroupsCreatedCount: number
  memberGroupsSyncedCount: number
  memberGroupMembershipsUpdatedCount: number
  memberGroupGovernedUserCount: number
  memberGroupDefaultRoleAssignmentsCount: number
  memberGroupDefaultRolesSkippedCount: number
  memberGroupDefaultNamespaceAdmissionsCount: number
  governedUserIds: string[]
}> {
  if (plans.length === 0) {
    return {
      memberGroupsCreatedCount: 0,
      memberGroupsSyncedCount: 0,
      memberGroupMembershipsUpdatedCount: 0,
      memberGroupGovernedUserCount: 0,
      memberGroupDefaultRoleAssignmentsCount: 0,
      memberGroupDefaultRolesSkippedCount: 0,
      memberGroupDefaultNamespaceAdmissionsCount: 0,
      governedUserIds: [],
    }
  }

  const auditUserId = normalizeDirectorySyncAuditUserId(adminUserId)
  const strict = isMultiOrgStrict()
  const existingGroupsResult = await client.query(
    `SELECT id, description
     FROM platform_member_groups
     WHERE description = ANY($1::text[])${strict ? ' AND org_id = $2' : ''}`,
    [plans.map((plan) => plan.marker), ...(strict ? [options.orgId] : [])],
  )
  const groupIdByMarker = new Map<string, string>()
  for (const row of existingGroupsResult.rows) {
    const marker = normalizeText(row.description)
    const groupId = normalizeText(row.id)
    if (marker && groupId) groupIdByMarker.set(marker, groupId)
  }

  let memberGroupsCreatedCount = 0
  let memberGroupsSyncedCount = 0
  let memberGroupMembershipsUpdatedCount = 0

  for (const plan of plans) {
    let groupId = groupIdByMarker.get(plan.marker) ?? ''
    if (!groupId) {
      // Compatibility mode also runs before the migration that adds the column: the fill trigger reads the marker.
      const createdGroupResult = await client.query(
        `INSERT INTO platform_member_groups (
           name, description, created_by, updated_by, created_at, updated_at${strict ? ', org_id' : ''}
         )
         VALUES ($1, $2, $3, $3, NOW(), NOW()${strict ? ', $4' : ''})
         RETURNING id`,
        [plan.name, plan.marker, auditUserId, ...(strict ? [options.orgId] : [])],
      )
      groupId = normalizeText(createdGroupResult.rows[0]?.id)
      if (!groupId) throw new Error('Failed to create projected platform member group')
      groupIdByMarker.set(plan.marker, groupId)
      memberGroupsCreatedCount += 1
    } else {
      await client.query(
        `UPDATE platform_member_groups
         SET name = $2,
             updated_by = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [groupId, plan.name, auditUserId],
      )
    }

    memberGroupsSyncedCount += 1

    const currentMembersResult = await client.query(
      `SELECT user_id
       FROM platform_member_group_members
       WHERE group_id = $1`,
      [groupId],
    )
    const currentMembers = new Set(
      currentMembersResult.rows
        .map((row) => normalizeText(row.user_id))
        .filter(Boolean),
    )
    const desiredMembers = new Set(plan.memberUserIds.map((value) => normalizeText(value)).filter(Boolean))

    // A fetched member may share its provider user id with an older target-side account,
    // yet carry an identity owned by another connection. Keep the older account's existing
    // group memberships until that ambiguity clears, without projecting any new ones.
    const membersToDelete = Array.from(currentMembers).filter((value) =>
      !desiredMembers.has(value) && !preserveMembershipFor.has(value),
    )
    const membersToInsert = Array.from(desiredMembers).filter((value) => !currentMembers.has(value))

    // D21 (Y5a, refute [1]): every subject this projection changes must already be held by the
    // inventory's one sorted statement (its projected-group arm reads the current members; desired
    // members are inventory or newly admitted users). A member who joined the group after the
    // inventory read is refused here, fail-closed like 'resolved after the mutex inventory'; the
    // next run's inventory holds that member.
    const unheldMembers = [...membersToDelete, ...membersToInsert].filter((userId) => !options.heldUserIds.has(userId))
    if (unheldMembers.length > 0) {
      throw new DirectoryConflictError(
        'Directory sync projected member group changed after the mutex inventory; retry the run',
      )
    }
    // D21 (Y5a): one sorted subject bump for every member the projection removes or adds (joining a
    // group that carries a deny row is a revocation), ahead of the multi-row DELETE whose trigger
    // bumps would otherwise land in scan order. Every row is already held, so this waits for nothing.
    await bumpSubjectAuthorizationVersions(client, [...membersToDelete, ...membersToInsert])

    if (membersToDelete.length > 0) {
      await client.query(
        `DELETE FROM platform_member_group_members
         WHERE group_id = $1
           AND user_id = ANY($2::text[])`,
        [groupId, membersToDelete],
      )
    }

    for (const userId of membersToInsert) {
      await client.query(
        `INSERT INTO platform_member_group_members (group_id, user_id, created_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT DO NOTHING`,
        [groupId, userId],
      )
    }

    memberGroupMembershipsUpdatedCount += membersToDelete.length + membersToInsert.length
  }

  const governance = await applyDirectoryProjectedMemberGroupGovernanceInTransaction(client, {
    orgId: options.orgId,
    plans,
    defaultRoleIds: options.defaultRoleIds,
    defaultNamespaces: options.defaultNamespaces,
    adminUserId,
  })

  return {
    memberGroupsCreatedCount,
    memberGroupsSyncedCount,
    memberGroupMembershipsUpdatedCount,
    memberGroupGovernedUserCount: governance.governedUserIds.length,
    memberGroupDefaultRoleAssignmentsCount: governance.defaultRoleAssignmentsCount,
    memberGroupDefaultRolesSkippedCount: governance.defaultRolesSkippedCount,
    memberGroupDefaultNamespaceAdmissionsCount: governance.defaultNamespaceAdmissionsCount,
    governedUserIds: governance.governedUserIds,
  }
}

export async function getDirectoryAccountSummary(accountId: string): Promise<DirectoryIntegrationAccountSummary | null> {
  const normalizedAccountId = normalizeText(accountId)
  if (!normalizedAccountId) throw new DirectoryValidationError('accountId is required')

  const result = await query<DirectoryIntegrationAccountRow>(
    `SELECT
        a.integration_id,
        a.provider,
        a.corp_id,
        a.id AS directory_account_id,
        a.external_user_id,
        a.union_id,
        a.open_id,
        ${buildDirectoryAccountLinkedIdentityOpenIdSql('a')} AS linked_identity_open_id,
        a.external_key,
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
        u.id AS local_user_id,
        u.email AS local_user_email,
        u.username AS local_user_username,
        u.name AS local_user_name,
        COALESCE(array_remove(array_agg(DISTINCT d.full_path), NULL), ARRAY[]::text[]) AS department_paths
     FROM directory_accounts a
     LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
     LEFT JOIN users u ON u.id = l.local_user_id${shownLocalUserCondition()}
     LEFT JOIN directory_account_departments ad ON ad.directory_account_id = a.id
     LEFT JOIN directory_departments d ON d.id = ad.directory_department_id
     WHERE a.id = $1
     GROUP BY
       a.integration_id, a.provider, a.corp_id, a.id, a.external_user_id, a.union_id, a.open_id, a.external_key,
       a.name, a.email, a.mobile, a.is_active, a.updated_at,
       l.link_status, l.match_strategy, l.reviewed_by, l.review_note, l.updated_at,
       u.id, u.email, u.username, u.name`,
    [normalizedAccountId],
  )

  const row = result.rows[0]
  return row ? summarizeDirectoryAccount(row) : null
}

async function resolveDirectoryBindingUser(
  localUserRef: string,
  integrationId: string,
  candidates?: PerConnection<DirectoryBindingUserRow[]>,
): Promise<DirectoryBindingUserRow | null> {
  const ref = normalizeText(localUserRef)
  if (!ref) return null
  const normalizedRef = ref.toLowerCase()
  const normalizedMobile = normalizeMobileIdentifier(ref)
  const params: unknown[] = [ref, normalizedRef, normalizedMobile]
  const members = candidates ? '' : await integrationPeopleCondition(integrationId, params)

  const result = candidates ? {
    rows: (await candidates(integrationId)).filter((row) => row.id === ref
      || row.email?.toLowerCase() === normalizedRef
      || row.username?.toLowerCase() === normalizedRef
      || (row.mobile !== null && normalizeMobileIdentifier(row.mobile) === normalizedMobile)),
  } : await query<DirectoryBindingUserRow>(
    `SELECT id,
            email,
            username,
            mobile,
            name,
            COALESCE(role, 'user') AS role,
            COALESCE(is_active, TRUE) AS is_active
     FROM ${members ? `(SELECT * FROM users WHERE TRUE${members}) users` : 'users'}
     WHERE id = $1
        OR LOWER(email) = $2
        OR LOWER(username) = $2
        OR regexp_replace(mobile, '\\s+', '', 'g') = $3
     ORDER BY
       CASE
         WHEN id = $1 THEN 0
         WHEN LOWER(email) = $2 THEN 1
         WHEN LOWER(username) = $2 THEN 2
         WHEN regexp_replace(mobile, '\\s+', '', 'g') = $3 THEN 3
         ELSE 4
       END
     LIMIT 2`,
    params,
  )

  const idMatch = result.rows.find((row) => row.id === ref)
  if (idMatch) return idMatch

  const distinctUserIds = new Set(result.rows.map((row) => row.id))
  if (distinctUserIds.size > 1) throw new DirectoryValidationError('Local user reference is ambiguous')

  const emailMatches = result.rows.filter((row) => typeof row.email === 'string' && row.email.toLowerCase() === normalizedRef)
  if (emailMatches.length > 1) throw new DirectoryValidationError('Local user reference is ambiguous')
  if (emailMatches.length === 1) return emailMatches[0]

  const usernameMatches = result.rows.filter((row) => typeof row.username === 'string' && row.username.toLowerCase() === normalizedRef)
  if (usernameMatches.length > 1) throw new DirectoryValidationError('Local user reference is ambiguous')
  if (usernameMatches.length === 1) return usernameMatches[0]

  const mobileMatches = result.rows.filter((row) => typeof row.mobile === 'string' && normalizeMobileIdentifier(row.mobile) === normalizedMobile)
  if (mobileMatches.length > 1) throw new DirectoryValidationError('Local user reference is ambiguous')
  return mobileMatches[0] ?? null
}

async function loadDirectoryBindingTargetAccount(directoryAccountId: string): Promise<DirectoryBindingTargetAccountRow | null> {
  const result = await query<DirectoryBindingTargetAccountRow>(
    `SELECT account.id, account.integration_id, account.provider, account.corp_id, account.external_user_id,
            account.union_id, account.open_id,
            ${DIRECTORY_ACCOUNT_LINKED_IDENTITY_OPEN_ID_SQL} AS linked_identity_open_id,
            account.external_key, account.name, account.email, account.mobile, account.is_active
     FROM directory_accounts account
     WHERE account.id = $1
     LIMIT 1`,
    [directoryAccountId],
  )
  return result.rows[0] ?? null
}

/**
 * The prior-HOLDER witness for bind/admit CAS checks — `link_status = 'linked'` on purpose, and
 * this predicate must stay IDENTICAL to the CAS re-reads in
 * `applyDirectoryAccountBindInTransaction` / `createDirectoryAdmittedUserInTransaction`.
 *
 * D5 adversarial review P1: this read used to be status-agnostic while the CAS re-read was
 * linked-scoped. A 'pending' email/mobile match row (the sync loop itself writes
 * `local_user_id` onto 'pending' rows as a match HINT) made the witness non-null, the
 * linked-scoped CAS null, and every manual bind/admit of such an account failed forever with
 * "binding changed; retry" — the retry could never succeed, on precisely the top-ranked bind
 * targets in the review workbench. A pending hint is not a holder: it never activated
 * membership, holds nothing to deactivate, and must neither trip the CAS nor be shown as
 * `previousLocalUser`.
 */
async function loadDirectoryLinkedUser(directoryAccountId: string): Promise<DirectoryAccountLinkedUserRow | null> {
  const result = await query<DirectoryAccountLinkedUserRow>(
    `SELECT l.local_user_id,
            u.email AS local_user_email,
            u.username AS local_user_username,
            u.name AS local_user_name
     FROM directory_account_links l
     LEFT JOIN users u ON u.id = l.local_user_id
     WHERE l.directory_account_id = $1
       AND l.link_status = 'linked'
     LIMIT 1`,
    [directoryAccountId],
  )
  return result.rows[0] ?? null
}

export async function listDirectoryIntegrationAccounts(
  integrationId: string,
  pagination: { limit: number; offset: number },
  search?: string,
): Promise<{ items: DirectoryIntegrationAccountSummary[]; total: number }> {
  const normalizedIntegrationId = normalizeText(integrationId)
  if (!normalizedIntegrationId) throw new DirectoryValidationError('integrationId is required')

  const normalizedSearch = normalizeText(search)
  const values: unknown[] = [normalizedIntegrationId]
  const where: string[] = ['a.integration_id = $1']

  if (normalizedSearch) {
    values.push(`%${normalizedSearch}%`)
    where.push(`(
      a.name ILIKE $${values.length}
      OR COALESCE(a.email, '') ILIKE $${values.length}
      OR COALESCE(a.mobile, '') ILIKE $${values.length}
      OR a.external_user_id ILIKE $${values.length}
      OR COALESCE(a.union_id, '') ILIKE $${values.length}
      OR COALESCE(a.open_id, '') ILIKE $${values.length}
      OR COALESCE(u.email, '') ILIKE $${values.length}
      OR COALESCE(u.name, '') ILIKE $${values.length}
      OR COALESCE(u.id, '') ILIKE $${values.length}
    )`)
  }

  const whereSql = where.join(' AND ')
  const countValues = [...values]
  const listValues = [...values, pagination.limit, pagination.offset]
  const exactIdFirst = normalizedSearch ? `(a.external_user_id = $${listValues.length + 1}) DESC, ` : ''
  if (normalizedSearch) listValues.push(normalizedSearch)

  const [countResult, rowsResult] = await Promise.all([
    query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM directory_accounts a
       LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
       LEFT JOIN users u ON u.id = l.local_user_id${shownLocalUserCondition()}
       WHERE ${whereSql}`,
      countValues,
    ),
    query<DirectoryIntegrationAccountRow>(
      `SELECT
          a.integration_id,
          a.provider,
          a.corp_id,
          a.id AS directory_account_id,
          a.external_user_id,
          a.union_id,
          a.open_id,
          ${buildDirectoryAccountLinkedIdentityOpenIdSql('a')} AS linked_identity_open_id,
          a.external_key,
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
          u.id AS local_user_id,
          u.email AS local_user_email,
          u.username AS local_user_username,
          u.name AS local_user_name,
          COALESCE(array_remove(array_agg(DISTINCT d.full_path), NULL), ARRAY[]::text[]) AS department_paths
       FROM directory_accounts a
       LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
       LEFT JOIN users u ON u.id = l.local_user_id${shownLocalUserCondition()}
       LEFT JOIN directory_account_departments ad ON ad.directory_account_id = a.id
       LEFT JOIN directory_departments d ON d.id = ad.directory_department_id
       WHERE ${whereSql}
       GROUP BY
         a.integration_id, a.provider, a.corp_id, a.id, a.external_user_id, a.union_id, a.open_id, a.external_key,
         a.name, a.email, a.mobile, a.is_active, a.updated_at,
         l.link_status, l.match_strategy, l.reviewed_by, l.review_note, l.updated_at,
         u.id, u.email, u.username, u.name
       ORDER BY ${exactIdFirst}a.is_active DESC, a.name ASC, a.external_user_id ASC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      listValues,
    ),
  ])

  return {
    items: rowsResult.rows.map(summarizeDirectoryAccount),
    total: Number(countResult.rows[0]?.total ?? 0),
  }
}

export async function listDirectoryIntegrationDepartments(
  integrationId: string,
): Promise<{ items: DirectoryDepartmentSummary[]; total: number }> {
  const normalizedIntegrationId = normalizeText(integrationId)
  if (!normalizedIntegrationId) throw new DirectoryValidationError('integrationId is required')

  const result = await query<DirectoryDepartmentSummaryRow>(
    `SELECT
        d.id AS directory_department_id,
        d.integration_id,
        d.provider,
        d.external_department_id,
        d.external_parent_department_id,
        d.name,
        d.full_path,
        d.order_index,
        d.is_active,
        d.last_seen_at,
        d.updated_at,
        COUNT(DISTINCT ad.directory_account_id) FILTER (WHERE a.is_active = true) AS account_count,
        COUNT(DISTINCT ad.directory_account_id) FILTER (
          WHERE a.is_active = true
            AND l.local_user_id IS NOT NULL
            AND COALESCE(l.link_status, '') = 'linked'
        ) AS linked_account_count,
        COUNT(DISTINCT child.id) FILTER (WHERE child.is_active = true) AS child_count
     FROM directory_departments d
     LEFT JOIN directory_account_departments ad ON ad.directory_department_id = d.id
     LEFT JOIN directory_accounts a ON a.id = ad.directory_account_id
     LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
     LEFT JOIN directory_departments child
       ON child.integration_id = d.integration_id
      AND child.external_parent_department_id = d.external_department_id
     WHERE d.integration_id = $1
     GROUP BY
       d.id, d.integration_id, d.provider, d.external_department_id, d.external_parent_department_id,
       d.name, d.full_path, d.order_index, d.is_active, d.last_seen_at, d.updated_at
     ORDER BY d.is_active DESC, COALESCE(d.full_path, d.name) ASC, d.order_index ASC, d.external_department_id ASC`,
    [normalizedIntegrationId],
  )

  const items = result.rows.map(summarizeDirectoryDepartment)
  return {
    items,
    total: items.length,
  }
}

export async function bindDirectoryAccount(
  directoryAccountId: string,
  input: DirectoryAccountBindInput,
  /** Of a batch: the members its items may mean. */
  candidates?: PerConnection<DirectoryBindingUserRow[]>,
): Promise<DirectoryAccountMutationResult> {
  const normalizedAccountId = normalizeText(directoryAccountId)
  const normalizedLocalUserRef = normalizeText(input.localUserRef)
  const normalizedAdminUserId = normalizeText(input.adminUserId)
  const enableDingTalkGrant = input.enableDingTalkGrant !== false

  if (!normalizedAccountId) throw new DirectoryValidationError('directoryAccountId is required')
  if (!normalizedLocalUserRef) throw new DirectoryValidationError('localUserRef is required')
  if (!normalizedAdminUserId) throw new DirectoryValidationError('adminUserId is required')

  const [account, previousLinkedUser] = await Promise.all([
    loadDirectoryBindingTargetAccount(normalizedAccountId),
    loadDirectoryLinkedUser(normalizedAccountId),
  ])
  if (!account) throw new DirectoryNotFoundError('Directory account not found')

  if (!buildDingTalkIdentityExternalKey(account.corp_id, account.open_id, account.union_id)) {
    throw new DirectoryValidationError('Directory account is missing DingTalk openId/unionId and cannot be pre-bound for DingTalk login')
  }
  assertDirectoryAccountCanEnableDingTalkGrant(account, enableDingTalkGrant)

  const localUser = await resolveDirectoryBindingUser(normalizedLocalUserRef, account.integration_id, candidates)
  if (!localUser) {
    if (isMultiOrgStrict()) throw new AccountLinkRefusedError('PRINCIPAL_NOT_IN_ORG')
    throw new DirectoryNotFoundError('Local user not found')
  }
  const expectedPriorLocalUserId = previousLinkedUser?.local_user_id ?? null

  // O2-S2: binds write users-adjacent recovery-authority state under the access-graph
  // mutex — marker 40001 → named retryable RecoveryConflictError; other errors unchanged.
  await translateRecoveryConflict(() => transaction(async (client) => {
    // The target and the prior holder, both read before the transaction, are declared before any lock.
    await declareUsersForAccessGraphWrite(client, [
      localUser.id,
      ...(expectedPriorLocalUserId ? [expectedPriorLocalUserId] : []),
    ])
    const lockedUsers = await lockUsersForAccessGraphWrite(client, [
      localUser.id,
      ...(expectedPriorLocalUserId ? [expectedPriorLocalUserId] : []),
    ])
    const lockedTargetUser = lockedUsers.get(localUser.id)
    if (!lockedTargetUser || !lockedTargetUser.isActive) {
      throw new DirectoryConflictError('Local user is no longer active; retry the operation')
    }
    if (expectedPriorLocalUserId && !lockedUsers.has(expectedPriorLocalUserId)) {
      throw new DirectoryConflictError('Directory account binding changed; retry the operation')
    }
    await applyDirectoryAccountBindInTransaction(client, {
      normalizedAccountId,
      normalizedAdminUserId,
      enableDingTalkGrant,
      localUser: lockedTargetUser,
      proof: input.proof,
      expectedPriorLocalUserId,
    })
  }))

  const summary = await getDirectoryAccountSummary(normalizedAccountId)
  if (!summary) {
    throw new Error('Directory account bound but summary reload failed')
  }

  return {
    account: summary,
    previousLocalUser: previousLinkedUser?.local_user_id
      ? {
        id: previousLinkedUser.local_user_id,
        email: previousLinkedUser.local_user_email,
        name: previousLinkedUser.local_user_name,
      }
      : null,
  }
}

export async function admitDirectoryAccountUser(
  directoryAccountId: string,
  input: DirectoryAccountManualAdmissionInput,
  beforeCreate?: (client: import('../auth/user-access-transaction').UserAccessTransactionClient) => Promise<void>,
): Promise<DirectoryAccountManualAdmissionResult> {
  const normalizedAccountId = normalizeText(directoryAccountId)
  const normalizedAdminUserId = normalizeText(input.adminUserId)
  const cleanName = sanitizeDirectoryAdmissionName(input.name)
  const cleanEmail = sanitizeDirectoryAdmissionEmail(input.email)
  const cleanUsername = sanitizeDirectoryAdmissionUsername(input.username)
  const cleanMobile = sanitizeDirectoryAdmissionMobile(input.mobile)
  const requestedPassword = normalizeText(input.password)
  const pendingMode = admissionWaitsForActivation()
  // Pending create: never grant DingTalk login; credentials deferred to T3 activate.
  const enableDingTalkGrant = pendingMode ? false : input.enableDingTalkGrant !== false

  if (!normalizedAccountId) throw new DirectoryValidationError('directoryAccountId is required')
  if (!normalizedAdminUserId) throw new DirectoryValidationError('adminUserId is required')
  if (!cleanName || (!cleanEmail && !cleanUsername && !cleanMobile)) {
    throw new DirectoryValidationError('name and at least one account identifier (email, username, or mobile) are required')
  }
  if (cleanName.length < 2 || cleanName.length > 100) throw new DirectoryValidationError('Name must be between 2 and 100 characters')
  if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw new DirectoryValidationError('Invalid email format')
  // #6259: shared login-name rule (auth/login-name-rule.ts); LoginNameRuleError keeps the English
  // message byte-identical, and the admit-user route maps the type to 400 INVALID_USERNAME.
  assertLoginName(cleanUsername)

  // Pending: ignore any requested password — unusable hash only (no temp credentials).
  let generatedPassword: string | null = null
  let passwordHash: string
  let mustChangePassword = false
  if (pendingMode) {
    passwordHash = await buildUnusablePasswordHash()
  } else {
    generatedPassword = requestedPassword || generateDirectoryAdmissionTemporaryPassword()
    mustChangePassword = requestedPassword.length === 0
    const passwordValidation = validatePassword(generatedPassword)
    if (!passwordValidation.valid) {
      // #6259: typed so the admit-user route answers 400 PASSWORD_POLICY_FAILED; message unchanged.
      throw new PasswordPolicyError(passwordValidation.errors, passwordValidation.reasons)
    }
    passwordHash = await bcrypt.hash(generatedPassword, getBcryptSaltRounds())
  }

  const [account, previousLinkedUser] = await Promise.all([
    loadDirectoryBindingTargetAccount(normalizedAccountId),
    loadDirectoryLinkedUser(normalizedAccountId),
  ])
  if (!account) throw new DirectoryNotFoundError('Directory account not found')

  if (!buildDingTalkIdentityExternalKey(account.corp_id, account.open_id, account.union_id)) {
    throw new DirectoryValidationError('Directory account is missing DingTalk openId/unionId and cannot be pre-bound for DingTalk login')
  }
  assertDirectoryAccountCanEnableDingTalkGrant(account, enableDingTalkGrant)

  let userId = ''

  // O2-S2: admission INSERTs a users row — a recovery-authority table. Marker 40001 →
  // named retryable RecoveryConflictError; other errors unchanged.
  await translateRecoveryConflict(() => transaction(async (client) => {
    // The prior holder, read before the transaction, is declared before any lock. The admitted user
    // is created inside the transaction and has no key before it exists.
    if (previousLinkedUser?.local_user_id) await declareUsersForAccessGraphWrite(client, [previousLinkedUser.local_user_id])
    if (beforeCreate) await beforeCreate(client)
    const created = await createDirectoryAdmittedUserInTransaction(client, {
      account,
      adminUserId: normalizedAdminUserId,
      name: cleanName,
      email: cleanEmail || null,
      username: cleanUsername,
      mobile: cleanMobile,
      passwordHash,
      mustChangePassword,
      enableDingTalkGrant,
      expectedPriorLocalUserId: previousLinkedUser?.local_user_id ?? null,
    })
    userId = created.userId
  }))

  // Pending: never issue invite or temporary password (T3 owns activation credentials).
  let resolvedInviteToken: string | null = null
  if (!pendingMode && cleanEmail) {
    resolvedInviteToken = issueInviteToken({
      userId,
      email: cleanEmail,
      presetId: null,
    })
    await recordInvite({
      userId,
      email: cleanEmail,
      presetId: null,
      productMode: 'platform',
      roleId: null,
      invitedBy: normalizedAdminUserId,
      inviteToken: resolvedInviteToken,
    })
  }

  const summary = await getDirectoryAccountSummary(normalizedAccountId)
  if (!summary) {
    throw new Error('Directory account bound but summary reload failed')
  }

  const isActive = !pendingMode
  const returnTempPassword = !pendingMode && requestedPassword.length === 0 && generatedPassword
    ? generatedPassword
    : undefined

  // Pending: no misleading onboarding (no usable password, cannot login until T3 activate).
  const onboarding = pendingMode
    ? null
    : buildOnboardingPacket({
      email: cleanEmail || null,
      accountLabel: resolveDirectoryAdmissionAccountLabel({
        email: cleanEmail || null,
        username: cleanUsername,
        mobile: cleanMobile,
        userId,
      }),
      temporaryPassword: returnTempPassword ?? null,
      preset: null,
      inviteToken: resolvedInviteToken,
    })

  return {
    account: summary,
    previousLocalUser: previousLinkedUser?.local_user_id
      ? {
        id: previousLinkedUser.local_user_id,
        email: previousLinkedUser.local_user_email,
        name: previousLinkedUser.local_user_name,
      }
      : null,
    user: {
      id: userId,
      email: cleanEmail || null,
      username: cleanUsername,
      name: cleanName,
      mobile: cleanMobile,
      role: 'user',
      is_active: isActive,
    },
    temporaryPassword: returnTempPassword,
    inviteToken: resolvedInviteToken,
    // When pending, onboarding is null — callers must not invent temp-password messaging.
    onboarding,
    // Actual grant applied (pending forces false).
    enableDingTalkGrantApplied: enableDingTalkGrant,
    activationStatus: pendingMode ? 'pending_activation' : 'activated',
  }
}

export async function unbindDirectoryAccount(
  directoryAccountId: string,
  input: DirectoryAccountUnbindInput,
): Promise<DirectoryAccountMutationResult> {
  const normalizedAccountId = normalizeText(directoryAccountId)
  const normalizedAdminUserId = normalizeText(input.adminUserId)
  const disableDingTalkGrant = input.disableDingTalkGrant === true

  if (!normalizedAccountId) throw new DirectoryValidationError('directoryAccountId is required')
  if (!normalizedAdminUserId) throw new DirectoryValidationError('adminUserId is required')

  let previousLinkedUser: DirectoryAccountLinkedUserRow | null = null

  // O2-S2: unbind writes users / deprovision evidence under the access-graph mutex —
  // marker 40001 → named retryable RecoveryConflictError; other errors unchanged.
  // The holder of the binding is read before the transaction so that it can be declared as the first
  // lock of it. Inside the transaction the holder is read again: another holder by then stops the
  // unbind, which is made again.
  // The same read as inside the transaction, whatever the status of the link.
  const declaredHolder = await query<{ local_user_id: string | null }>(
    `SELECT l.local_user_id
       FROM directory_account_links l
      WHERE l.directory_account_id = $1
      LIMIT 1`,
    [normalizedAccountId],
  )
  const declaredLocalUserId = declaredHolder.rows[0]?.local_user_id ?? null
  await translateRecoveryConflict(() => transaction(async (client) => {
    if (declaredLocalUserId) await declareUsersForAccessGraphWrite(client, [declaredLocalUserId])
    // This unlocked read is only an expected-holder snapshot. The first row lock is still the
    // canonical users row; after it is held, the account/link are locked and re-read. A mismatch
    // fails closed instead of modifying an unprotected replacement holder.
    const expectedLinkedUserResult = await client.query(
      `SELECT l.local_user_id,
              u.email AS local_user_email,
              u.username AS local_user_username,
              u.name AS local_user_name
         FROM directory_account_links l
         LEFT JOIN users u ON u.id = l.local_user_id
        WHERE l.directory_account_id = $1
        LIMIT 1`,
      [normalizedAccountId],
    )
    const expectedLinkedUser =
      (expectedLinkedUserResult.rows[0] as DirectoryAccountLinkedUserRow | undefined)
      ?? null
    const expectedLocalUserId = expectedLinkedUser?.local_user_id ?? null
    if (expectedLocalUserId !== declaredLocalUserId) {
      throw new DirectoryConflictError('Directory account binding changed; retry the operation')
    }
    if (expectedLocalUserId) {
      const lockedUsers = await lockUsersForAccessGraphWrite(client, [expectedLocalUserId])
      if (!lockedUsers.has(expectedLocalUserId)) {
        throw new DirectoryConflictError('Directory account binding changed; retry the operation')
      }
    }
    const account = await lockAuthoritativeDirectoryBindingAccount(client, normalizedAccountId)
    if (!account) throw new DirectoryNotFoundError('Directory account not found')
    const identityExternalKey = buildDingTalkIdentityExternalKey(
      account.corp_id,
      account.open_id,
      account.union_id,
    )

    const linkedUserLockResult = await client.query(
      `SELECT l.local_user_id,
              u.email AS local_user_email,
              u.username AS local_user_username,
              u.name AS local_user_name
       FROM directory_account_links l
       LEFT JOIN users u ON u.id = l.local_user_id
       WHERE l.directory_account_id = $1
       FOR UPDATE OF l
       LIMIT 1`,
      [normalizedAccountId],
    )
    previousLinkedUser = (linkedUserLockResult.rows[0] as DirectoryAccountLinkedUserRow | undefined) ?? null
    if ((previousLinkedUser?.local_user_id ?? null) !== expectedLocalUserId) {
      throw new DirectoryConflictError('Directory account binding changed; retry the operation')
    }

    let strictGrantIds: readonly string[] = []
    if (previousLinkedUser?.local_user_id) {
      const candidateIdentityParams: unknown[] = [
        account.provider,
        previousLinkedUser.local_user_id,
      ]
      const identityMatchClauses: string[] = []

      if (identityExternalKey) {
        candidateIdentityParams.push(identityExternalKey)
        identityMatchClauses.push(`external_key = $${candidateIdentityParams.length}`)
      }
      if (normalizeText(account.external_key) && account.external_key !== identityExternalKey) {
        candidateIdentityParams.push(account.external_key)
        identityMatchClauses.push(`external_key = $${candidateIdentityParams.length}`)
      }
      if (normalizeText(account.open_id)) {
        candidateIdentityParams.push(account.open_id)
        identityMatchClauses.push(`provider_open_id = $${candidateIdentityParams.length}`)
      }
      if (normalizeText(account.union_id)) {
        candidateIdentityParams.push(account.union_id)
        identityMatchClauses.push(`provider_union_id = $${candidateIdentityParams.length}`)
      }

      if (identityMatchClauses.length > 0) {
        const identityCandidates = await client.query(
          `SELECT id::text AS id, corp_id
           FROM user_external_identities
           WHERE provider = $1
             AND local_user_id = $2
             AND (${identityMatchClauses.join(' OR ')})
           FOR UPDATE`,
          candidateIdentityParams,
        )
        if (identityCandidates.rows.some((row) => normalizeText(row.corp_id) !== account.corp_id)) {
          throw new DirectoryConflictError('Directory identity tenant scope is inconsistent; repair it before unbinding')
        }
        const candidateIds = identityCandidates.rows
          .map((row) => normalizeText(row.id))
          .filter(Boolean)
        if (candidateIds.length > 0) {
          const removed = await completeIdentityDeletion(client, {
            userId: previousLinkedUser.local_user_id,
            identityIds: candidateIds,
            actorId: normalizedAdminUserId,
            reason: 'admin_unbind',
          })
          strictGrantIds = removed.grantIds
          await client.query(
            `DELETE FROM user_external_identities
             WHERE id = ANY($1::uuid[])`,
            [candidateIds],
          )
        }
      }

      if (disableDingTalkGrant) {
        await client.query(
          `INSERT INTO user_external_auth_grants (provider, local_user_id, enabled, granted_by, created_at, updated_at)
           VALUES ($1, $2, FALSE, $3, NOW(), NOW())
           ON CONFLICT (provider, local_user_id)
           DO UPDATE SET enabled = FALSE, granted_by = EXCLUDED.granted_by, updated_at = NOW()`,
          [account.provider, previousLinkedUser.local_user_id, normalizedAdminUserId],
        )
      }
      const revokeCredentials = credentialRevocationFlagOn()
      const clear = revokeCredentials && !await otherDirectorySourceRemains(client, {
        userId: previousLinkedUser.local_user_id,
        exceptAccountId: normalizedAccountId,
      })
      const noMethod = revokeCredentials && !clear && await noRemainingLoginMethod(client, {
        userId: previousLinkedUser.local_user_id,
        departedConnectionId: account.integration_id,
      })
      await sealExactAndCredentialSessions(client, {
        userId: previousLinkedUser.local_user_id,
        actorId: normalizedAdminUserId,
        reason: 'directory-admin-unbind',
        grantIds: strictGrantIds,
        legs: selectCredentialLegs({
          surface: 'linked_admin_unbind',
          closesAuthorization: disableDingTalkGrant,
          strict: strictGrantIds.length > 0,
          clear,
          noMethod,
        }, revokeCredentials),
      })
    }

    await client.query(
      `INSERT INTO directory_account_links (
         directory_account_id, local_user_id, link_status, match_strategy, reviewed_by, review_note, created_at, updated_at
       )
       VALUES ($1, NULL, 'unmatched', 'manual_unbound', $2, 'unbound by admin', NOW(), NOW())
       ON CONFLICT (directory_account_id)
       DO UPDATE SET
         local_user_id = NULL,
         link_status = EXCLUDED.link_status,
         match_strategy = EXCLUDED.match_strategy,
         reviewed_by = EXCLUDED.reviewed_by,
         review_note = EXCLUDED.review_note,
         updated_at = NOW()`,
      [normalizedAccountId, normalizedAdminUserId],
    )

    // W4-PRE-1b item B: the account was just severed from `previousLinkedUser` — deactivate
    // their membership in THIS org (org-scoped sibling check) unless they hold another active
    // linked directory account here. Runs in the SAME transaction as the link severance above.
    if (previousLinkedUser?.local_user_id) {
      const orgId = await resolveDirectoryAccountOrgId(client, account.integration_id)
      await deactivateUserOrgMembershipIfNoOtherActiveBinding(client, {
        userId: previousLinkedUser.local_user_id,
        orgId,
      })
      await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
        userIds: [previousLinkedUser.local_user_id],
        actorId: normalizedAdminUserId,
        reason: 'directory account unbound by an administrator',
      })
    }
  }))

  const summary = await getDirectoryAccountSummary(normalizedAccountId)
  if (!summary) {
    throw new Error('Directory account unbound but summary reload failed')
  }

  return {
    account: summary,
    previousLocalUser: previousLinkedUser?.local_user_id
      ? {
        id: previousLinkedUser.local_user_id,
        email: previousLinkedUser.local_user_email,
        name: previousLinkedUser.local_user_name,
      }
      : null,
  }
}
