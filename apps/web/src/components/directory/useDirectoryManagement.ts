import { readDirectoryBindingReceipt, type ReviewBindingsOutcome } from './directoryBindingReceipt'
import { canCopyText, copyText } from '../../utils/clipboard'
import { formatDirectoryRunChanges } from './directoryRunChangeSummary'
import {
  type AutoAdmissionOnboardingPacket,
  type OnboardingPacket,
  checkAutoAdmissionPackets,
  confirmedSyncRunId,
  matchIntakeAccount,
  syncRefusalMessage,
} from './directorySyncReceipt'
import { type InjectionKey, computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import { presentRoleTitle } from '../../views/builtinCatalogPresentation'
import {
  buildMemberGroupNamespaceOptions,
  buildMemberGroupRoleOptions,
  isRoleRejectedAsMemberGroupDefault,
  normalizeDirectoryRoleCatalog,
  type DirectoryPickerOption,
  type DirectoryRoleCatalogItem,
} from '../../views/directoryConfigPickerOptions'
import { adminAccessRefusalMessage } from '../../utils/adminAccessRefusal'
import { useDirectoryFetch } from './useDirectoryFetch'
import { describeCreateUserError, getCreateUserRuleHints } from '../../utils/createUserValidationCopy'
import { useWorkNotificationTest } from './workNotificationTest'
import {
  DINGTALK_REDIRECT_URI_REQUIREMENT,
  formatDingTalkLoginEnvList,
  readDingTalkMissingEnv,
  requirementForDingTalkReason,
} from '../../utils/dingtalkLoginConfig'
import { subscribeToLocationChanges } from '../../utils/browserLocation'
import { validSyncPreview, type DirectorySyncPreview } from './directorySyncPreview'

export type { DirectoryIntakePreviewMember } from './directorySyncPreview'

export function useDirectoryManagement() {
const apiFetch = useDirectoryFetch()

type DirectoryIntegration = {
  provider: string
  orgId?: string
  id: string
  name: string
  corpId: string
  status: string
  syncEnabled: boolean
  scheduleCron: string | null
  scheduleTimezone?: string | null
  defaultDeprovisionPolicy: string
  lastSyncAt: string | null
  lastSuccessAt: string | null
  lastError: string | null
  config: {
    connectionDisabled?: true
    corpName?: string | null
    appName?: string | null
    identityStatus?: 'unverified' | 'verified' | 'mismatch'
    identityVerification?: { appCorpId: string; appCorpName: string; checkedAt: string } | null
    appKey: string
    appSecretConfigured: boolean
    workNotificationAgentIdConfigured?: boolean
    approvalCardLinkSecretConfigured?: boolean
    approvalCardPublicAppUrl?: string | null
    rootDepartmentId: string
    baseUrl: string | null
    pageSize: number
    admissionMode: 'manual_only' | 'auto_for_scoped_departments'
    admissionDepartmentIds: string[]
    excludeDepartmentIds: string[]
    memberGroupSyncMode: 'disabled' | 'sync_scoped_departments'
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

type DirectoryRun = {
  id: string
  integrationId?: string
  status: string
  startedAt: string
  finishedAt: string | null
  stats: Record<string, unknown>
  errorMessage: string | null
}

type DirectoryObservationStatus =
  | 'disabled'
  | 'missing_cron'
  | 'invalid_cron'
  | 'awaiting_first_run'
  | 'scheduler_observed'
  | 'configured_no_runs'
  | 'manual_only'
  | 'auto_observed'

type DirectoryScheduleRun = {
  id: string
  status: string
  startedAt: string
  finishedAt: string | null
  stats: Record<string, unknown>
  errorMessage: string | null
  triggeredBy: string | null
  triggerSource: string
  createdAt: string
  updatedAt: string
}

type DirectoryScheduleSnapshot = {
  integrationId: string
  syncEnabled: boolean
  scheduleCron: string | null
  cronValid: boolean
  nextExpectedRunAt: string | null
  lastRun: DirectoryScheduleRun | null
  lastManualRun: DirectoryScheduleRun | null
  lastAutomaticRun: DirectoryScheduleRun | null
  observationStatus: DirectoryObservationStatus
  observationMessage: string
}

type DirectoryAlertFilter = 'all' | 'pending' | 'acknowledged'
type DirectoryDepartmentScopeFilter = 'all' | 'configured' | 'issues' | 'inactive' | 'unlinked' | 'staleBatch' | DirectoryDepartmentTargetField

type DirectorySyncAlert = {
  id: string
  integrationId: string
  runId: string | null
  level: 'info' | 'warning' | 'error'
  code: string
  message: string
  details: Record<string, unknown> | null
  createdAt: string
  acknowledgedAt: string | null
  acknowledgedBy: string | null
}

type DirectoryReviewItemFilter = 'all' | 'pending_binding' | 'inactive_linked' | 'missing_identifier'

type DirectoryReviewItem = {
  kind: DirectoryReviewItemFilter
  reason: string
  account: DirectoryAccount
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

type DirectoryBindingRecommendationReason = 'pending_link' | 'email' | 'mobile'
type DirectoryBindingRecommendationStatusCode =
  | 'recommended'
  | 'no_exact_match'
  | 'ambiguous_exact_match'
  | 'pending_link_conflict'
  | 'linked_user_conflict'
  | 'external_identity_conflict'

type PendingBindingView = 'all' | 'recommended' | 'manual'
type PendingBindingManualReasonFilter = 'all' | 'no_exact_match' | 'conflict'
type ReviewBatchProgressKind = 'bind' | 'recommend' | 'admit' | 'unbind'
type ReviewBatchProgressPhase = 'submitting' | 'refreshing' | 'completed' | 'failed'

type ReviewBatchProgress = {
  kind: ReviewBatchProgressKind
  phase: ReviewBatchProgressPhase
  total: number
  applied: number
  message: string
}

type DirectoryBindingRecommendation = {
  localUser: LocalUserOption
  reasons: DirectoryBindingRecommendationReason[]
}

type DirectoryBindingRecommendationStatus = {
  code: DirectoryBindingRecommendationStatusCode
  message: string
}

type DirectoryAccount = {
  id: string
  integrationId: string
  provider: string
  corpId: string | null
  externalUserId: string
  unionId: string | null
  openId: string | null
  /**
   * Server-computed with the SAME predicate the bind/admit grant check runs (own openId, else the
   * openId a DingTalk login recorded for the same corp+unionId). Missing ⇒ treated as not grantable.
   */
  grantOpenIdAvailable?: boolean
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
    username?: string | null
    name: string | null
  } | null
  departmentPaths: string[]
}

type DirectoryDepartment = {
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

type DirectoryDepartmentTreeRow = DirectoryDepartment & {
  depth: number
}

type DirectoryDepartmentTargetField = 'admission' | 'exclude' | 'memberGroup'

type DirectoryDepartmentReferenceIssue = {
  key: string
  field: DirectoryDepartmentTargetField
  fieldLabel: string
  kind: 'missing' | 'inactive'
  departmentId: string
  departmentName: string
}

type DirectoryDepartmentScopeChange = {
  field: DirectoryDepartmentTargetField
  fieldLabel: string
  added: string[]
  removed: string[]
}

type LocalUserOption = {
  id: string
  email: string | null
  username?: string | null
  name: string | null
  mobile?: string | null
  role: string
  is_active: boolean
}

type ManualAdmissionDraft = {
  name: string
  email: string
  username: string
  mobile: string
}

type ManualAdmissionResult = {
  accountId: string
  accountName: string
  integrationId: string
  integrationName?: string
  userId: string
  userName: string
  email: string | null
  username: string | null
  mobile: string
  temporaryPassword: string
  onboarding: OnboardingPacket | null
  bound: boolean
  bindError: string
  mobileBackfilled: boolean
  mobileBackfillError: string
}

type InitialDirectoryNavigation = {
  integrationId: string
  accountId: string
  source: string
  userId: string
}

type DirectoryRouteNavigationFailureNotice = {
  kind: 'missing_integration' | 'missing_account'
  message: string
  targetIntegrationId: string
  targetAccountId: string
  currentIntegrationName: string
}

type TestResult = {
  rootDepartmentId: string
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
  summary?: {
    code: string
    title: string
    nextAction: string
  }
  warnings: string[]
}

type DirectoryDraft = {
  appName: string
  corpName: string
  name: string
  corpId: string
  appKey: string
  appSecret: string
  workNotificationAgentId: string
  workNotificationTestUserId: string
  approvalCardPublicAppUrl: string
  rootDepartmentId: string
  baseUrl: string
  pageSize: number
  admissionMode: 'manual_only' | 'auto_for_scoped_departments'
  admissionDepartmentIdsText: string
  excludeDepartmentIdsText: string
  memberGroupSyncMode: 'disabled' | 'sync_scoped_departments'
  memberGroupDepartmentIdsText: string
  memberGroupDefaultRoleIdsText: string
  memberGroupDefaultNamespacesText: string
  status: string
  scheduleCron: string
  defaultDeprovisionPolicy: string
  syncEnabled: boolean
}

const integrations = ref<DirectoryIntegration[]>([])
const integrationsLoaded = ref(false)
const integrationsLoadError = ref(false)
const runs = ref<DirectoryRun[]>([])
const accounts = ref<DirectoryAccount[]>([])
const departments = ref<DirectoryDepartment[]>([])
const scheduleSnapshot = ref<DirectoryScheduleSnapshot | null>(null)
const alerts = ref<DirectorySyncAlert[]>([])
const reviewItems = ref<DirectoryReviewItem[]>([])
const accountsSectionRef = ref<HTMLElement | null>(null)
const accountPageSizeOptions = [25, 50, 100]
const accountPage = ref(1)
const accountPageSize = ref(25)
const accountTotal = ref(0)
const focusedAccountId = ref('')
const pendingFocusedAccountScroll = ref(false)
const selectedIntegrationId = ref('')
let directoryContextVersion = 0
// One-shot results follow this counter. It moves only when the selected integration changes,
// a new draft replaces that selection, or the view unmounts. A tab change or a deep-link
// query update on the same integration leaves an in-flight result in place.
let directorySelectionVersion = 0
let integrationListVersion = 0
let directoryViewActive = true
const MEMBER_REFRESH_RETRY_MESSAGE = '刷新当前成员失败，请重试'
type MemberRefreshSection = 'accounts' | 'review'
const memberRefreshRows = ref<Record<string, 'pending' | 'error'>>({})
const directoryTabs = [
  { id: 'overview', label: '概览' },
  { id: 'accounts', label: '成员账号' },
  { id: 'organization', label: '组织架构' },
  { id: 'review', label: '待处理' },
  { id: 'sync', label: '同步与运行' },
  { id: 'settings', label: '设置' },
] as const
type DirectoryTab = typeof directoryTabs[number]['id']
const activeDirectoryTab = ref<DirectoryTab>(readDirectoryTab())

function onDirectoryRoute(): boolean {
  return typeof window !== 'undefined'
    && window.location.pathname.replace(/\/$/, '').toLowerCase() === `${import.meta.env.BASE_URL}admin/directory`.toLowerCase()
}

function readDirectoryTab(): DirectoryTab {
  if (!onDirectoryRoute()) return 'overview'
  const params = new URL(window.location.href).searchParams
  if (params.get('accountId')?.trim()) return 'accounts'
  const requested = params.get('tab')
  return directoryTabs.find((tab) => tab.id === requested)?.id ?? 'overview'
}

function setDirectoryTab(tab: DirectoryTab) {
  activeDirectoryTab.value = tab
  if (!onDirectoryRoute()) return
  const url = new URL(window.location.href)
  url.searchParams.set('tab', tab)
  if (tab !== 'accounts') url.searchParams.delete('accountId')
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
}
const loading = ref(false)
const loadingRuns = ref(false)
const runsLoadFailed = ref(false)
const loadingSchedule = ref(false)
const loadingAlerts = ref(false)
const loadingReviewItems = ref(false)
const reviewReadFailure = ref<'initial' | 'append' | null>(null)
const loadingMoreReviewItems = ref(false)
const loadingAccounts = ref(false)
const loadingDepartments = ref(false)
const busy = ref(false)
const approvalCardBusy = ref(false)
// Wave 2 async-sync UI state. `previewBusy` is deliberately its OWN flag (a preview does a
// full DingTalk pull — it must not silently block/unblock the global `busy` actions).
const previewBusy = ref(false)
const previewResult = ref<DirectorySyncPreview | null>(null)
let previewScopeVersion = 0
const unconfirmedPreviewRuns = new Set<string>()
const PREVIEW_SUCCESS_MESSAGE = '同步预览已生成（未写入任何数据）'
const pendingAsyncLaunches = ref(new Map<symbol, string>())
const asyncSyncBusy = computed(() => pendingAsyncLaunches.value.size > 0)
let asyncSyncConfirming = false
/** Non-empty exactly while this tab is polling a background sync run it started. */
const pollingRunId = ref('')
const previewBlockedBySync = computed(() => pollingRunId.value !== ''
  || [...pendingAsyncLaunches.value.values()].includes(selectedIntegrationId.value))
const syncWriteUnavailable = computed(() => busy.value || !selectedIntegration.value
  || selectedIntegration.value.config.connectionDisabled === true)
const manualSyncBlocked = computed(() => syncWriteUnavailable.value || previewBlockedBySync.value)
const asyncSyncBlocked = computed(() => syncWriteUnavailable.value || asyncSyncBusy.value || pollingRunId.value !== '')
/** Which integration the active poll belongs to (poll survives same-integration refreshes). */
let pollingIntegrationId = ''
// Self-rescheduling setTimeout (NOT setInterval) so a slow poll never overlaps the next tick;
// `runPollToken` defeats zombie continuations — stopRunPolling() bumps it, and every async
// continuation re-checks it after each await (a fetch resolving after unmount/stop can't
// resurrect the loop). Pattern borrowed from useAiBulkFill.ts.
let runPollTimer: ReturnType<typeof setTimeout> | null = null
let runPollToken = 0
const approvalCardLinkSecretEnvOverrideActive = ref(false)
const bindingAccountIds = ref(new Set<string>())
const unconfirmedBindingIds = reactive(new Set<string>())

function isAccountBinding(id: string): boolean {
  return bindingAccountIds.value.has(id)
}

// Confirm one unbind at a time, but only mark that row in the selection that started it.
const pendingUnbind = ref<{ id: string; rows: Set<string> } | null>(null)
const unbindingAccountId = computed(() =>
  pendingUnbind.value?.rows === bindingAccountIds.value ? pendingUnbind.value.id : '',
)
const acknowledgingAlertIds = reactive(new Set<string>())
const unconfirmedAlertIds = reactive(new Set<string>())
const reviewSelectionPending = ref({ rows: new Set<string>(), batches: 0 })
const reviewBatchProcessing = computed(() => reviewSelectionPending.value.batches > 0)
function isDirectoryRowBusy(id: string): boolean {
  return isAccountBinding(id) || reviewSelectionPending.value.rows.has(id) || unbindingAccountId.value === id
}
const reviewBatchProgress = ref<ReviewBatchProgress | null>(null)
const status = ref('')
const statusTone = ref<'info' | 'error' | 'warning'>('info')
const statusLocation = ref<'work-notification' | 'approval-card' | null>(null)
// #6467: on-demand check of the DingTalk login (OAuth) probe -- the same endpoint the login page
// uses. Click-to-check rather than on mount, so opening this page sends no extra request.
// The probe only reads the server configuration and enterprise allowlist: it does not verify the
// credentials, an actual scan, the identity link or the account authorization, so the result is
// worded as a configuration check, never as "login works".
const dingtalkLoginProbeBusy = ref(false)
const dingtalkLoginProbeMessage = ref('')
const routeNavigationFailureNotice = ref<DirectoryRouteNavigationFailureNotice | null>(null)
const routeNavigationFailureAction = ref<'retry' | 'clear' | ''>('')
const testResult = ref<TestResult | null>(null)

const DINGTALK_LOGIN_PROBE_FAILED = '登录配置检查：无法获取检查结果，请稍后重试。'

function describeDingTalkLoginProbe(ok: boolean, payload: unknown): string {
  const envelope = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null
  const data = envelope?.data && typeof envelope.data === 'object' ? envelope.data as Record<string, unknown> : null
  if (!ok || envelope?.success !== true || !data) return DINGTALK_LOGIN_PROBE_FAILED
  if (data.available === true) return '登录配置检查：配置检查通过，尚未验证实际扫码、身份关联及账号授权。'
  if (data.unavailableReason === 'corp_not_allowed') {
    return '登录配置检查：未通过，企业白名单未放行，请检查 DINGTALK_CORP_ID 与 DINGTALK_ALLOWED_CORP_IDS。'
  }
  const reported = readDingTalkMissingEnv(data.missingEnv)
  const fromReason = requirementForDingTalkReason(data.unavailableReason)
  const missing = reported.length > 0 ? reported : fromReason ? [fromReason] : []
  if (missing.length === 0) return '登录配置检查：未通过，服务端钉钉登录当前不可用。'
  const redirectNote = missing.includes(DINGTALK_REDIRECT_URI_REQUIREMENT)
    ? '；DINGTALK_REDIRECT_URI 须与钉钉开放平台的登录回调地址一致'
    : ''
  return `登录配置检查：未通过，缺少服务端环境变量 ${formatDingTalkLoginEnvList(missing, true)}${redirectNote}。`
}

async function checkDingTalkLoginProbe(): Promise<void> {
  if (dingtalkLoginProbeBusy.value) return
  dingtalkLoginProbeBusy.value = true
  dingtalkLoginProbeMessage.value = '正在进行登录配置检查…'
  try {
    const response = await apiFetch('/api/auth/dingtalk/launch?probe=1', {
      method: 'GET',
      suppressUnauthorizedRedirect: true,
    })
    const payload = await response.json().catch(() => null)
    dingtalkLoginProbeMessage.value = describeDingTalkLoginProbe(response.ok, payload)
  } catch {
    dingtalkLoginProbeMessage.value = DINGTALK_LOGIN_PROBE_FAILED
  } finally {
    dingtalkLoginProbeBusy.value = false
  }
}
const departmentsLoaded = ref(false)
const departmentLoadError = ref('')
const departmentQuery = ref('')
const departmentScopeFilter = ref<DirectoryDepartmentScopeFilter>('all')
const manualDepartmentId = ref('')
const manualDepartmentName = ref('')
const pickedDepartmentId = ref('')
// Platform role catalog (GET /api/admin/roles), loaded lazily the first time a role or
// plugin picker opens; it is platform-level, so it survives integration switches.
const roleCatalog = ref<DirectoryRoleCatalogItem[]>([])
const roleCatalogLoaded = ref(false)
const roleCatalogLoading = ref(false)
const roleCatalogError = ref('')
const accountQuery = ref('')
let appliedAccountQuery = ''
let accountQueryIntegrationId = ''
let accountLoadVersion = 0
let alertLoadVersion = 0
let scheduleLoadVersion = 0
let runLoadVersion = 0
// Polls and explicit loads share list freshness. Only explicit loads own the loading indicator.
let runRequestVersion = 0
let runSnapshotVersion = 0
let reviewLoadVersion = 0
let memberDenialVersion = 0
let reviewAppendVersion = 0
const accountSnapshotIntegrationId = ref('')
const accountSnapshotHasQuery = ref(false)
const showingIntakeDetail = ref(false)
const alertSnapshotIntegrationId = ref('')
const accountsLoadFailed = ref(false)
const alertsLoadFailed = ref(false)
const scheduleLoadFailed = ref(false)
const accountStatusFilter = ref<'all' | 'linked' | 'pending' | 'unmatched' | 'manual_unbound'>('all')
const alertFilter = ref<DirectoryAlertFilter>('all')
const reviewFilter = ref<DirectoryReviewItemFilter>('all')
const pendingBindingView = ref<PendingBindingView>('recommended')
const pendingBindingViewTouched = ref(false)
const pendingBindingManualReason = ref<PendingBindingManualReasonFilter>('all')
const bindingDrafts = reactive<Record<string, string>>({})
const selectedBindingUsers = reactive<Record<string, LocalUserOption>>({})
const mobileOverrideConfirmations = reactive<Record<string, boolean>>({})
const mobileConflictHints = reactive<Record<string, string>>({})
const userSearchResults = reactive<Record<string, LocalUserOption[]>>({})
const userSearchLoading = reactive<Record<string, boolean>>({})
const userSearchError = reactive<Record<string, string>>({})
const userSearchTokens = new Map<string, symbol>()
const manualAdmissionDrafts = reactive<Record<string, ManualAdmissionDraft>>({})
const manualAdmissionExpanded = reactive<Record<string, boolean>>({})
const manualAdmissionResult = ref<ManualAdmissionResult | null>(null)
const autoAdmissionOnboardingPackets = ref<AutoAdmissionOnboardingPacket[]>([])
const autoAdmissionPacketsIncomplete = ref(false)
const batchAdmissionOnboardingPackets = ref<AutoAdmissionOnboardingPacket[]>([])
const grantToggles = reactive<Record<string, boolean>>({})
const selectedReviewIds = reactive<Record<string, boolean>>({})
const reviewDisableDingTalkGrant = ref(true)
const reviewPageSize = 100
const reviewPage = ref(1)
const reviewTotal = ref(0)
const appliedDirectoryNavigationKey = ref('')
const alertFilterOptions = [
  { value: 'all' as const, label: '全部' },
  { value: 'pending' as const, label: '待确认' },
  { value: 'acknowledged' as const, label: '已确认' },
]
// The fixed review note the server writes when an admin unbinds a directory account
// (unbindDirectoryAccount in packages/core-backend/src/directory/directory-sync.ts). A manual bind
// resets it to NULL; directory sync leaves it unchanged. Copied here because the packages do not
// share code; a backend unit test pins the written value.
const DIRECTORY_ADMIN_UNBIND_REVIEW_NOTE = 'unbound by admin'
const visibleAccounts = computed(() => accounts.value.filter((account) => {
  if (accountStatusFilter.value === 'all') return true
  if (accountStatusFilter.value === 'manual_unbound') {
    return account.reviewNote === DIRECTORY_ADMIN_UNBIND_REVIEW_NOTE && account.linkStatus !== 'linked'
  }
  return account.linkStatus === accountStatusFilter.value
}))
const reviewFilterOptions = [
  { value: 'all' as const, label: '全部待处理' },
  { value: 'pending_binding' as const, label: '待绑定' },
  { value: 'inactive_linked' as const, label: '停用待停权' },
  { value: 'missing_identifier' as const, label: '缺身份标识' },
]
const pendingBindingViewOptions = [
  { value: 'all' as const, label: '全部待绑定' },
  { value: 'recommended' as const, label: '可推荐处理' },
  { value: 'manual' as const, label: '需人工处理' },
]
const pendingBindingManualReasonOptions = [
  { value: 'all' as const, label: '全部人工' },
  { value: 'no_exact_match' as const, label: '无精确匹配' },
  { value: 'conflict' as const, label: '冲突待复核' },
]
const departmentScopeFilterOptions = [
  { value: 'all' as const, label: '全部部门' },
  { value: 'unlinked' as const, label: '只看未全绑定' },
  { value: 'inactive' as const, label: '只看停用部门' },
  { value: 'staleBatch' as const, label: '只看非最新批次' },
  { value: 'configured' as const, label: '只看已配置' },
  { value: 'issues' as const, label: '只看异常' },
  { value: 'admission' as const, label: '只看准入' },
  { value: 'exclude' as const, label: '只看排除' },
  { value: 'memberGroup' as const, label: '只看成员组同步' },
]
const departmentTargetFields: DirectoryDepartmentTargetField[] = ['admission', 'exclude', 'memberGroup']
const directoryNavigation = ref(readInitialDirectoryNavigation())

const draft = reactive<DirectoryDraft>({
  name: '',
  corpId: '',
  corpName: '',
  appName: '',
  appKey: '',
  appSecret: '',
  workNotificationAgentId: '',
  workNotificationTestUserId: '',
  approvalCardPublicAppUrl: '',
  rootDepartmentId: '1',
  baseUrl: '',
  pageSize: 50,
  admissionMode: 'manual_only',
  admissionDepartmentIdsText: '',
  excludeDepartmentIdsText: '',
  memberGroupSyncMode: 'disabled',
  memberGroupDepartmentIdsText: '',
  memberGroupDefaultRoleIdsText: '',
  memberGroupDefaultNamespacesText: '',
  status: 'active',
  scheduleCron: '',
  defaultDeprovisionPolicy: 'manual_review',
  syncEnabled: false,
})

const draftRecordBaseline = ref('')
let draftInputBaseline = ''

const selectedIntegration = computed(() =>
  integrations.value.find((integration) => integration.id === selectedIntegrationId.value) ?? null,
)
// An interrupted generation may have committed. A stale list must never make a retry silent.
const approvalCardSecretWrites = reactive(new Map<string, 'unknown' | 'configured'>())
const approvalCardSecretState = computed(() => selectedIntegration.value?.config.approvalCardLinkSecretConfigured
  ? 'configured'
  : approvalCardSecretWrites.get(selectedIntegrationId.value) ?? 'missing')
const routeNavigationFailureUserManagementLocation = computed(() => {
  const navigation = directoryNavigation.value
  if (navigation.source !== 'user-management' || navigation.userId.trim().length === 0) return ''
  const params = new URLSearchParams({
    userId: navigation.userId.trim(),
    source: 'directory-sync',
  })
  const failureKind = routeNavigationFailureNotice.value?.kind?.trim() || ''
  const integrationId = routeNavigationFailureNotice.value?.targetIntegrationId?.trim() || navigation.integrationId.trim()
  const accountId = routeNavigationFailureNotice.value?.targetAccountId?.trim() || navigation.accountId.trim()
  if (failureKind.length > 0) params.set('directoryFailure', failureKind)
  if (integrationId.length > 0) params.set('integrationId', integrationId)
  if (accountId.length > 0) params.set('accountId', accountId)
  return `/admin/users?${params.toString()}`
})
const accountPageCount = computed(() => Math.max(1, Math.ceil(accountTotal.value / accountPageSize.value)))
const accountRangeStart = computed(() => (
  accountTotal.value === 0
    ? 0
    : ((accountPage.value - 1) * accountPageSize.value) + 1
))
const accountRangeEnd = computed(() => (
  accounts.value.length === 0
    ? 0
    : Math.min(accountRangeStart.value + accounts.value.length - 1, accountTotal.value)
))
const alertCounts = computed<Record<DirectoryAlertFilter, number>>(() => ({
  all: alerts.value.length,
  pending: alerts.value.filter((item) => !item.acknowledgedAt).length,
  acknowledged: alerts.value.filter((item) => Boolean(item.acknowledgedAt)).length,
}))
const filteredAlerts = computed(() => {
  if (alertFilter.value === 'pending') return alerts.value.filter((item) => !item.acknowledgedAt)
  if (alertFilter.value === 'acknowledged') return alerts.value.filter((item) => Boolean(item.acknowledgedAt))
  return alerts.value
})
const reviewCounts = computed<Record<DirectoryReviewItemFilter, number>>(() => ({
  all: reviewItems.value.length,
  pending_binding: reviewItems.value.filter((item) => item.kind === 'pending_binding').length,
  inactive_linked: reviewItems.value.filter((item) => item.kind === 'inactive_linked').length,
  missing_identifier: reviewItems.value.filter((item) => item.kind === 'missing_identifier').length,
}))
const pendingBindingCounts = computed<Record<PendingBindingView, number>>(() => ({
  all: reviewItems.value.filter((item) => item.kind === 'pending_binding').length,
  recommended: reviewItems.value.filter((item) => item.kind === 'pending_binding' && item.actionable.canConfirmRecommendation).length,
  manual: reviewItems.value.filter((item) => item.kind === 'pending_binding' && !item.actionable.canConfirmRecommendation).length,
}))
const pendingBindingManualReasonCounts = computed<Record<PendingBindingManualReasonFilter, number>>(() => {
  const manualItems = reviewItems.value.filter((item) => item.kind === 'pending_binding' && !item.actionable.canConfirmRecommendation)
  return {
    all: manualItems.length,
    no_exact_match: manualItems.filter((item) => readPendingBindingManualReasonCode(item) === 'no_exact_match').length,
    conflict: manualItems.filter((item) => readPendingBindingManualReasonCode(item) === 'conflict').length,
  }
})
const showPendingBindingManualReasonFilters = computed(() => (
  pendingBindingView.value === 'manual'
  && pendingBindingCounts.value.manual > 0
  && (reviewFilter.value === 'all' || reviewFilter.value === 'pending_binding')
))
const focusedVisibleAccount = computed(() => (
  visibleAccounts.value.find((account) => account.id === focusedAccountId.value) ?? null
))
const departmentRows = computed(() => buildDirectoryDepartmentTreeRows(departments.value))
const rootDepartmentTreeIds = computed(() => new Set(departmentRows.value.map((department) => department.externalDepartmentId)))
const unexpandedDepartments = computed(() =>
  departments.value.filter((department) => !rootDepartmentTreeIds.value.has(department.externalDepartmentId)),
)
const unexpandedDepartmentById = computed(() => new Map(
  unexpandedDepartments.value.map((department) => [department.externalDepartmentId, department]),
))
const mirrorDepartmentRows = computed<DirectoryDepartment[]>(() => [...departmentRows.value, ...unexpandedDepartments.value])
const departmentFilterActive = computed(() => departmentQuery.value.trim().length > 0)
const departmentAccountCount = computed(() =>
  departments.value.reduce((sum, department) => sum + department.accountCount, 0),
)
const departmentLinkedAccountCount = computed(() =>
  departments.value.reduce((sum, department) => sum + department.linkedAccountCount, 0),
)
const departmentUnlinkedAccountCount = computed(() =>
  departments.value.reduce((sum, department) => sum + readDepartmentUnlinkedAccountCount(department), 0),
)
const departmentUnlinkedMirrorCount = computed(() =>
  departments.value.filter((department) => readDepartmentUnlinkedAccountCount(department) > 0).length,
)
const inactiveDepartmentCount = computed(() =>
  departments.value.filter((department) => !department.isActive).length,
)
const departmentMirrorLatestSeenAt = computed(() =>
  readLatestDepartmentTimestamp(mirrorDepartmentRows.value, 'lastSeenAt'),
)
const departmentMirrorLatestUpdatedAt = computed(() =>
  readLatestDepartmentTimestamp(mirrorDepartmentRows.value, 'updatedAt'),
)
const departmentMirrorCurrentBatchCount = computed(() => {
  const latestSeenAtMs = readTimestampMs(departmentMirrorLatestSeenAt.value)
  if (latestSeenAtMs === null) return departments.value.length
  return departments.value.filter((department) => readTimestampMs(department.lastSeenAt) === latestSeenAtMs).length
})
const departmentMirrorStaleSeenCount = computed(() =>
  departments.value.length - departmentMirrorCurrentBatchCount.value,
)
const departmentMirrorObservationHasWarnings = computed(() =>
  departmentMirrorStaleSeenCount.value > 0 || inactiveDepartmentCount.value > 0 || unexpandedDepartments.value.length > 0,
)
const departmentMirrorObservationMessage = computed(() => {
  const unexpandedMessage = unexpandedDepartments.value.length > 0
    ? `有 ${unexpandedDepartments.value.length} 个部门未能展开层级，详见独立列表。`
    : ''
  if (departmentMirrorStaleSeenCount.value > 0) {
    return `有 ${departmentMirrorStaleSeenCount.value} 个部门未出现在最新同步批次，建议复核是否为钉钉侧停用或本地镜像滞后。${unexpandedMessage}`
  }
  if (inactiveDepartmentCount.value > 0) {
    return `最新镜像中存在 ${inactiveDepartmentCount.value} 个停用部门，建议复核配置引用后再清理。${unexpandedMessage}`
  }
  return unexpandedMessage || '本地组织镜像批次一致，未发现停用或跨批次部门。'
})
const departmentConfigScope = computed<Record<DirectoryDepartmentTargetField, Set<string>>>(() => ({
  admission: new Set(parseAdmissionDepartmentIdsText(draft.admissionDepartmentIdsText)),
  exclude: new Set(parseAdmissionDepartmentIdsText(draft.excludeDepartmentIdsText)),
  memberGroup: new Set(parseAdmissionDepartmentIdsText(draft.memberGroupDepartmentIdsText)),
}))
const departmentSavedConfigScope = computed<Record<DirectoryDepartmentTargetField, Set<string>>>(() => ({
  admission: new Set(readSavedDepartmentTargetIds('admission')),
  exclude: new Set(readSavedDepartmentTargetIds('exclude')),
  memberGroup: new Set(readSavedDepartmentTargetIds('memberGroup')),
}))
const departmentDraftScopeChanges = computed(() =>
  buildDepartmentScopeChanges(departmentConfigScope.value, departmentSavedConfigScope.value),
)
const hasDepartmentDraftScopeChanges = computed(() => departmentDraftScopeChanges.value.length > 0)
const departmentDraftScopeAddedCount = computed(() =>
  departmentDraftScopeChanges.value.reduce((sum, change) => sum + change.added.length, 0),
)
const departmentDraftScopeRemovedCount = computed(() =>
  departmentDraftScopeChanges.value.reduce((sum, change) => sum + change.removed.length, 0),
)
const hasScopedDepartmentConfig = computed(() =>
  departmentTargetFields.some((field) => departmentConfigScope.value[field].size > 0),
)
const departmentReferencesReady = computed(() => departmentsLoaded.value && !loadingDepartments.value)
const pickedTreeDepartment = computed(() => departmentReferencesReady.value && pickedDepartmentId.value
  ? departmentRows.value.find((department) => department.externalDepartmentId === pickedDepartmentId.value)
  : undefined)
const departmentConfigReferenceIssues = computed(() => departmentReferencesReady.value
  ? buildDepartmentConfigReferenceIssues(departments.value, departmentConfigScope.value)
  : [])
const configuredDepartmentIds = computed(() => buildConfiguredDepartmentIdSet(departmentConfigScope.value))
const configuredDepartmentCount = computed(() => configuredDepartmentIds.value.size)
const departmentReferenceIssueIds = computed(() => new Set(
  departmentConfigReferenceIssues.value.map((issue) => issue.departmentId),
))
const departmentScopeFilterCounts = computed(() => new Map(departmentScopeFilterOptions.map(({ value }) => [
  value,
  filterDirectoryDepartmentRowsByScope(
    departmentRows.value,
    value,
    configuredDepartmentIds.value,
    departmentReferenceIssueIds.value,
    departmentConfigScope.value,
  ).length,
])))
const scopeFilteredDepartmentRows = computed(() =>
  filterDirectoryDepartmentRowsByScope(
    departmentRows.value,
    departmentScopeFilter.value,
    configuredDepartmentIds.value,
    departmentReferenceIssueIds.value,
    departmentConfigScope.value,
  ),
)
const visibleDepartmentRows = computed(() =>
  filterDirectoryDepartmentRows(scopeFilteredDepartmentRows.value, departmentQuery.value),
)
const visibleDepartmentIdPreview = computed(() =>
  visibleDepartmentRows.value.map((department) => department.externalDepartmentId).join('\n'),
)
const visibleDepartmentNamePreview = computed(() =>
  visibleDepartmentRows.value.map((department) => readDepartmentPreviewLine(department)).join('\n'),
)
const departmentPickerOptions = computed<DirectoryPickerOption[]>(() =>
  departmentRows.value.map((department) => {
    const path = readDepartmentPickerPath(department)
    const detail = department.isActive ? path : `${path}（已停用）`
    return {
      value: department.externalDepartmentId,
      label: department.name || department.externalDepartmentId,
      detail,
      keywords: `${department.name} ${path}`,
    }
  }),
)
// With no integration selected there is nothing to load, so the picker shows its empty hint.
const departmentPickerLoaded = computed(() => departmentsLoaded.value || !selectedIntegration.value)
const departmentPickerError = computed(() => (
  departmentLoadError.value ? `加载部门失败：${departmentLoadError.value}` : ''
))
const departmentPickerEmptyText = computed(() => unexpandedDepartments.value.length > 0
  ? '没有可在树中选择的部门；请查看未能展开层级的部门列表'
  : '请先同步一次目录以加载部门')
const memberGroupRoleOptions = computed(() => buildMemberGroupRoleOptions(roleCatalog.value))
const memberGroupNamespaceOptions = computed(() => buildMemberGroupNamespaceOptions(roleCatalog.value))
const rootDepartmentPickerAvailable = computed(() => departmentsLoaded.value && departmentRows.value.length > 0)
// The mirror only holds departments under the CURRENT root (the sync walks down from it), so
// 全公司 (ID 1) is always offered as its own option, and any other id outside the tree keeps an
// option of its own instead of being silently replaced by the first row.
const rootDepartmentNeedsFallbackOption = computed(() => {
  const rootDepartmentId = draft.rootDepartmentId.trim()
  return rootDepartmentId !== '1' && !rootDepartmentTreeIds.value.has(rootDepartmentId)
})
const departmentViewFilterActive = computed(() =>
  departmentFilterActive.value || departmentScopeFilter.value !== 'all',
)
const showVisibleDepartmentBulkActions = computed(() =>
  visibleDepartmentRows.value.length > 0
  && departmentViewFilterActive.value,
)
const departmentTreeEmptyMessage = computed(() => {
  if (unexpandedDepartments.value.length > 0) {
    return departmentRows.value.length === 0
      ? '已加载镜像，但没有可展开的部门树；请查看下方独立列表。'
      : '部门树中没有符合当前筛选的部门；下方独立列表不受树筛选影响。'
  }
  const query = departmentQuery.value.trim()
  const hasQuery = query.length > 0
  if (departmentScopeFilter.value === 'configured') {
    return hasQuery
      ? `没有匹配“${query}”的已配置部门；可清空筛选或切回全部部门。`
      : '当前草稿没有可在组织架构镜像中展示的已配置部门；未同步引用请查看配置引用检查。'
  }
  if (departmentScopeFilter.value === 'issues') {
    return hasQuery
      ? `没有匹配“${query}”的异常部门；未同步引用请查看配置引用检查。`
      : '当前没有可在组织架构镜像中展示的异常部门；未同步引用请查看配置引用检查。'
  }
  if (departmentScopeFilter.value === 'unlinked') {
    return hasQuery
      ? `没有匹配“${query}”的未全绑定部门；可清空筛选或切回全部部门。`
      : '当前没有未完全绑定的部门。'
  }
  if (departmentScopeFilter.value === 'inactive') {
    return hasQuery
      ? `没有匹配“${query}”的停用部门；可清空筛选或切回全部部门。`
      : '当前没有停用部门。'
  }
  if (departmentScopeFilter.value === 'staleBatch') {
    return hasQuery
      ? `没有匹配“${query}”的非最新批次部门；可清空筛选或切回全部部门。`
      : '当前没有非最新批次部门。'
  }
  if (departmentTargetFields.includes(departmentScopeFilter.value as DirectoryDepartmentTargetField)) {
    const targetLabel = readDepartmentTargetLabel(departmentScopeFilter.value as DirectoryDepartmentTargetField)
    return hasQuery
      ? `没有匹配“${query}”的${targetLabel}部门；可清空筛选或切回全部部门。`
      : `当前草稿没有可在组织架构镜像中展示的${targetLabel}部门；未同步引用请查看配置引用检查。`
  }
  return hasQuery
    ? `没有匹配“${query}”的部门；可按部门名、部门 ID 或完整路径筛选。`
    : '没有可展示的部门。'
})
const focusedVisibleAccountBindDraft = computed(() => {
  if (!focusedVisibleAccount.value) return ''
  return readBindingDraft(focusedVisibleAccount.value).trim()
})
const focusedVisibleAccountBindLabel = computed(() => {
  if (!focusedVisibleAccount.value) return '绑定当前成员'
  if (isAccountBinding(focusedVisibleAccount.value.id)) return '绑定中...'
  return focusedVisibleAccount.value.localUser ? '更新当前绑定' : '绑定当前成员'
})
const hasMoreReviewItems = computed(() => reviewItems.value.length < reviewTotal.value)
const filteredReviewItems = computed(() => {
  if (reviewFilter.value === 'all') {
    if (pendingBindingView.value === 'all') return reviewItems.value
    return reviewItems.value.filter((item) => (
      item.kind === 'pending_binding'
      && matchesPendingBindingView(item)
    ))
  }
  if (reviewFilter.value !== 'pending_binding') {
    return reviewItems.value.filter((item) => item.kind === reviewFilter.value)
  }
  if (pendingBindingView.value === 'all') {
    return reviewItems.value.filter((item) => item.kind === 'pending_binding')
  }
  return reviewItems.value.filter((item) => (
    item.kind === 'pending_binding'
    && matchesPendingBindingView(item)
  ))
})
// Bulk selection (选择当前筛选, 选择可推荐 and the default pre-selection) skips pending rows the
// server would reject (directory account inactive) and rows an admin unbound that are not linked
// again, so one click cannot re-bind what was just unbound. The per-row checkbox is unaffected.
function isBulkSelectablePendingBinding(item: DirectoryReviewItem): boolean {
  if (item.kind !== 'pending_binding') return false
  if (!item.account.isActive) return false
  return !(
    item.account.reviewNote === DIRECTORY_ADMIN_UNBIND_REVIEW_NOTE
    && item.account.linkStatus !== 'linked'
  )
}
const selectableVisibleReviewIds = computed(() => (
  filteredReviewItems.value
    .filter((item) => isBulkSelectablePendingBinding(item) || item.actionable.canBatchUnbind)
    .map((item) => item.account.id)
))
const selectableVisibleRecommendedReviewIds = computed(() => (
  filteredReviewItems.value
    .filter((item) => isBulkSelectablePendingBinding(item) && item.actionable.canConfirmRecommendation)
    .map((item) => item.account.id)
))
const selectedRecommendedReviewBindEntries = computed(() => (
  filteredReviewItems.value
    .filter((item) => (
      item.kind === 'pending_binding'
      && selectedReviewIds[item.account.id]
      && item.actionable.canConfirmRecommendation
      && item.recommendations.length > 0
    ))
    .map((item) => ({
      accountId: item.account.id,
      localUserRef: item.recommendations[0].localUser.id,
      enableDingTalkGrant: readAccountGrantToggle(item.account),
    }))
))
const selectedReviewBindEntries = computed(() => (
  filteredReviewItems.value
    .filter((item) => item.kind === 'pending_binding' && selectedReviewIds[item.account.id])
    .map((item) => ({
      accountId: item.account.id,
      localUserRef: readBindingDraft(item.account).trim(),
      enableDingTalkGrant: readAccountGrantToggle(item.account),
    }))
    .filter((item) => item.localUserRef.length > 0)
))
const selectedReviewAdmissionIds = computed(() => (
  filteredReviewItems.value
    .filter((item) => (
      item.kind === 'pending_binding'
      && selectedReviewIds[item.account.id]
      && !item.account.localUser
      && !item.actionable.canConfirmRecommendation
    ))
    .map((item) => item.account.id)
))
const selectedReviewBatchIds = computed(() => (
  filteredReviewItems.value
    .filter((item) => item.actionable.canBatchUnbind && selectedReviewIds[item.account.id])
    .map((item) => item.account.id)
))

// Match the saved inputs used to pull the directory and evaluate auto-admission.
function integrationPreviewScope(integration: DirectoryIntegration): string {
  const { config } = integration
  const baseUrl = config.baseUrl?.trim() || undefined
  const scopedAdmission = config.admissionMode === 'auto_for_scoped_departments'
  return JSON.stringify([
    integration.corpId, config.connectionDisabled === true, config.appKey, config.appSecretConfigured,
    config.rootDepartmentId, baseUrl?.replace(/\/+$/, ''), config.pageSize, config.admissionMode,
    scopedAdmission ? [...config.admissionDepartmentIds].sort() : [],
    scopedAdmission ? [...config.excludeDepartmentIds].sort() : [],
  ])
}

function integrationDraftVersion(integration: DirectoryIntegration): string {
  return JSON.stringify([
    // The dedicated Agent ID action updates this marker without changing the connection form.
    integration.name, integration.corpId, { ...integration.config, workNotificationAgentIdConfigured: undefined },
    integration.status, integration.scheduleCron,
    integration.defaultDeprovisionPolicy, integration.syncEnabled,
  ])
}

const draftIsStale = computed(() => Boolean(
  selectedIntegration.value && draftRecordBaseline.value
  && draftRecordBaseline.value !== integrationDraftVersion(selectedIntegration.value),
))
const staleDraftMessage = '此表单基于已被替换的版本。请重新选择当前集成以载入已保存配置，再编辑并保存。'

const canSave = computed(() =>
  !draftIsStale.value &&
  (!selectedIntegrationId.value || selectedIntegration.value !== null) &&
  draft.name.trim().length > 0 &&
  draft.corpId.trim().length > 0 &&
  draft.appKey.trim().length > 0 &&
  (selectedIntegration.value !== null || draft.appSecret.trim().length > 0),
)

type StatusSource = 'runs' | 'accounts' | 'schedule' | 'alerts' | 'save' | 'probe' | 'review' | 'workNotificationAgentId'
let statusSource: StatusSource | undefined
let workNotificationTestReceiptCurrent = false

function setStatus(message: string, tone: 'info' | 'error' | 'warning' = 'info', source?: StatusSource) {
  // During the post-save refresh, detail failures already appear in their own sections.
  if (statusSource === 'save' && source && source !== 'save') return
  statusSource = source
  workNotificationTestReceiptCurrent = false
  status.value = message
  statusTone.value = tone
  statusLocation.value = null
}

function readInitialDirectoryNavigation(): InitialDirectoryNavigation {
  if (!onDirectoryRoute()) {
    return { integrationId: '', accountId: '', source: '', userId: '' }
  }
  const params = new URL(window.location.href).searchParams
  return {
    integrationId: params.get('integrationId')?.trim() || '',
    accountId: params.get('accountId')?.trim() || '',
    source: params.get('source')?.trim() || '',
    userId: params.get('userId')?.trim() || '',
  }
}

function buildDirectoryNavigationKey(navigation: InitialDirectoryNavigation): string {
  return [
    navigation.integrationId.trim(),
    navigation.accountId.trim(),
    navigation.source.trim(),
    navigation.userId.trim(),
  ].join('|')
}

function buildDirectoryLocation(navigation: InitialDirectoryNavigation): string {
  if (typeof window === 'undefined') return '/admin/directory'
  const url = new URL(window.location.href)
  const params = new URLSearchParams(url.search)
  const updateParam = (key: string, value: string) => {
    if (value.trim().length > 0) params.set(key, value.trim())
    else params.delete(key)
  }
  updateParam('integrationId', navigation.integrationId)
  updateParam('accountId', navigation.accountId)
  updateParam('source', navigation.source)
  updateParam('userId', navigation.userId)
  const search = params.toString()
  return `${url.pathname}${search ? `?${search}` : ''}${url.hash}`
}

function replaceDirectoryNavigation(navigation: InitialDirectoryNavigation): void {
  if (!onDirectoryRoute()) return
  window.history.replaceState(window.history.state, '', buildDirectoryLocation(navigation))
}

function syncDirectoryNavigationFromLocation(): boolean {
  const next = readInitialDirectoryNavigation()
  const currentKey = buildDirectoryNavigationKey(directoryNavigation.value)
  const nextKey = buildDirectoryNavigationKey(next)
  directoryNavigation.value = next
  return currentKey !== nextKey
}

function resetDraft() {
  draftRecordBaseline.value = ''
  draftInputBaseline = ''
  // Opening a draft leaves the integration context, same as switching integrations.
  // An in-flight poll must stop here; otherwise its run id keeps the sync actions locked
  // after the admin returns to that integration, while the poll itself never resumes.
  stopRunPolling()
  clearMemberRefreshState()
  directoryContextVersion += 1
  directorySelectionVersion += 1
  bindingAccountIds.value = new Set<string>()
  unconfirmedBindingIds.clear()
  reviewSelectionPending.value = { rows: new Set<string>(), batches: 0 }
  previewBusy.value = false
  invalidateSyncPreview()
  accountLoadVersion += 1
  alertLoadVersion += 1
  unconfirmedAlertIds.clear()
  scheduleLoadVersion += 1
  runLoadVersion += 1
  reviewLoadVersion += 1
  reviewAppendVersion += 1
  loadingMoreReviewItems.value = false
  setStatus('')
  accountSnapshotIntegrationId.value = ''
  accountSnapshotHasQuery.value = false
  alertSnapshotIntegrationId.value = ''
  accountsLoadFailed.value = false
  alertsLoadFailed.value = false
  scheduleLoadFailed.value = false
  setDirectoryTab('settings')
  selectedIntegrationId.value = ''
  invalidateConnectionProbe()
  runs.value = []
  runsLoadFailed.value = false
  accounts.value = []
  cancelPendingDepartmentLoad()
  departments.value = []
  departmentsLoaded.value = false
  departmentLoadError.value = ''
  departmentQuery.value = ''
  departmentScopeFilter.value = 'all'
  manualDepartmentId.value = ''
  manualDepartmentName.value = ''
  pickedDepartmentId.value = ''
  reviewBatchProgress.value = null
  scheduleSnapshot.value = null
  alerts.value = []
  reviewItems.value = []
  reviewReadFailure.value = null
  reviewPage.value = 1
  reviewTotal.value = 0
  accountPage.value = 1
  accountPageSize.value = accountPageSizeOptions[0]
  accountTotal.value = 0
  applyAccountQuery('')
  accountStatusFilter.value = 'all'
  alertFilter.value = 'all'
  reviewFilter.value = 'all'
  pendingBindingView.value = 'recommended'
  pendingBindingViewTouched.value = false
  pendingBindingManualReason.value = 'all'
  reviewDisableDingTalkGrant.value = true
  clearMemberBindingDrafts()
  for (const key of Object.keys(grantToggles)) delete grantToggles[key]
  for (const key of Object.keys(selectedReviewIds)) delete selectedReviewIds[key]
  clearManualAdmissionResult()
  clearAutoAdmissionOnboardingPackets()
  batchAdmissionOnboardingPackets.value = []
  draft.name = ''
  draft.corpId = ''
  draft.corpName = ''
  draft.appName = ''
  draft.appKey = ''
  draft.appSecret = ''
  draft.workNotificationAgentId = ''
  draft.workNotificationTestUserId = ''
  draft.approvalCardPublicAppUrl = ''
  approvalCardLinkSecretEnvOverrideActive.value = false
  draft.rootDepartmentId = '1'
  draft.baseUrl = ''
  draft.pageSize = 50
  draft.admissionMode = 'manual_only'
  draft.admissionDepartmentIdsText = ''
  draft.excludeDepartmentIdsText = ''
  draft.memberGroupSyncMode = 'disabled'
  draft.memberGroupDepartmentIdsText = ''
  draft.memberGroupDefaultRoleIdsText = ''
  draft.memberGroupDefaultNamespacesText = ''
  draft.status = 'active'
  draft.scheduleCron = ''
  draft.defaultDeprovisionPolicy = 'manual_review'
  draft.syncEnabled = false
}

function integrationDraftFields(integration: DirectoryIntegration) {
  return {
    name: integration.name,
    corpId: integration.corpId,
    corpName: integration.config.corpName ?? '',
    appName: integration.config.appName ?? '',
    appKey: integration.config.appKey,
    approvalCardPublicAppUrl: integration.config.approvalCardPublicAppUrl ?? '',
    rootDepartmentId: integration.config.rootDepartmentId,
    baseUrl: integration.config.baseUrl ?? '',
    pageSize: integration.config.pageSize,
    admissionMode: integration.config.admissionMode,
    admissionDepartmentIdsText: integration.config.admissionDepartmentIds.join('\n'),
    excludeDepartmentIdsText: integration.config.excludeDepartmentIds.join('\n'),
    memberGroupSyncMode: integration.config.memberGroupSyncMode,
    memberGroupDepartmentIdsText: integration.config.memberGroupDepartmentIds.join('\n'),
    memberGroupDefaultRoleIdsText: integration.config.memberGroupDefaultRoleIds.join('\n'),
    memberGroupDefaultNamespacesText: integration.config.memberGroupDefaultNamespaces.join('\n'),
    status: integration.status,
    scheduleCron: integration.scheduleCron ?? '',
    defaultDeprovisionPolicy: integration.defaultDeprovisionPolicy,
    syncEnabled: integration.syncEnabled,
  }
}

function recordDraftBaseline(integration: DirectoryIntegration): void {
  draftRecordBaseline.value = integrationDraftVersion(integration)
  // Write-only inputs have no returned value; keep pending entries dirty without clearing them.
  draftInputBaseline = JSON.stringify({
    ...draft,
    appSecret: '',
    workNotificationAgentId: '',
    workNotificationTestUserId: '',
  })
}

function applyIntegrationToDraft(integration: DirectoryIntegration) {
  Object.assign(draft, integrationDraftFields(integration), {
    appSecret: '',
    workNotificationAgentId: '',
    workNotificationTestUserId: '',
  })
  recordDraftBaseline(integration)
}

function reconcileDraft(integration: DirectoryIntegration): void {
  if (draftRecordBaseline.value === integrationDraftVersion(integration)) return
  const listFields = new Set([
    'admissionDepartmentIdsText', 'excludeDepartmentIdsText', 'memberGroupDepartmentIdsText',
    'memberGroupDefaultRoleIdsText', 'memberGroupDefaultNamespacesText',
  ])
  const matchesRecord = Object.entries(integrationDraftFields(integration))
    .every(([key, value]) => {
      const input = draft[key as keyof DirectoryDraft]
      if (listFields.has(key) && typeof input === 'string' && typeof value === 'string') {
        // Compare the submitted IDs in order, including the parser's deduplication.
        return JSON.stringify(parseAdmissionDepartmentIdsText(input))
          === JSON.stringify(parseAdmissionDepartmentIdsText(value))
      }
      return input === value
    })
  if (matchesRecord) recordDraftBaseline(integration)
  else if (JSON.stringify(draft) === draftInputBaseline) applyIntegrationToDraft(integration)
}

function parseAdmissionDepartmentIdsText(value: string): string[] {
  return Array.from(new Set(
    value
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  ))
}

function readDepartmentTargetText(field: DirectoryDepartmentTargetField): string {
  if (field === 'exclude') return draft.excludeDepartmentIdsText
  if (field === 'memberGroup') return draft.memberGroupDepartmentIdsText
  return draft.admissionDepartmentIdsText
}

function writeDepartmentTargetText(field: DirectoryDepartmentTargetField, ids: string[]): void {
  const nextValue = ids.join('\n')
  if (field === 'exclude') {
    draft.excludeDepartmentIdsText = nextValue
    return
  }
  if (field === 'memberGroup') {
    draft.memberGroupDepartmentIdsText = nextValue
    return
  }
  draft.admissionDepartmentIdsText = nextValue
}

function readDepartmentTargetLabel(field: DirectoryDepartmentTargetField): string {
  if (field === 'exclude') return '排除部门'
  if (field === 'memberGroup') return '成员组同步部门'
  return '准入白名单'
}

function readSavedDepartmentTargetIds(field: DirectoryDepartmentTargetField): string[] {
  const integration = selectedIntegration.value
  if (!integration) return []
  if (field === 'exclude') return integration.config.excludeDepartmentIds
  if (field === 'memberGroup') return integration.config.memberGroupDepartmentIds
  return integration.config.admissionDepartmentIds
}

function buildConfiguredDepartmentIdSet(
  scope: Record<DirectoryDepartmentTargetField, Set<string>>,
): Set<string> {
  const ids = new Set<string>()
  for (const field of departmentTargetFields) {
    for (const departmentId of scope[field]) ids.add(departmentId)
  }
  return ids
}

function buildDepartmentScopeChanges(
  draftScope: Record<DirectoryDepartmentTargetField, Set<string>>,
  savedScope: Record<DirectoryDepartmentTargetField, Set<string>>,
): DirectoryDepartmentScopeChange[] {
  return departmentTargetFields
    .map((field) => {
      const added = Array.from(draftScope[field]).filter((departmentId) => !savedScope[field].has(departmentId))
      const removed = Array.from(savedScope[field]).filter((departmentId) => !draftScope[field].has(departmentId))
      return {
        field,
        fieldLabel: readDepartmentTargetLabel(field),
        added,
        removed,
      }
    })
    .filter((change) => change.added.length > 0 || change.removed.length > 0)
}

function readTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null
  const timestamp = Date.parse(value)
  return Number.isNaN(timestamp) ? null : timestamp
}

function readLatestDepartmentTimestamp(
  rows: DirectoryDepartment[],
  field: 'lastSeenAt' | 'updatedAt',
): string | null {
  let latestValue: string | null = null
  let latestTimestamp: number | null = null
  for (const department of rows) {
    const timestamp = readTimestampMs(department[field])
    if (timestamp === null) continue
    if (latestTimestamp === null || timestamp > latestTimestamp) {
      latestTimestamp = timestamp
      latestValue = department[field]
    }
  }
  return latestValue
}

function isDepartmentInLatestMirrorBatch(department: DirectoryDepartment): boolean {
  const latestSeenAtMs = readTimestampMs(departmentMirrorLatestSeenAt.value)
  if (latestSeenAtMs === null) return true
  return readTimestampMs(department.lastSeenAt) === latestSeenAtMs
}

function readDepartmentUnlinkedAccountCount(department: DirectoryDepartment): number {
  return Math.max(0, department.accountCount - department.linkedAccountCount)
}

function filterDirectoryDepartmentRowsByScope(
  rows: DirectoryDepartmentTreeRow[],
  filter: DirectoryDepartmentScopeFilter,
  configuredIds: Set<string>,
  issueIds: Set<string>,
  scope: Record<DirectoryDepartmentTargetField, Set<string>>,
): DirectoryDepartmentTreeRow[] {
  if (filter === 'unlinked') {
    return rows.filter((department) => readDepartmentUnlinkedAccountCount(department) > 0)
  }
  if (filter === 'inactive') {
    return rows.filter((department) => !department.isActive)
  }
  if (filter === 'staleBatch') {
    return rows.filter((department) => !isDepartmentInLatestMirrorBatch(department))
  }
  if (filter === 'configured') {
    return rows.filter((department) => configuredIds.has(department.externalDepartmentId))
  }
  if (filter === 'issues') {
    return rows.filter((department) => issueIds.has(department.externalDepartmentId))
  }
  if (departmentTargetFields.includes(filter as DirectoryDepartmentTargetField)) {
    const field = filter as DirectoryDepartmentTargetField
    return rows.filter((department) => scope[field].has(department.externalDepartmentId))
  }
  return rows
}

function readDepartmentScopeFilterCount(filter: DirectoryDepartmentScopeFilter): string {
  if (filter === 'all') return ''
  const count = departmentScopeFilterCounts.value.get(filter) ?? 0
  return count > 0 ? ` (${count})` : ''
}

function readDepartmentScopeFilterLabel(filter: DirectoryDepartmentScopeFilter): string {
  return departmentScopeFilterOptions.find((option) => option.value === filter)?.label ?? '全部部门'
}

function resetDepartmentViewFilters(): void {
  departmentQuery.value = ''
  departmentScopeFilter.value = 'all'
}

function focusDepartmentScopeFilter(filter: DirectoryDepartmentScopeFilter): void {
  departmentQuery.value = ''
  departmentScopeFilter.value = filter
}

function restoreDepartmentScopeDraftsToSavedConfig(): void {
  draft.admissionDepartmentIdsText = readSavedDepartmentTargetIds('admission').join('\n')
  draft.excludeDepartmentIdsText = readSavedDepartmentTargetIds('exclude').join('\n')
  draft.memberGroupDepartmentIdsText = readSavedDepartmentTargetIds('memberGroup').join('\n')
  setStatus('已还原部门范围草稿为已保存配置')
}

function restoreDepartmentScopeDraftToSavedConfig(field: DirectoryDepartmentTargetField): void {
  writeDepartmentTargetText(field, readSavedDepartmentTargetIds(field))
  setStatus(`已还原${readDepartmentTargetLabel(field)}为已保存配置`)
}

async function writeClipboardText(
  value: string,
  successMessage: string,
  options: {
    emptyMessage?: string
    unsupportedMessage?: string
    failureMessage?: string
  } = {},
): Promise<void> {
  const text = value.trim()
  if (text.length === 0) {
    setStatus(options.emptyMessage ?? '没有可复制的部门 ID', 'error')
    return
  }
  // "Unsupported" now means NO copy mechanism at all — plain-HTTP intranet deployments (no Clipboard
  // API) still copy through copyText's execCommand fallback.
  if (!canCopyText()) {
    setStatus(options.unsupportedMessage ?? '当前浏览器不支持自动复制，请从预览框手动复制部门 ID', 'error')
    return
  }
  if (await copyText(text)) {
    setStatus(successMessage)
  } else {
    setStatus(options.failureMessage ?? '复制部门 ID 失败，请从预览框手动复制', 'error')
  }
}

async function copyVisibleDepartmentIds(): Promise<void> {
  await writeClipboardText(
    visibleDepartmentIdPreview.value,
    `已复制 ${visibleDepartmentRows.value.length} 个当前可见部门 ID`,
  )
}

function buildVisibleDepartmentReport(): string {
  if (visibleDepartmentRows.value.length === 0) return ''
  const integrationName = selectedIntegration.value?.name ?? '未选择集成'
  const query = departmentQuery.value.trim()
  const lines = [
    'DingTalk organization visible department report',
    `Integration: ${integrationName}`,
    `Scope filter: ${readDepartmentScopeFilterLabel(departmentScopeFilter.value)}`,
    `Search query: ${query.length > 0 ? query : 'none'}`,
    `Visible department count: ${visibleDepartmentRows.value.length}`,
    `Latest mirror batch: ${departmentMirrorLatestSeenAt.value ?? 'not_recorded'}`,
    '',
    ...visibleDepartmentRows.value.map((department, index) => {
      const name = department.fullPath || department.name
      const activeStatus = department.isActive ? 'active_department' : 'inactive_department'
      const batchStatus = isDepartmentInLatestMirrorBatch(department) ? 'latest_batch' : 'not_latest_batch'
      const gapCount = readDepartmentUnlinkedAccountCount(department)
      return `${index + 1}. [${activeStatus}; ${batchStatus}] ${department.externalDepartmentId} · ${name} · members=${department.accountCount} · linked=${department.linkedAccountCount} · unlinked=${gapCount}`
    }),
  ]
  return lines.join('\n')
}

async function copyVisibleDepartmentReport(): Promise<void> {
  await writeClipboardText(
    buildVisibleDepartmentReport(),
    `已复制 ${visibleDepartmentRows.value.length} 个当前可见部门报告`,
    {
      emptyMessage: '当前没有可复制的可见部门',
      unsupportedMessage: '当前浏览器不支持自动复制，请手动复制当前可见部门内容',
      failureMessage: '复制当前可见部门报告失败，请手动复制当前可见部门内容',
    },
  )
}

async function copyDepartmentId(department: DirectoryDepartment): Promise<void> {
  await writeClipboardText(
    department.externalDepartmentId,
    `已复制部门 ${department.name} (${department.externalDepartmentId}) 的 ID`,
  )
}

function buildDepartmentReferenceIssueReport(): string {
  const issues = departmentConfigReferenceIssues.value
  if (issues.length === 0) return ''
  const integrationName = selectedIntegration.value?.name ?? '未选择集成'
  const lines = [
    'DingTalk organization reference issue report',
    `Integration: ${integrationName}`,
    `Issue count: ${issues.length}`,
    '',
    ...issues.map((issue, index) => {
      const status = issue.kind === 'missing' ? 'missing_from_mirror' : 'inactive_department'
      return `${index + 1}. [${status}] ${readDepartmentReferenceIssueLabel(issue)}`
    }),
  ]
  return lines.join('\n')
}

function describeDepartmentConfigReference(
  departmentId: string,
  departmentByExternalId: Map<string, DirectoryDepartment>,
): string {
  if (!departmentReferencesReady.value) return departmentId
  const department = departmentByExternalId.get(departmentId)
  if (!department) return `${departmentId} · missing_from_mirror`
  const status = department.isActive ? 'active_department' : 'inactive_department'
  const name = readDepartmentReportName(department)
  return `${departmentId} · ${status} · ${name}`
}

function buildDepartmentConfigReferenceReport(): string {
  const departmentByExternalId = new Map(departments.value.map((department) => [department.externalDepartmentId, department]))
  const integrationName = selectedIntegration.value?.name ?? '未选择集成'
  const lines = [
    'DingTalk organization configuration reference report',
    `Integration: ${integrationName}`,
    `Configured unique department IDs: ${configuredDepartmentCount.value}`,
    `Mirror departments loaded: ${departments.value.length}`,
    `Reference issue count: ${departmentConfigReferenceIssues.value.length}`,
  ]
  for (const field of departmentTargetFields) {
    const ids = parseAdmissionDepartmentIdsText(readDepartmentTargetText(field))
    lines.push('', `[${readDepartmentTargetLabel(field)}]`)
    if (ids.length === 0) {
      lines.push('- none')
      continue
    }
    for (const departmentId of ids) {
      lines.push(`- ${describeDepartmentConfigReference(departmentId, departmentByExternalId)}`)
    }
  }
  return lines.join('\n')
}

function readDepartmentReportName(department: DirectoryDepartment): string {
  if (rootDepartmentTreeIds.value.has(department.externalDepartmentId)) return department.fullPath || department.name
  return `${department.name} · hierarchy_unexpanded · recordedParentId=${department.parentExternalDepartmentId ?? 'none'}`
}

function buildDepartmentBindingGapReport(): string {
  const gapDepartments = mirrorDepartmentRows.value.filter((department) => readDepartmentUnlinkedAccountCount(department) > 0)
  if (gapDepartments.length === 0) return ''
  const integrationName = selectedIntegration.value?.name ?? '未选择集成'
  const lines = [
    'DingTalk organization binding gap report',
    `Integration: ${integrationName}`,
    `Unlinked department memberships: ${departmentUnlinkedAccountCount.value}`,
    `Departments with gaps: ${gapDepartments.length}`,
    '',
    ...gapDepartments.map((department, index) => {
      const status = department.isActive ? 'active_department' : 'inactive_department'
      const name = readDepartmentReportName(department)
      const gapCount = readDepartmentUnlinkedAccountCount(department)
      return `${index + 1}. [${status}] ${department.externalDepartmentId} · ${name} · members=${department.accountCount} · linked=${department.linkedAccountCount} · unlinked=${gapCount}`
    }),
  ]
  return lines.join('\n')
}

function buildInactiveDepartmentReport(): string {
  const inactiveDepartments = mirrorDepartmentRows.value.filter((department) => !department.isActive)
  if (inactiveDepartments.length === 0) return ''
  const integrationName = selectedIntegration.value?.name ?? '未选择集成'
  const lines = [
    'DingTalk organization inactive department report',
    `Integration: ${integrationName}`,
    `Inactive department count: ${inactiveDepartments.length}`,
    '',
    ...inactiveDepartments.map((department, index) => {
      const name = readDepartmentReportName(department)
      const gapCount = readDepartmentUnlinkedAccountCount(department)
      return `${index + 1}. [inactive_department] ${department.externalDepartmentId} · ${name} · members=${department.accountCount} · linked=${department.linkedAccountCount} · unlinked=${gapCount}`
    }),
  ]
  return lines.join('\n')
}

function buildDepartmentMirrorObservationReport(): string {
  if (departments.value.length === 0) return ''
  const integrationName = selectedIntegration.value?.name ?? '未选择集成'
  const staleDepartments = mirrorDepartmentRows.value.filter((department) => !isDepartmentInLatestMirrorBatch(department))
  const lines = [
    'DingTalk organization mirror observation report',
    `Integration: ${integrationName}`,
    `Latest mirror batch: ${departmentMirrorLatestSeenAt.value ?? 'not_recorded'}`,
    `Latest mirror update: ${departmentMirrorLatestUpdatedAt.value ?? 'not_recorded'}`,
    `Integration last successful sync: ${selectedIntegration.value?.lastSuccessAt ?? 'not_recorded'}`,
    `Mirror department count: ${departments.value.length}`,
    `Current batch departments: ${departmentMirrorCurrentBatchCount.value}`,
    `Not seen in latest batch: ${departmentMirrorStaleSeenCount.value}`,
    `Inactive departments: ${inactiveDepartmentCount.value}`,
    `Unlinked department memberships: ${departmentUnlinkedAccountCount.value}`,
  ]
  if (staleDepartments.length > 0) {
    lines.push('', '[not_seen_in_latest_batch]')
    for (const department of staleDepartments) {
      const name = readDepartmentReportName(department)
      lines.push(`- ${department.externalDepartmentId} · ${name} · active=${department.isActive ? 'yes' : 'no'} · lastSeenAt=${department.lastSeenAt}`)
    }
  }
  if (unexpandedDepartments.value.length > 0) {
    lines.push('', `Unexpanded departments: ${unexpandedDepartments.value.length}`, '[hierarchy_unexpanded]')
    for (const department of unexpandedDepartments.value) {
      lines.push(`- ${department.externalDepartmentId} · ${readDepartmentReportName(department)} · active=${department.isActive ? 'yes' : 'no'}`)
    }
  }
  return lines.join('\n')
}

function buildDepartmentDraftScopeChangeReport(): string {
  if (departmentDraftScopeChanges.value.length === 0) return ''
  const departmentByExternalId = new Map(departments.value.map((department) => [department.externalDepartmentId, department]))
  const integrationName = selectedIntegration.value?.name ?? '未选择集成'
  const lines = [
    'DingTalk organization draft scope change report',
    `Integration: ${integrationName}`,
    `Changed fields: ${departmentDraftScopeChanges.value.length}`,
    `Added department references: ${departmentDraftScopeAddedCount.value}`,
    `Removed department references: ${departmentDraftScopeRemovedCount.value}`,
  ]
  for (const change of departmentDraftScopeChanges.value) {
    lines.push('', `[${change.fieldLabel}]`)
    if (change.added.length > 0) {
      lines.push('added:')
      for (const departmentId of change.added) {
        lines.push(`- ${describeDepartmentConfigReference(departmentId, departmentByExternalId)}`)
      }
    }
    if (change.removed.length > 0) {
      lines.push('removed:')
      for (const departmentId of change.removed) {
        lines.push(`- ${describeDepartmentConfigReference(departmentId, departmentByExternalId)}`)
      }
    }
  }
  return lines.join('\n')
}

async function copyDepartmentReferenceIssueReport(): Promise<void> {
  await writeClipboardText(
    buildDepartmentReferenceIssueReport(),
    `已复制 ${departmentConfigReferenceIssues.value.length} 条异常引用报告`,
    {
      emptyMessage: '当前没有可复制的异常引用',
      unsupportedMessage: '当前浏览器不支持自动复制，请手动复制异常引用内容',
      failureMessage: '复制异常引用报告失败，请手动复制异常引用内容',
    },
  )
}

async function copyDepartmentConfigReferenceReport(): Promise<void> {
  await writeClipboardText(
    buildDepartmentConfigReferenceReport(),
    `已复制 ${configuredDepartmentCount.value} 个配置部门引用报告`,
    {
      emptyMessage: '当前没有可复制的部门配置引用',
      unsupportedMessage: '当前浏览器不支持自动复制，请手动复制配置引用内容',
      failureMessage: '复制配置引用报告失败，请手动复制配置引用内容',
    },
  )
}

async function copyDepartmentBindingGapReport(): Promise<void> {
  await writeClipboardText(
    buildDepartmentBindingGapReport(),
    `已复制 ${departmentUnlinkedMirrorCount.value} 个未全绑定部门报告`,
    {
      emptyMessage: '当前没有可复制的未绑定部门',
      unsupportedMessage: '当前浏览器不支持自动复制，请手动复制未绑定部门内容',
      failureMessage: '复制未绑定部门报告失败，请手动复制未绑定部门内容',
    },
  )
}

async function copyInactiveDepartmentReport(): Promise<void> {
  await writeClipboardText(
    buildInactiveDepartmentReport(),
    `已复制 ${inactiveDepartmentCount.value} 个停用部门报告`,
    {
      emptyMessage: '当前没有可复制的停用部门',
      unsupportedMessage: '当前浏览器不支持自动复制，请手动复制停用部门内容',
      failureMessage: '复制停用部门报告失败，请手动复制停用部门内容',
    },
  )
}

async function copyDepartmentMirrorObservationReport(): Promise<void> {
  await writeClipboardText(
    buildDepartmentMirrorObservationReport(),
    `已复制 ${departments.value.length} 个部门的同步观测报告`,
    {
      emptyMessage: '当前没有可复制的同步观测数据',
      unsupportedMessage: '当前浏览器不支持自动复制，请手动复制同步观测内容',
      failureMessage: '复制同步观测报告失败，请手动复制同步观测内容',
    },
  )
}

async function copyDepartmentDraftScopeChangeReport(): Promise<void> {
  await writeClipboardText(
    buildDepartmentDraftScopeChangeReport(),
    `已复制 ${departmentDraftScopeChanges.value.length} 个部门范围草稿变更报告`,
    {
      emptyMessage: '当前没有可复制的部门范围草稿变更',
      unsupportedMessage: '当前浏览器不支持自动复制，请手动复制草稿变更内容',
      failureMessage: '复制部门范围草稿变更报告失败，请手动复制草稿变更内容',
    },
  )
}

function buildDepartmentConfigReferenceIssues(
  items: DirectoryDepartment[],
  scope: Record<DirectoryDepartmentTargetField, Set<string>>,
): DirectoryDepartmentReferenceIssue[] {
  const hasConfiguredScope = departmentTargetFields.some((field) => scope[field].size > 0)
  if (items.length === 0 && !hasConfiguredScope) return []
  const departmentByExternalId = new Map(items.map((item) => [item.externalDepartmentId, item]))
  const issues: DirectoryDepartmentReferenceIssue[] = []
  for (const field of departmentTargetFields) {
    const fieldLabel = readDepartmentTargetLabel(field)
    for (const departmentId of scope[field]) {
      const department = departmentByExternalId.get(departmentId)
      if (!department) {
        issues.push({
          key: `${field}:missing:${departmentId}`,
          field,
          fieldLabel,
          kind: 'missing',
          departmentId,
          departmentName: '',
        })
        continue
      }
      if (!department.isActive) {
        issues.push({
          key: `${field}:inactive:${departmentId}`,
          field,
          fieldLabel,
          kind: 'inactive',
          departmentId,
          departmentName: department.name,
        })
      }
    }
  }
  return issues
}

function readDepartmentReferenceIssueLabel(issue: DirectoryDepartmentReferenceIssue): string {
  if (issue.kind === 'missing') {
    return `${issue.fieldLabel}引用不存在的部门 ID ${issue.departmentId}`
  }
  return `${issue.fieldLabel}引用已停用部门 ${issue.departmentName} (${issue.departmentId})`
}

function addDepartmentIdToTarget(
  departmentId: string,
  departmentName: string,
  field: DirectoryDepartmentTargetField,
  options: { manual?: boolean } = {},
): boolean {
  const normalizedDepartmentId = departmentId.trim()
  const normalizedDepartmentName = departmentName.trim() || (options.manual ? '手动部门' : '部门')
  const targetLabel = readDepartmentTargetLabel(field)
  if (normalizedDepartmentId.length === 0) {
    setStatus(`${normalizedDepartmentName}缺少部门 ID，无法加入${targetLabel}`, 'error')
    return false
  }
  const currentIds = parseAdmissionDepartmentIdsText(readDepartmentTargetText(field))
  if (currentIds.includes(normalizedDepartmentId)) {
    setStatus(`${normalizedDepartmentName} (${normalizedDepartmentId}) 已在${targetLabel}中`)
    return false
  }
  writeDepartmentTargetText(field, [...currentIds, normalizedDepartmentId])
  setStatus(`已将${options.manual ? '手动部门' : '部门'} ${normalizedDepartmentName} (${normalizedDepartmentId}) 加入${targetLabel}`)
  return true
}

function addDepartmentToTarget(department: DirectoryDepartment, field: DirectoryDepartmentTargetField): void {
  addDepartmentIdToTarget(department.externalDepartmentId, department.name, field)
}

function addVisibleDepartmentsToTarget(field: DirectoryDepartmentTargetField): void {
  const targetLabel = readDepartmentTargetLabel(field)
  const departmentIds = visibleDepartmentRows.value
    .map((department) => department.externalDepartmentId.trim())
    .filter((departmentId) => departmentId.length > 0)
  if (departmentIds.length === 0) {
    setStatus(`当前没有可加入${targetLabel}的可见部门`, 'error')
    return
  }
  const currentIds = parseAdmissionDepartmentIdsText(readDepartmentTargetText(field))
  const currentSet = new Set(currentIds)
  const nextIds = [...currentIds]
  for (const departmentId of departmentIds) {
    if (currentSet.has(departmentId)) continue
    currentSet.add(departmentId)
    nextIds.push(departmentId)
  }
  const addedCount = nextIds.length - currentIds.length
  if (addedCount === 0) {
    setStatus(`当前可见部门均已在${targetLabel}中`)
    return
  }
  writeDepartmentTargetText(field, nextIds)
  setStatus(`已将 ${addedCount} 个当前可见部门加入${targetLabel}`)
}

function removeVisibleDepartmentsFromTarget(field: DirectoryDepartmentTargetField): void {
  const targetLabel = readDepartmentTargetLabel(field)
  const departmentIds = new Set(
    visibleDepartmentRows.value
      .map((department) => department.externalDepartmentId.trim())
      .filter((departmentId) => departmentId.length > 0),
  )
  if (departmentIds.size === 0) {
    setStatus(`当前没有可从${targetLabel}移除的可见部门`, 'error')
    return
  }
  const currentIds = parseAdmissionDepartmentIdsText(readDepartmentTargetText(field))
  const nextIds = currentIds.filter((departmentId) => !departmentIds.has(departmentId))
  const removedCount = currentIds.length - nextIds.length
  if (removedCount === 0) {
    setStatus(`当前可见部门不在${targetLabel}中`)
    return
  }
  writeDepartmentTargetText(field, nextIds)
  setStatus(`已从${targetLabel}移除 ${removedCount} 个当前可见部门`)
}

function addManualDepartmentToTarget(field: DirectoryDepartmentTargetField): void {
  addDepartmentIdToTarget(manualDepartmentId.value, manualDepartmentName.value, field, { manual: true })
}

function writePickedDepartment(ids: string[]): void {
  pickedDepartmentId.value = ids[0] ?? ''
}

function addPickedDepartmentToTarget(field: DirectoryDepartmentTargetField): void {
  const department = pickedTreeDepartment.value
  if (department) addDepartmentToTarget(department, field)
}

function readDepartmentTargetIds(field: DirectoryDepartmentTargetField): string[] {
  return parseAdmissionDepartmentIdsText(readDepartmentTargetText(field))
}

function writeMemberGroupDefaultRoleIds(roleIds: string[]): void {
  draft.memberGroupDefaultRoleIdsText = roleIds.join('\n')
}

function writeMemberGroupDefaultNamespaces(namespaces: string[]): void {
  draft.memberGroupDefaultNamespacesText = namespaces.join('\n')
}

function readDepartmentPickerPath(department: DirectoryDepartment): string {
  return department.fullPath?.trim() || department.name || department.externalDepartmentId
}

function readDepartmentPreviewLine(department: DirectoryDepartment): string {
  const name = department.name || department.externalDepartmentId
  const path = readDepartmentPickerPath(department)
  return path === name ? name : `${name} · ${path}`
}

function readUnknownDepartmentLabel(departmentId: string): string {
  const department = unexpandedDepartmentById.value.get(departmentId)
  if (department) return `${department.name}（ID ${departmentId}，未能展开层级）`
  return `未知部门（ID ${departmentId}）`
}

function readUnknownRoleLabel(roleId: string): string {
  const role = roleCatalog.value.find((item) => item.id === roleId)
  if (role && isRoleRejectedAsMemberGroupDefault(roleId)) {
    return `${presentRoleTitle(role) || roleId}（${roleId}，不可作为默认角色，保存会被拒绝）`
  }
  return `已删除的角色（${roleId}）`
}

function readUnknownNamespaceLabel(namespace: string): string {
  return `未知插件（${namespace}）`
}

function readRootDepartmentFallbackLabel(rootDepartmentId: string): string {
  const normalized = rootDepartmentId.trim()
  if (!normalized) return '未填写（保存时按 ID 1）'
  if (normalized === '1') return '全公司（ID 1）'
  return readUnknownDepartmentLabel(normalized)
}

async function loadDepartmentsForPicker(): Promise<void> {
  const integration = selectedIntegration.value
  if (!integration || loadingDepartments.value) return
  await loadDepartments(integration.id)
}

async function ensureRoleCatalogLoaded(): Promise<void> {
  if (roleCatalogLoaded.value || roleCatalogLoading.value) return
  roleCatalogLoading.value = true
  roleCatalogError.value = ''
  try {
    const response = await apiFetch('/api/admin/roles')
    const body = await readJson(response)
    if (!response.ok) throw new Error(readApiError(body, '加载角色列表失败'))
    roleCatalog.value = normalizeDirectoryRoleCatalog(body?.data?.items)
    roleCatalogLoaded.value = true
  } catch (error) {
    // Left unloaded so reopening a picker retries; chips keep showing the raw saved values.
    roleCatalog.value = []
    roleCatalogError.value = `加载角色列表失败：${error instanceof Error ? error.message : '未知错误'}`
  } finally {
    roleCatalogLoading.value = false
  }
}

function removeDepartmentFromTarget(departmentId: string, field: DirectoryDepartmentTargetField): void {
  const normalizedDepartmentId = departmentId.trim()
  const targetLabel = readDepartmentTargetLabel(field)
  if (normalizedDepartmentId.length === 0) {
    setStatus(`缺少部门 ID，无法从${targetLabel}移除`, 'error')
    return
  }
  const currentIds = parseAdmissionDepartmentIdsText(readDepartmentTargetText(field))
  const nextIds = currentIds.filter((id) => id !== normalizedDepartmentId)
  if (nextIds.length === currentIds.length) {
    setStatus(`部门 ${normalizedDepartmentId} 不在${targetLabel}中`)
    return
  }
  writeDepartmentTargetText(field, nextIds)
  setStatus(`已将部门 ${normalizedDepartmentId} 从${targetLabel}移除`)
}

function removeAllDepartmentReferenceIssues(): void {
  const issues = departmentConfigReferenceIssues.value
  if (issues.length === 0) {
    setStatus('当前没有需要清理的异常部门引用')
    return
  }
  const removeIdsByField: Record<DirectoryDepartmentTargetField, Set<string>> = {
    admission: new Set(),
    exclude: new Set(),
    memberGroup: new Set(),
  }
  for (const issue of issues) {
    removeIdsByField[issue.field].add(issue.departmentId)
  }
  for (const field of departmentTargetFields) {
    const removeIds = removeIdsByField[field]
    if (removeIds.size === 0) continue
    const nextIds = parseAdmissionDepartmentIdsText(readDepartmentTargetText(field))
      .filter((id) => !removeIds.has(id))
    writeDepartmentTargetText(field, nextIds)
  }
  setStatus(`已清理 ${issues.length} 个异常部门引用`)
}

function readAdmissionModeLabel(integration: DirectoryIntegration): string {
  if (integration.config.admissionMode === 'auto_for_scoped_departments') {
    const includeCount = integration.config.admissionDepartmentIds.length
    const excludeCount = integration.config.excludeDepartmentIds.length
    const includeLabel = includeCount > 0 ? `${includeCount} 个部门白名单` : '未配置白名单'
    if (excludeCount > 0) return `自动准入 · ${includeLabel} / 排除 ${excludeCount} 个部门`
    return `自动准入 · ${includeLabel}`
  }
  return '自动准入已关闭'
}

function readMemberGroupSyncLabel(integration: DirectoryIntegration): string {
  if (integration.config.memberGroupSyncMode === 'sync_scoped_departments') {
    const count = integration.config.memberGroupDepartmentIds.length
    const governanceParts: string[] = []
    if (integration.config.memberGroupDefaultRoleIds.length > 0) {
      governanceParts.push(`默认角色 ${integration.config.memberGroupDefaultRoleIds.length}`)
    }
    if (integration.config.memberGroupDefaultNamespaces.length > 0) {
      governanceParts.push(`默认开通 ${integration.config.memberGroupDefaultNamespaces.length}`)
    }
    const scopeLabel = count > 0 ? `成员组同步 · ${count} 个部门` : '成员组同步 · 未配置部门'
    return governanceParts.length > 0 ? `${scopeLabel} / ${governanceParts.join(' / ')}` : scopeLabel
  }
  return '成员组同步已关闭'
}

function buildDirectoryDepartmentTreeRows(items: DirectoryDepartment[]): DirectoryDepartmentTreeRow[] {
  if (items.length === 0) return []
  const byExternalId = new Map(items.map((item) => [item.externalDepartmentId, item]))
  const childrenByParent = new Map<string, DirectoryDepartment[]>()
  const roots: DirectoryDepartment[] = []

  for (const item of items) {
    const parentId = item.parentExternalDepartmentId?.trim() || ''
    if (!parentId || !byExternalId.has(parentId)) {
      roots.push(item)
      continue
    }
    const children = childrenByParent.get(parentId) ?? []
    children.push(item)
    childrenByParent.set(parentId, children)
  }

  const sortDepartments = (left: DirectoryDepartment, right: DirectoryDepartment) => (
    left.orderIndex - right.orderIndex
    || left.name.localeCompare(right.name, 'zh-Hans-CN')
    || left.externalDepartmentId.localeCompare(right.externalDepartmentId)
  )
  roots.sort(sortDepartments)
  for (const children of childrenByParent.values()) {
    children.sort(sortDepartments)
  }

  const rows: DirectoryDepartmentTreeRow[] = []
  const visit = (item: DirectoryDepartment, depth: number, seen: Set<string>) => {
    if (seen.has(item.externalDepartmentId)) return
    rows.push({ ...item, depth })
    const nextSeen = new Set(seen)
    nextSeen.add(item.externalDepartmentId)
    for (const child of childrenByParent.get(item.externalDepartmentId) ?? []) {
      visit(child, depth + 1, nextSeen)
    }
  }
  for (const root of roots) visit(root, 0, new Set())
  return rows
}

function normalizeDepartmentSearchValue(value: unknown): string {
  return String(value ?? '').trim().toLocaleLowerCase('zh-Hans-CN')
}

function filterDirectoryDepartmentRows(
  rows: DirectoryDepartmentTreeRow[],
  query: string,
): DirectoryDepartmentTreeRow[] {
  const normalizedQuery = normalizeDepartmentSearchValue(query)
  if (normalizedQuery.length === 0) return rows
  return rows.filter((department) => {
    const searchable = [
      department.name,
      department.fullPath,
      department.externalDepartmentId,
      department.parentExternalDepartmentId,
    ]
      .map(normalizeDepartmentSearchValue)
      .join(' ')
    return searchable.includes(normalizedQuery)
  })
}

function readDepartmentIndentStyle(department: DirectoryDepartmentTreeRow): Record<string, string> {
  return {
    paddingLeft: `${Math.min(department.depth, 8) * 18 + 14}px`,
  }
}

function describeDepartmentParent(department: DirectoryDepartment): string {
  const parentId = department.parentExternalDepartmentId?.trim()
  if (!parentId) return '根部门'
  const parent = departments.value.find((item) => item.externalDepartmentId === parentId)
  return parent ? `${parent.name} (${parent.externalDepartmentId})` : parentId
}

async function selectIntegration(
  integrationId: string,
  options: { keepDepartments?: boolean; keepStatus?: boolean; keepDraft?: boolean } = {},
): Promise<void> {
  const integration = integrations.value.find((item) => item.id === integrationId)
  if (selectedIntegrationId.value !== integrationId) {
    initialReviewSelectionRevision = reviewSelectionRevision
    approvalCardLinkSecretEnvOverrideActive.value = false
    clearMemberRefreshState()
    clearUserSearchState()
    directoryContextVersion += 1
    directorySelectionVersion += 1
    bindingAccountIds.value = new Set<string>()
    unconfirmedBindingIds.clear()
    reviewSelectionPending.value = { rows: new Set<string>(), batches: 0 }
    previewBusy.value = false
    invalidateSyncPreview()
    accountLoadVersion += 1
    alertLoadVersion += 1
    unconfirmedAlertIds.clear()
    scheduleLoadVersion += 1
    runLoadVersion += 1
    reviewLoadVersion += 1
    reviewAppendVersion += 1
    accounts.value = []
    alerts.value = []
    scheduleSnapshot.value = null
    runs.value = []
    runsLoadFailed.value = false
    reviewItems.value = []
    reviewReadFailure.value = null
    accountSnapshotIntegrationId.value = ''
    accountSnapshotHasQuery.value = false
    alertSnapshotIntegrationId.value = ''
    accountsLoadFailed.value = false
    alertsLoadFailed.value = false
    scheduleLoadFailed.value = false
    accountStatusFilter.value = 'all'
    loadingAccounts.value = Boolean(integration)
    loadingAlerts.value = Boolean(integration)
    loadingSchedule.value = Boolean(integration)
    loadingRuns.value = Boolean(integration)
    loadingReviewItems.value = Boolean(integration)
    loadingMoreReviewItems.value = false
    clearManualAdmissionResult()
    clearAutoAdmissionOnboardingPackets()
    clearBatchAdmissionOnboardingPackets()
    // A list click or a navigation-driven switch drops the previous integration's prompt.
    // An automatic first selection, and the selection that follows a save, keep a status
    // written immediately before this call.
    if (!options.keepStatus) setStatus('')
  }
  // A same-integration refresh after a save keeps the loaded tree on screen (pickers stay open,
  // the root-department select does not flip back to a text box) and reloads it in place.
  const keepDepartments = options.keepDepartments === true
    && selectedIntegrationId.value === integrationId
    && departmentsLoaded.value
    && !departmentLoadError.value
  // A same-integration refresh after saving must keep its background sync poll.
  if (pollingRunId.value && pollingIntegrationId !== integrationId) stopRunPolling()
  selectedIntegrationId.value = integrationId
  invalidateConnectionProbe()
  if (!keepDepartments) {
    cancelPendingDepartmentLoad()
    departments.value = []
    departmentsLoaded.value = false
    departmentLoadError.value = ''
    departmentQuery.value = ''
    departmentScopeFilter.value = 'all'
    pickedDepartmentId.value = ''
  }
  manualDepartmentId.value = ''
  manualDepartmentName.value = ''
  clearFocusedAccount()
  if (accountQuery.value.trim() !== appliedAccountQuery) appliedAccountQuery = ''
  else if (accountQueryIntegrationId && accountQueryIntegrationId !== integrationId) applyAccountQuery('')
  accountPage.value = 1
  accountTotal.value = 0
  reviewBatchProgress.value = null
  alertFilter.value = 'all'
  reviewFilter.value = 'all'
  pendingBindingView.value = 'recommended'
  pendingBindingViewTouched.value = false
  pendingBindingManualReason.value = 'all'
  reviewPage.value = 1
  reviewTotal.value = 0
  for (const key of Object.keys(selectedReviewIds)) delete selectedReviewIds[key]
  if (!integration) return
  if (options.keepDraft) reconcileDraft(integration)
  else applyIntegrationToDraft(integration)
  const navigationVersion = directoryContextVersion
  const denials = memberDenialVersion
  await applyInitialDirectoryNavigationBeforeLoads(integrationId)
  if (!isCurrentDirectoryNavigation(navigationVersion, integrationId)) return
  await Promise.all([
    loadRuns(integrationId),
    loadScheduleSnapshot(integrationId),
    loadAlerts(integrationId),
    loadNavigatedMembers(integrationId, denials),
    keepDepartments ? loadDepartments(integrationId, { force: true }) : Promise.resolve(),
  ])
}

function readApiError(payload: unknown, fallback: string): string {
  const shared = adminAccessRefusalMessage(payload)
  if (shared) return shared
  const error = payload && typeof payload === 'object' ? (payload as { error?: { message?: unknown } }).error : undefined
  return typeof error?.message === 'string' && error.message.trim().length > 0 ? error.message : fallback
}

function readApiErrorCode(payload: unknown): string {
  const error = payload && typeof payload === 'object' ? (payload as { error?: { code?: unknown } }).error : undefined
  return typeof error?.code === 'string' ? error.code : ''
}

async function readJson(response: Response): Promise<any> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

async function loadIntegrations(save?: {
  version: number
  integrationId: string
  savedId?: string
  createdDraft?: DirectoryDraft
  onRefreshFailure?: () => void
}): Promise<void> {
  if (!directoryViewActive) return
  const contextVersion = save?.version ?? directorySelectionVersion
  const contextId = save?.integrationId ?? selectedIntegrationId.value
  const listVersion = ++integrationListVersion
  if (integrationsLoadError.value && isCurrentDirectoryContext(contextVersion, contextId)) setStatus('')
  loading.value = true
  integrationsLoadError.value = false
  integrationsLoaded.value = false
  try {
    const response = await apiFetch('/api/admin/directory/integrations')
    const payload = await readJson(response)
    if (listVersion !== integrationListVersion || !directoryViewActive) return
    if (response.status === 401 || response.status === 403) {
      integrations.value = []
      const created = save?.savedId && isCurrentDirectoryContext(contextVersion, contextId) ? save.createdDraft : undefined
      if (selectedIntegrationId.value || created) {
        const edits = created ? Object.entries(draft).filter(([key, value]) => created[key as keyof DirectoryDraft] !== value) : []
        resetDraft()
        // A retry can select again unless the user explicitly started or edited a draft.
        if (edits.length) Object.assign(draft, Object.fromEntries(edits))
        else draftInputBaseline = JSON.stringify(draft)
      }
      integrationsLoadError.value = true
      return
    }
    if (!response.ok) throw new Error(readApiError(payload, '加载目录集成失败'))

    if (payload?.ok !== true || !Array.isArray(payload?.data?.items)) throw new Error('目录集成响应格式错误')
    const previousIntegration = selectedIntegration.value
    integrations.value = payload.data.items
    const refreshedIntegration = selectedIntegration.value
    const scheduleChanged = (
      previousIntegration && refreshedIntegration
      && previousIntegration.id === refreshedIntegration.id
      && (previousIntegration.syncEnabled !== refreshedIntegration.syncEnabled
        || previousIntegration.scheduleCron !== refreshedIntegration.scheduleCron
        || (previousIntegration.scheduleTimezone ?? null) !== (refreshedIntegration.scheduleTimezone ?? null))
    )
    if (scheduleChanged) scheduleSnapshot.value = null

    if ((previewBusy.value || previewResult.value) && previousIntegration
      && (!refreshedIntegration
        || integrationPreviewScope(previousIntegration) !== integrationPreviewScope(refreshedIntegration))) {
      invalidateSyncPreview()
      if (status.value === PREVIEW_SUCCESS_MESSAGE) setStatus('')
    }
    integrationsLoaded.value = true
    loading.value = false
    if (!isCurrentDirectoryContext(contextVersion, contextId)) {
      if (selectedIntegration.value) reconcileDraft(selectedIntegration.value)
      if (scheduleChanged) await loadScheduleSnapshot(refreshedIntegration.id)
      return
    }
    if (save?.savedId) {
      if (integrations.value.some((item) => item.id === save.savedId)) {
        await selectIntegration(save.savedId, {
          keepDepartments: true,
          keepStatus: true,
          keepDraft: contextId === save.savedId,
        })
      } else {
        integrationsLoaded.value = false
        throw new Error(readDirectoryIntegrationMissingMessage(save.savedId))
      }
      return
    }
    const navigation = directoryNavigation.value
    const navigationKey = buildDirectoryNavigationKey(navigation)
    const hasPendingCrossIntegrationNavigation = (
      navigation.accountId.length > 0
      && navigation.integrationId.length > 0
      && navigation.integrationId !== selectedIntegrationId.value
      && navigationKey !== appliedDirectoryNavigationKey.value
    )
    const keepingExplicitDraft = !contextId && contextVersion > 0
      && JSON.stringify(draft) !== draftInputBaseline && !hasPendingCrossIntegrationNavigation
    if (keepingExplicitDraft) return
    if (!selectedIntegrationId.value && integrations.value.length > 0) {
      const requestedIntegrationId = navigation.integrationId
      const requestedIntegration = requestedIntegrationId
        ? integrations.value.find((item) => item.id === requestedIntegrationId)
        : null
      if (requestedIntegrationId && !requestedIntegration) {
        clearFocusedAccountNavigationState()
        const message = readDirectoryIntegrationMissingMessage(requestedIntegrationId)
        setStatus(message, 'error')
        setRouteNavigationFailureNotice({
          kind: 'missing_integration',
          message,
          targetIntegrationId: requestedIntegrationId,
          targetAccountId: navigation.accountId,
          currentIntegrationName: integrations.value[0]?.name ?? '',
        })
      }
      const targetIntegration = requestedIntegration || integrations.value[0]
      if (targetIntegration) await selectIntegration(targetIntegration.id, { keepStatus: true })
    } else if (hasPendingCrossIntegrationNavigation) {
      const targetIntegration = integrations.value.find((item) => item.id === navigation.integrationId)
      if (targetIntegration) {
        await selectIntegration(targetIntegration.id)
        return
      }
      clearFocusedAccountNavigationState()
      const message = readDirectoryIntegrationMissingMessage(navigation.integrationId)
      setStatus(message, 'error')
      setRouteNavigationFailureNotice({
        kind: 'missing_integration',
        message,
        targetIntegrationId: navigation.integrationId,
        targetAccountId: navigation.accountId,
        currentIntegrationName: selectedIntegration.value?.name ?? '',
      })
      const current = integrations.value.find((item) => item.id === selectedIntegrationId.value)
      if (current) {
        reconcileDraft(current)
        if (scheduleChanged) await Promise.all([loadAccounts(current.id), loadScheduleSnapshot(current.id)])
        else await loadAccounts(current.id)
      }
    } else if (selectedIntegrationId.value) {
      const current = integrations.value.find((item) => item.id === selectedIntegrationId.value)
      if (current) {
        if (previousIntegration) {
          reconcileDraft(current)
          if (scheduleChanged) await loadScheduleSnapshot(current.id)
        } else {
          await selectIntegration(current.id)
        }
      }
    }
  } catch (error) {
    if (listVersion !== integrationListVersion || !directoryViewActive) return
    integrationsLoadError.value = !integrationsLoaded.value
    if (isCurrentDirectoryContext(contextVersion, contextId)) {
      if (save?.onRefreshFailure) {
        save.onRefreshFailure()
      } else {
        setStatus(error instanceof Error ? error.message : '加载目录集成失败', 'error')
      }
      if (integrationsLoadError.value && save?.savedId && !contextId) {
        await selectIntegration(save.savedId, { keepStatus: true })
      }
    }
  } finally {
    if (listVersion === integrationListVersion) loading.value = false
  }
}

function readBindingDraft(account: DirectoryAccount): string {
  return bindingDrafts[account.id] ?? describeLocalUserIdentifier(account.localUser) ?? ''
}

function readBindingDraftByAccountId(accountId: string): string {
  const account = accounts.value.find((item) => item.id === accountId)
  if (!account) return bindingDrafts[accountId] ?? ''
  return readBindingDraft(account)
}

function clearFocusedAccount() {
  focusedAccountId.value = ''
  pendingFocusedAccountScroll.value = false
}

function clearFocusedAccountNavigationState() {
  clearFocusedAccount()
  applyAccountQuery('')
  accountStatusFilter.value = 'all'
  accountPage.value = 1
}

function clearRouteNavigationFailureNotice() {
  routeNavigationFailureNotice.value = null
}

async function retryRouteNavigationFailureNotice(): Promise<void> {
  if (!routeNavigationFailureNotice.value || routeNavigationFailureAction.value.length > 0) return
  routeNavigationFailureAction.value = 'retry'
  try {
    appliedDirectoryNavigationKey.value = ''
    await handleDirectoryNavigationChange()
  } finally {
    routeNavigationFailureAction.value = ''
  }
}

function clearFailedDirectoryNavigation() {
  if (!routeNavigationFailureNotice.value || routeNavigationFailureAction.value.length > 0) return
  routeNavigationFailureAction.value = 'clear'
  try {
    const retainedIntegrationId = selectedIntegration.value?.id ?? selectedIntegrationId.value
    const retainedIntegrationName = selectedIntegration.value?.name ?? routeNavigationFailureNotice.value.currentIntegrationName
    clearRouteNavigationFailureNotice()
    replaceDirectoryNavigation({
      integrationId: retainedIntegrationId,
      accountId: '',
      source: '',
      userId: '',
    })
    setStatus(retainedIntegrationName ? `已保留当前目录上下文 ${retainedIntegrationName}` : '已清除失败定位条件')
  } finally {
    routeNavigationFailureAction.value = ''
  }
}

function setRouteNavigationFailureNotice(notice: DirectoryRouteNavigationFailureNotice) {
  routeNavigationFailureNotice.value = notice
}

function readDirectoryIntegrationMissingMessage(integrationId: string): string {
  return `未找到目录集成 ${integrationId}，请确认该集成仍存在或稍后刷新列表重试`
}

function readDirectoryAccountMissingMessage(accountId: string): string {
  return `未找到目录成员 ${accountId}，请确认该成员仍存在`
}

function updateBindingDraft(accountId: string, value: string) {
  bindingDrafts[accountId] = value
  const user = selectedBindingUsers[accountId]
  if (user && value.trim() === describeLocalUserIdentifier(user)) return
  delete selectedBindingUsers[accountId]
  clearMobileOverrideConfirmation(accountId)
  clearMobileConflictHint(accountId)
}

function onBindingDraftInput(accountId: string, event: Event) {
  const target = event.target
  updateBindingDraft(accountId, target instanceof HTMLInputElement ? target.value : '')
  clearBindingSearch(accountId)
}

function readBindingSearchResults(accountId: string): LocalUserOption[] {
  return userSearchResults[accountId] ?? []
}

function readBindingSearchLoading(accountId: string): boolean {
  return userSearchLoading[accountId] ?? false
}

function readBindingSearchError(accountId: string): string {
  return userSearchError[accountId] ?? ''
}

function readBindingSearchEmpty(accountId: string): boolean {
  const results = userSearchResults[accountId]
  return Array.isArray(results) && results.length === 0 && !readBindingSearchLoading(accountId)
}

function setBindingSearchState(accountId: string, state: {
  loading?: boolean
  error?: string
  results?: LocalUserOption[] | null
}) {
  if (typeof state.loading === 'boolean') userSearchLoading[accountId] = state.loading
  if (typeof state.error === 'string') userSearchError[accountId] = state.error
  else delete userSearchError[accountId]
  if (state.results === null) delete userSearchResults[accountId]
  else if (Array.isArray(state.results)) userSearchResults[accountId] = state.results
}

async function searchLocalUsers(accountId: string) {
  const term = readBindingDraftByAccountId(accountId).trim()
  if (!term) {
    clearBindingSearch(accountId)
    return
  }

  const selectionVersion = directorySelectionVersion
  const integrationId = selectedIntegrationId.value
  const token = Symbol()
  const isCurrentSearch = () => userSearchTokens.get(accountId) === token
    && isCurrentDirectoryContext(selectionVersion, integrationId)
  userSearchTokens.set(accountId, token)
  setBindingSearchState(accountId, { loading: true, error: '' })
  try {
    const params = new URLSearchParams({ page: '1', pageSize: '8', q: term })
    const response = await apiFetch(`/api/admin/users?${params.toString()}`)
    const body = await readJson(response)
    if (!isCurrentSearch()) return
    if (!response.ok) throw new Error(readApiError(body, '搜索本地用户失败'))
    const items = body?.data?.items
    if (body?.ok === false || !Array.isArray(items)) throw new Error('搜索本地用户失败')
    setBindingSearchState(accountId, { results: items, loading: false })
  } catch (error) {
    if (!isCurrentSearch()) return
    setBindingSearchState(accountId, {
      results: null,
      loading: false,
      error: error instanceof Error ? error.message : '搜索本地用户失败',
    })
  } finally {
    if (userSearchTokens.get(accountId) === token) userSearchTokens.delete(accountId)
  }
}

function chooseLocalUser(accountId: string, user: LocalUserOption) {
  updateBindingDraft(accountId, describeLocalUserIdentifier(user))
  selectedBindingUsers[accountId] = user
  delete mobileOverrideConfirmations[accountId]
  delete mobileConflictHints[accountId]
  clearBindingSearch(accountId)
}

function applyRecommendedLocalUser(accountId: string, recommendation: DirectoryBindingRecommendation) {
  updateBindingDraft(accountId, describeLocalUserIdentifier(recommendation.localUser))
  selectedBindingUsers[accountId] = recommendation.localUser
  delete mobileOverrideConfirmations[accountId]
  delete mobileConflictHints[accountId]
  clearBindingSearch(accountId)
}

function readSelectedBindingUser(item: DirectoryReviewItem): LocalUserOption | null {
  const id = item.account.id
  if (selectedBindingUsers[id]) return selectedBindingUsers[id]
  return bindingDrafts[id]?.trim() ? null : item.recommendations[0]?.localUser ?? null
}

function hasSelectedBindingUserMobileConflict(item: DirectoryReviewItem): boolean {
  const selectedUser = readSelectedBindingUser(item)
  const accountMobile = item.account.mobile?.trim() || ''
  const userMobile = selectedUser?.mobile?.trim() || ''
  return accountMobile.length > 0 && userMobile.length > 0 && accountMobile !== userMobile
}

function shouldOfferMobileBackfill(item: DirectoryReviewItem): boolean {
  const selectedUser = readSelectedBindingUser(item)
  const accountMobile = item.account.mobile?.trim() || ''
  const userMobile = selectedUser?.mobile?.trim() || ''
  return item.kind === 'pending_binding' && accountMobile.length > 0 && selectedUser !== null && accountMobile !== userMobile
}

// Forget the first click as soon as a replacement queue changes the proposed PATCH.
watch(reviewItems, (items, previous) => {
  for (const id of Object.keys(mobileOverrideConfirmations)) {
    const before = previous.find((row) => row.account.id === id)
    const after = items.find((row) => row.account.id === id)
    const prior = before && readSelectedBindingUser(before)
    const next = after && readSelectedBindingUser(after)
    if (!before || !after || after.kind !== 'pending_binding' || !prior || !next
      || before.account.integrationId !== after.account.integrationId
      || prior.id !== next.id || prior.mobile !== next.mobile
      || before.account.mobile?.trim() !== after.account.mobile?.trim()) {
      clearMobileOverrideConfirmation(id)
    }
  }
}, { flush: 'sync' })

function isAwaitingMobileOverrideConfirmation(accountId: string): boolean {
  return mobileOverrideConfirmations[accountId] === true
}

function clearMobileOverrideConfirmation(accountId: string): void {
  delete mobileOverrideConfirmations[accountId]
}

function readBackfillAndBindLabel(item: DirectoryReviewItem): string {
  if (hasSelectedBindingUserMobileConflict(item)) {
    return isAwaitingMobileOverrideConfirmation(item.account.id) ? '确认覆盖手机号并绑定' : '回填手机号后绑定'
  }
  return '回填手机号后绑定'
}

function memberRefreshKey(section: MemberRefreshSection, accountId: string): string {
  return `${section}:${accountId}`
}

function readMemberRefreshError(section: MemberRefreshSection, accountId: string): string {
  return memberRefreshRows.value[memberRefreshKey(section, accountId)] === 'error'
    ? MEMBER_REFRESH_RETRY_MESSAGE
    : ''
}

function readMemberRefreshPending(section: MemberRefreshSection, accountId: string): boolean {
  return memberRefreshRows.value[memberRefreshKey(section, accountId)] === 'pending'
}

function clearMemberRefreshState(): void {
  memberRefreshRows.value = {}
}

function clearMemberBindingDrafts() {
  for (const key of Object.keys(bindingDrafts)) delete bindingDrafts[key]
  for (const key of Object.keys(selectedBindingUsers)) delete selectedBindingUsers[key]
  for (const key of Object.keys(mobileOverrideConfirmations)) delete mobileOverrideConfirmations[key]
  for (const key of Object.keys(mobileConflictHints)) delete mobileConflictHints[key]
  clearUserSearchState()
}

function captureMemberContext(integrationId: string) {
  const selection = directorySelectionVersion
  const denials = memberDenialVersion
  return () => denials === memberDenialVersion && isCurrentDirectoryContext(selection, integrationId)
}

function memberReadDenied(response: Response): boolean {
  return response.status === 401 || response.status === 403
}

// Both lists and their single-row reads share the administrator check.
// Discard older reads together, retaining the connection and its unsaved settings.
function clearDeniedMemberData(section: MemberRefreshSection, intake?: IntakeFocus): void {
  memberDenialVersion += 1
  accountLoadVersion += 1
  reviewLoadVersion += 1
  reviewAppendVersion += 1
  clearMemberRefreshState()
  clearMemberBindingDrafts()
  for (const key of Object.keys(manualAdmissionDrafts)) delete manualAdmissionDrafts[key]
  for (const key of Object.keys(manualAdmissionExpanded)) delete manualAdmissionExpanded[key]
  clearManualAdmissionResult()
  clearAutoAdmissionOnboardingPackets()
  clearBatchAdmissionOnboardingPackets()
  reviewBatchProgress.value = null
  invalidateSyncPreview()
  clearFocusedAccount()
  clearRouteNavigationFailureNotice()
  if (accountQueryIntegrationId && accountQuery.value.trim() === appliedAccountQuery) applyAccountQuery('')
  accounts.value = []
  accountTotal.value = 0
  accountPage.value = 1
  accountSnapshotIntegrationId.value = ''
  accountSnapshotHasQuery.value = false
  showingIntakeDetail.value = false
  loadingAccounts.value = false
  accountsLoadFailed.value = true
  reviewItems.value = []
  reviewPage.value = 1
  reviewTotal.value = 0
  syncPendingBindingQueueDefaults()
  loadingReviewItems.value = false
  loadingMoreReviewItems.value = false
  reviewReadFailure.value = 'initial'
  setStatus(intake ? `${intake.result}，暂未定位到对应成员。请核对连接后刷新。`
    : '无法查看目录成员，请核对登录状态和管理员权限。', 'error', section)
}

function isSelectedDirectoryAccount(account: DirectoryAccount, accountId: string): boolean {
  return account.id === accountId && account.integrationId === selectedIntegrationId.value
}

async function refreshSingleReviewItem(accountId: string, isCurrent?: () => boolean): Promise<void> {
  const response = await apiFetch(`/api/admin/directory/accounts/${encodeURIComponent(accountId)}/review-item`)
  const body = await readJson(response)
  if (isCurrent && !isCurrent()) return
  if (memberReadDenied(response)) return clearDeniedMemberData('review')
  if (!response.ok) throw new Error(readApiError(body, '刷新待绑定项失败'))
  const item = body?.data?.item
  const normalizedItem = item && typeof item === 'object' ? normalizeReviewItems([item])[0] : undefined
  if (body?.ok !== true || !normalizedItem?.account || !isSelectedDirectoryAccount(normalizedItem.account, accountId)) {
    throw new Error(MEMBER_REFRESH_RETRY_MESSAGE)
  }
  const currentIndex = reviewItems.value.findIndex((entry) => entry.account.id === accountId)
  if (currentIndex >= 0) {
    reviewItems.value = reviewItems.value.map((entry, index) => index === currentIndex ? normalizedItem : entry)
  } else {
    reviewItems.value = [normalizedItem, ...reviewItems.value]
  }
  syncPendingBindingQueueDefaults(initialReviewSelectionRevision === reviewSelectionRevision)
}

function readMobileConflictHint(accountId: string): string {
  return mobileConflictHints[accountId] ?? ''
}

function clearMobileConflictHint(accountId: string): void {
  delete mobileConflictHints[accountId]
}

async function refreshSingleAccount(accountId: string, isCurrent?: () => boolean): Promise<void> {
  const response = await apiFetch(`/api/admin/directory/accounts/${encodeURIComponent(accountId)}`)
  const body = await readJson(response)
  if (isCurrent && !isCurrent()) return
  if (memberReadDenied(response)) return clearDeniedMemberData('accounts')
  if (!response.ok) throw new Error(readApiError(body, '刷新目录成员失败'))
  const account = body?.data?.account as DirectoryAccount | undefined
  if (body?.ok !== true || !account || !isSelectedDirectoryAccount(account, accountId)) {
    throw new Error(MEMBER_REFRESH_RETRY_MESSAGE)
  }
  const currentIndex = accounts.value.findIndex((entry) => entry.id === accountId)
  if (currentIndex >= 0) {
    accounts.value = accounts.value.map((entry, index) => index === currentIndex ? account : entry)
  }
}

async function refreshMember(section: MemberRefreshSection, accountId: string): Promise<void> {
  const key = memberRefreshKey(section, accountId)
  // Navigation replaces the map. A late request can never unlock a new request for the same row.
  const rows = memberRefreshRows.value
  if (rows[key] === 'pending') return
  rows[key] = 'pending'
  const isCurrent = () => directoryViewActive && rows === memberRefreshRows.value
  try {
    if (section === 'review') await refreshSingleReviewItem(accountId, isCurrent)
    else await refreshSingleAccount(accountId, isCurrent)
    if (isCurrent()) delete rows[key]
  } catch {
    if (isCurrent()) rows[key] = 'error'
  }
}

function readRecommendationReasonLabel(reasons: DirectoryBindingRecommendationReason[]): string {
  return reasons.map((reason) => {
    if (reason === 'pending_link') return '已存在待确认匹配'
    if (reason === 'email') return '邮箱精确匹配'
    return '手机号精确匹配'
  }).join(' · ')
}

function readGrantToggle(accountId: string): boolean {
  return grantToggles[accountId] ?? true
}

// The page does NOT re-derive the DT-HARDEN-02 rule from corpId/openId: the server computes
// grantOpenIdAvailable with the same predicate its grant check runs (which also accepts the openId
// a DingTalk login recorded for this person), so the checkbox can never disagree with the server.
function canEnableDingTalkGrant(account: Partial<Pick<DirectoryAccount, 'grantOpenIdAvailable'>>): boolean {
  return account.grantOpenIdAvailable === true
}

function readAccountGrantToggle(account: DirectoryAccount): boolean {
  return canEnableDingTalkGrant(account) && readGrantToggle(account.id)
}

function shouldWarnMissingOpenIdForGrant(account: Partial<Pick<DirectoryAccount, 'grantOpenIdAvailable'>>): boolean {
  return !canEnableDingTalkGrant(account)
}

function updateGrantToggle(accountId: string, value: boolean) {
  grantToggles[accountId] = value
}

function onGrantToggleChange(account: DirectoryAccount, event: Event) {
  const target = event.target
  if (!canEnableDingTalkGrant(account)) {
    updateGrantToggle(account.id, false)
    setStatus(`目录成员 ${account.name} 暂时拿不到 openId，暂不能开通钉钉登录；请先不勾选开通，完成绑定或激活 → 让成员用钉钉扫码登录一次 → 刷新当前成员后再开通（或到用户管理开通）`, 'error')
    return
  }
  updateGrantToggle(account.id, target instanceof HTMLInputElement ? target.checked : true)
}

function clearUserSearchState() {
  for (const key of Object.keys(userSearchResults)) delete userSearchResults[key]
  for (const key of Object.keys(userSearchLoading)) delete userSearchLoading[key]
  for (const key of Object.keys(userSearchError)) delete userSearchError[key]
  userSearchTokens.clear()
}

function clearBindingSearch(accountId: string) {
  userSearchTokens.delete(accountId)
  setBindingSearchState(accountId, { results: null, error: '', loading: false })
}

function buildManualAdmissionDraft(account: DirectoryAccount): ManualAdmissionDraft {
  return {
    name: account.name?.trim() || '',
    email: account.email?.trim() || '',
    username: '',
    mobile: account.mobile?.trim() || '',
  }
}

function readManualAdmissionDraft(account: DirectoryAccount): ManualAdmissionDraft {
  if (!manualAdmissionDrafts[account.id]) {
    manualAdmissionDrafts[account.id] = buildManualAdmissionDraft(account)
  }
  return manualAdmissionDrafts[account.id]
}

function isManualAdmissionExpanded(accountId: string): boolean {
  return manualAdmissionExpanded[accountId] === true
}

function toggleManualAdmission(account: DirectoryAccount): void {
  readManualAdmissionDraft(account)
  manualAdmissionExpanded[account.id] = !isManualAdmissionExpanded(account.id)
}

function onManualAdmissionDraftInput(accountId: string, field: keyof ManualAdmissionDraft, event: Event): void {
  const target = event.target
  const nextValue = target instanceof HTMLInputElement ? target.value : ''
  const current = manualAdmissionDrafts[accountId] ?? {
    name: '',
    email: '',
    username: '',
    mobile: '',
  }
  manualAdmissionDrafts[accountId] = {
    ...current,
    [field]: nextValue,
  }
}

function canSubmitManualAdmission(account: DirectoryAccount): boolean {
  const draft = readManualAdmissionDraft(account)
  return draft.name.trim().length > 0
    && (draft.email.trim().length > 0 || draft.username.trim().length > 0 || draft.mobile.trim().length > 0)
}

function describeLocalUserIdentifier(user: Pick<LocalUserOption, 'id' | 'email' | 'username' | 'mobile'> | null | undefined): string {
  if (!user) return ''
  return user.email || user.username || user.mobile || user.id
}

function describeLocalUserLabel(user: Pick<LocalUserOption, 'id' | 'email' | 'username' | 'mobile' | 'name'> | null | undefined): string {
  if (!user) return ''
  return user.name || describeLocalUserIdentifier(user)
}

function clearManualAdmissionResult(): void {
  manualAdmissionResult.value = null
}

function clearAutoAdmissionOnboardingPackets(): void {
  autoAdmissionOnboardingPackets.value = []
  autoAdmissionPacketsIncomplete.value = false
}

function clearBatchAdmissionOnboardingPackets(): void {
  batchAdmissionOnboardingPackets.value = []
}

function readCreatedLocalUserOption(data: Record<string, unknown>, fallback: ManualAdmissionDraft): LocalUserOption {
  const user = data.user && typeof data.user === 'object' ? data.user as Record<string, unknown> : null
  const id = typeof user?.id === 'string' ? user.id.trim() : ''
  if (!id) {
    throw new Error('创建用户成功但未返回用户 ID')
  }
  return {
    id,
    email: typeof user?.email === 'string' && user.email.trim().length > 0 ? user.email : (fallback.email || null),
    username: typeof user?.username === 'string' && user.username.trim().length > 0 ? user.username : (fallback.username || null),
    name: typeof user?.name === 'string' && user.name.trim().length > 0 ? user.name : fallback.name,
    mobile: typeof user?.mobile === 'string' && user.mobile.trim().length > 0 ? user.mobile : null,
    role: typeof user?.role === 'string' && user.role.trim().length > 0 ? user.role : 'user',
    is_active: typeof user?.is_active === 'boolean' ? user.is_active : true,
  }
}

function readAutoAdmissionOnboardingPackets(data: Record<string, unknown> | undefined): AutoAdmissionOnboardingPacket[] {
  const rawPackets = Array.isArray(data?.autoAdmissionOnboardingPackets) ? data.autoAdmissionOnboardingPackets : []
  return readDirectoryOnboardingPackets(rawPackets)
}

function readBatchAdmissionOnboardingPackets(data: Record<string, unknown> | undefined): AutoAdmissionOnboardingPacket[] {
  const rawPackets = Array.isArray(data?.onboardingPackets) ? data.onboardingPackets : []
  return readDirectoryOnboardingPackets(rawPackets)
}

function readDirectoryOnboardingPackets(rawPackets: unknown[]): AutoAdmissionOnboardingPacket[] {
  return rawPackets.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const packet = entry as Record<string, unknown>
    const userId = typeof packet.userId === 'string' ? packet.userId.trim() : ''
    if (!userId) return []
    return [{
      userId,
      name: typeof packet.name === 'string' ? packet.name : '',
      email: typeof packet.email === 'string' && packet.email.trim().length > 0 ? packet.email : null,
      username: typeof packet.username === 'string' && packet.username.trim().length > 0 ? packet.username : null,
      mobile: typeof packet.mobile === 'string' && packet.mobile.trim().length > 0 ? packet.mobile : null,
      temporaryPassword: typeof packet.temporaryPassword === 'string' ? packet.temporaryPassword : '',
      onboarding: packet.onboarding && typeof packet.onboarding === 'object'
        ? packet.onboarding as OnboardingPacket
        : null,
    }]
  })
}

function stampDirectoryOnboardingPackets(
  packets: AutoAdmissionOnboardingPacket[],
  integrationName: string,
): AutoAdmissionOnboardingPacket[] {
  return packets.map((packet) => ({
    ...packet,
    integrationName,
  }))
}

function buildPayload() {
  const corpName = draft.corpName.trim()
  const currentCorpName = selectedIntegration.value?.config.corpName ?? ''
  const appName = draft.appName.trim()
  const currentAppName = selectedIntegration.value?.config.appName ?? ''
  return {
    integrationId: selectedIntegration.value?.id,
    name: draft.name.trim(),
    corpId: draft.corpId.trim(),
    ...(corpName !== currentCorpName ? { corpName } : {}),
    ...(appName !== currentAppName ? { appName } : {}),
    appKey: draft.appKey.trim(),
    appSecret: draft.appSecret.trim(),
    rootDepartmentId: draft.rootDepartmentId.trim() || '1',
    baseUrl: draft.baseUrl.trim(),
    pageSize: Number(draft.pageSize || 50),
    admissionMode: draft.admissionMode,
    admissionDepartmentIds: parseAdmissionDepartmentIdsText(draft.admissionDepartmentIdsText),
    excludeDepartmentIds: parseAdmissionDepartmentIdsText(draft.excludeDepartmentIdsText),
    memberGroupSyncMode: draft.memberGroupSyncMode,
    memberGroupDepartmentIds: parseAdmissionDepartmentIdsText(draft.memberGroupDepartmentIdsText),
    memberGroupDefaultRoleIds: parseAdmissionDepartmentIdsText(draft.memberGroupDefaultRoleIdsText),
    memberGroupDefaultNamespaces: parseAdmissionDepartmentIdsText(draft.memberGroupDefaultNamespacesText),
    status: draft.status,
    scheduleCron: draft.scheduleCron.trim(),
    defaultDeprovisionPolicy: draft.defaultDeprovisionPolicy,
    syncEnabled: draft.syncEnabled,
  }
}

async function saveIntegration() {
  const savedIntegrationId = selectedIntegrationId.value
  if (savedIntegrationId && !selectedIntegration.value) return
  if (draftIsStale.value) {
    setStatus(staleDraftMessage, 'error')
    return
  }
  const creating = savedIntegrationId.length === 0
  const contextVersion = directorySelectionVersion
  busy.value = true
  try {
    // The card URL is edited on this page but saved by a separate request.
    const storedCardUrl = selectedIntegration.value?.config.approvalCardPublicAppUrl ?? ''
    const connectionDraft = () => JSON.stringify({ ...draft, approvalCardPublicAppUrl: undefined })
    const submittedDraft = connectionDraft()
    const createdDraft = creating ? { ...draft } : undefined
    const payload = buildPayload()
    const path = creating
      ? '/api/admin/directory/integrations'
      : `/api/admin/directory/integrations/${savedIntegrationId}`
    const method = creating ? 'POST' : 'PUT'
    const response = await apiFetch(path, {
      method,
      body: JSON.stringify(payload),
    })
    if (directoryViewActive && response.ok && !creating && selectedIntegrationId.value === savedIntegrationId) {
      invalidateSyncPreview()
    }
    const body = await readJson(response)
    if (!directoryViewActive) return
    if (!response.ok) throw new Error(readApiError(body, '保存目录集成失败'))

    const integration = body?.data?.integration as DirectoryIntegration | undefined
    if (!creating && integration?.id === savedIntegrationId) {
      // Record the confirmed write even if the following list refresh fails.
      integrations.value = integrations.value.map((item) => item.id === savedIntegrationId ? integration : item)
      if (selectedIntegrationId.value === savedIntegrationId) {
        const sameContext = isCurrentDirectoryContext(contextVersion, savedIntegrationId)
        if (sameContext && connectionDraft() === submittedDraft) {
          const cardUrl = draft.approvalCardPublicAppUrl
          Object.assign(draft, integrationDraftFields(integration))
          recordDraftBaseline(integration)
          if (cardUrl !== storedCardUrl) draft.approvalCardPublicAppUrl = cardUrl
        } else if (sameContext) {
          // A post-request edit can equal the old input baseline; compare against the confirmed fields.
          draftInputBaseline = JSON.stringify({
            ...draft,
            ...integrationDraftFields(integration),
            appSecret: '',
            workNotificationAgentId: '',
            workNotificationTestUserId: '',
          })
          reconcileDraft(integration)
        } else {
          reconcileDraft(integration)
        }
        if (sameContext && draft.appSecret.trim() === payload.appSecret) draft.appSecret = ''
        if (!draftIsStale.value) setStatus('目录集成已更新')
      }
    }
    if (isCurrentDirectoryContext(contextVersion, savedIntegrationId)) {
      setStatus(creating ? '目录集成已创建' : '目录集成已更新', 'info', 'save')
      invalidateConnectionProbe()
    }
    await loadIntegrations({
      version: contextVersion,
      integrationId: savedIntegrationId,
      savedId: integration?.id,
      createdDraft,
    })
  } catch (error) {
    if (!isCurrentDirectoryContext(contextVersion, savedIntegrationId)) return
    setStatus(error instanceof Error ? error.message : '保存目录集成失败', 'error')
  } finally {
    if (statusSource === 'save') statusSource = undefined
    busy.value = false
  }
}

let probeEditVersion = 0

function invalidateConnectionProbe() {
  probeEditVersion += 1
  testResult.value = null
  if (statusSource === 'probe') setStatus('')
}

watch(
  [
    () => draft.name.trim().length > 0,
    () => draft.corpId.trim(),
    () => draft.appKey.trim(),
    () => draft.appSecret.trim(),
    () => draft.rootDepartmentId.trim() || '1',
    () => draft.baseUrl.trim(),
    () => Number(draft.pageSize || 50),
  ],
  invalidateConnectionProbe,
  { flush: 'sync' },
)

async function testIntegration() {
  const integrationId = selectedIntegrationId.value
  const contextVersion = directorySelectionVersion
  const probeVersion = probeEditVersion
  busy.value = true
  try {
    const response = await apiFetch('/api/admin/directory/integrations/test', {
      method: 'POST',
      body: JSON.stringify(buildPayload()),
    })
    const body = await readJson(response)
    if (!isCurrentDirectoryContext(contextVersion, integrationId)) return
    if (probeVersion !== probeEditVersion) return
    if (!response.ok) throw new Error(readApiError(body, '目录连通性测试失败'))
    testResult.value = body?.data ?? null
    // The test reads samples only: name what was read, never a blanket pass.
    setStatus(testResult.value?.summary?.code === 'healthy'
      ? '目录连通性测试：抽样接口读取成功（未验证全员范围与扫码登录）'
      : '目录连通性测试完成，请查看诊断结论', 'info', 'probe')
  } catch (error) {
    if (!isCurrentDirectoryContext(contextVersion, integrationId)) return
    if (probeVersion !== probeEditVersion) return
    // A failed test must not leave an earlier result on screen as if it were current.
    testResult.value = null
    setStatus(error instanceof Error ? error.message : '目录连通性测试失败', 'error', 'probe')
  } finally {
    busy.value = false
  }
}

function buildWorkNotificationPayload() {
  return {
    integrationId: selectedIntegration.value?.id ?? '',
    agentId: draft.workNotificationAgentId.trim(),
    recipientUserId: draft.workNotificationTestUserId.trim(),
  }
}

const inlineStatusTarget = computed(() =>
  activeDirectoryTab.value === 'settings' && selectedIntegration.value && status.value
    ? statusLocation.value
    : null,
)

function setWorkNotificationStatus(message: string, tone: 'info' | 'error' | 'warning' = 'info') {
  setStatus(message, tone)
  statusLocation.value = 'work-notification'
}

function setApprovalCardStatus(message: string, tone: 'info' | 'error' | 'warning' = 'info') {
  setStatus(message, tone)
  statusLocation.value = 'approval-card'
}

function malformedWorkNotificationAgentId(agentId: string) {
  return agentId !== '' && !/^\d{1,32}$/.test(agentId)
}

function validateWorkNotificationInput({ integrationId, agentId }: ReturnType<typeof buildWorkNotificationPayload>): boolean {
  if (!integrationId) {
    setWorkNotificationStatus('请先选择或创建钉钉目录集成', 'error')
    return false
  }
  // Testing with a blank input uses the stored Agent ID.
  if (malformedWorkNotificationAgentId(agentId)) {
    setWorkNotificationStatus('工作通知 Agent ID 需为 1 至 32 位数字', 'error')
    statusSource = 'workNotificationAgentId'
    return false
  }
  return true
}

const WORK_NOTIFICATION_TEST_UNCONFIRMED = '无法确认工作通知测试结果。如已填写接收人，请在接收设备上核对测试消息。'
const WORK_NOTIFICATION_SAVE_UNCONFIRMED = '无法确认工作通知 Agent ID 保存结果。请先核对当前工作通知配置状态。'
const WORK_NOTIFICATION_SCOPE_HINT = '服务器配置优先，本次未单独验证所选应用的发送配置。'
const WORK_NOTIFICATION_SAVED = '本次提交的工作通知 Agent ID 已保存。保存时仅获取访问令牌，未发送测试消息。' + WORK_NOTIFICATION_SCOPE_HINT

function readWorkNotificationAccessRefusal(status: number, body: unknown): string | null {
  const code = readApiErrorCode(body)
  const accessDenied = (status === 401 && code === 'UNAUTHENTICATED')
    || (status === 403 && code === 'FORBIDDEN')
  return adminAccessRefusalMessage(body)
    ?? (accessDenied ? '请使用管理员账号登录。' : null)
}

function confirmsWorkNotification(
  body: { ok?: unknown; data?: { result?: {
    integration?: { id?: unknown }
    accessTokenVerified?: unknown
    notificationSent?: unknown
    saved?: unknown
  } } } | null,
  integrationId: string,
  notificationSent: boolean,
  saving = false,
): boolean {
  const result = body?.data?.result
  return body?.ok === true
    && result?.integration?.id === integrationId
    && result.accessTokenVerified === true
    && result.notificationSent === notificationSent
    && (!saving || result.saved === true)
}

const WORK_NOTIFICATION_PREVIOUS_TEST = '先前提交的工作通知测试：'
watch(
  [() => draft.workNotificationAgentId.trim(), () => draft.workNotificationTestUserId.trim()],
  ([agentId]) => {
    if (statusSource === 'workNotificationAgentId' && !malformedWorkNotificationAgentId(agentId)) setStatus('')
    if (!workNotificationTestReceiptCurrent) return
    workNotificationTestReceiptCurrent = false
    status.value = WORK_NOTIFICATION_PREVIOUS_TEST + status.value
  },
  { flush: 'sync' },
)

const WORK_NOTIFICATION_TEST_PENDING = '工作通知测试进行中'
const WORK_NOTIFICATION_SAVE_PENDING = '工作通知 Agent ID 保存进行中'
const { workNotificationSavePending, startWorkNotificationSave, workNotificationTestPending, previousWorkTest, startWorkNotificationTest } = useWorkNotificationTest(selectedIntegrationId, (discard) => {
  busy.value = false
  if (discard && status.value === WORK_NOTIFICATION_TEST_PENDING) setStatus('')
}, (discard) => {
  busy.value = false
  if (discard && status.value === WORK_NOTIFICATION_SAVE_PENDING) setStatus('')
})

async function testWorkNotificationAgentId() {
  const payload = buildWorkNotificationPayload()
  const contextVersion = directorySelectionVersion
  if (!validateWorkNotificationInput(payload)) return
  const test = startWorkNotificationTest(payload.integrationId)
  if (!test) return
  let warning: 'unknown' | 'unconfirmed' | undefined
  function showResult(message: string, tone: 'info' | 'error' | 'warning' = 'info') {
    if (tone === 'warning') warning ??= 'unconfirmed'
    if (!test?.isCurrent() || !isCurrentDirectoryContext(contextVersion, payload.integrationId)) return
    const latestInputsMatch = draft.workNotificationAgentId.trim() === payload.agentId
      && draft.workNotificationTestUserId.trim() === payload.recipientUserId
    setWorkNotificationStatus(latestInputsMatch ? message : WORK_NOTIFICATION_PREVIOUS_TEST + message, tone)
    workNotificationTestReceiptCurrent = latestInputsMatch
  }

  busy.value = true
  setWorkNotificationStatus(WORK_NOTIFICATION_TEST_PENDING)
  try {
    const response = await apiFetch('/api/admin/directory/dingtalk/work-notification/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
    const body = await readJson(response)
    if (!response.ok) {
      const code = readApiErrorCode(body)
      const refusal = readWorkNotificationAccessRefusal(response.status, body)
      if (code === 'DINGTALK_TEST_SEND_OUTCOME_UNKNOWN') {
        warning = 'unknown'
        showResult('无法确认工作通知测试结果。消息可能已送达，请先在接收设备上核对。', 'warning')
      } else if (refusal) {
        showResult(refusal, 'error')
      } else if (response.status === 400 && code === 'DINGTALK_WORK_NOTIFICATION_TEST_FAILED') {
        showResult('工作通知 Agent ID 测试未通过。请核对应用凭据、Agent ID 和测试接收人。', 'error')
      } else {
        showResult(WORK_NOTIFICATION_TEST_UNCONFIRMED, 'warning')
      }
      return
    }
    const notificationSent = Boolean(payload.recipientUserId)
    if (!confirmsWorkNotification(body, payload.integrationId, notificationSent)) {
      showResult(WORK_NOTIFICATION_TEST_UNCONFIRMED, 'warning')
      return
    }
    showResult(notificationSent
      ? '工作通知测试请求已受理，请在接收设备上核对是否送达。' + WORK_NOTIFICATION_SCOPE_HINT
      : '已获取应用访问令牌，未发送测试消息，也未验证所填的 Agent ID。' + WORK_NOTIFICATION_SCOPE_HINT)
  } catch {
    showResult(WORK_NOTIFICATION_TEST_UNCONFIRMED, 'warning')
  } finally {
    test.finish(payload.recipientUserId ? warning : undefined)
  }
}

async function saveWorkNotificationAgentId() {
  const payload = buildWorkNotificationPayload()
  const contextVersion = directorySelectionVersion
  if (!validateWorkNotificationInput(payload)) return
  if (!payload.agentId) {
    setWorkNotificationStatus('请填写工作通知 Agent ID', 'error')
    return
  }
  const save = startWorkNotificationSave(payload.integrationId)
  if (!save) return
  const isCurrent = () => save.isCurrent() && isCurrentDirectoryContext(contextVersion, payload.integrationId)
  busy.value = true
  setWorkNotificationStatus(WORK_NOTIFICATION_SAVE_PENDING)
  try {
    const response = await apiFetch('/api/admin/directory/dingtalk/work-notification', {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
    const body = await readJson(response)
    if (!isCurrent()) return
    if (!response.ok) {
      const refusal = readWorkNotificationAccessRefusal(response.status, body)
      // The route can return the same 400 before or after the write.
      setWorkNotificationStatus(refusal ?? WORK_NOTIFICATION_SAVE_UNCONFIRMED, refusal ? 'error' : 'warning')
      return
    }
    // The save validates the token without sending, including when a test recipient is entered.
    if (!confirmsWorkNotification(body, payload.integrationId, false, true)) {
      setWorkNotificationStatus(WORK_NOTIFICATION_SAVE_UNCONFIRMED, 'warning')
      return
    }
    const integration = selectedIntegration.value
    if (integration) integration.config.workNotificationAgentIdConfigured = true
    if (draft.workNotificationAgentId.trim() === payload.agentId) draft.workNotificationAgentId = ''
    save.releasePending()
    let refreshFailed = false
    await loadIntegrations({
      version: contextVersion,
      integrationId: payload.integrationId,
      onRefreshFailure: () => { refreshFailed = true },
    })
    if (!isCurrent()) return
    const refreshWarning = refreshFailed ? '目录列表刷新未完成。' : ''
    const unsavedHint = draft.workNotificationAgentId.trim() ? '当前输入尚未保存。' : ''
    setWorkNotificationStatus(`${WORK_NOTIFICATION_SAVED}${refreshWarning}${unsavedHint}`, refreshFailed ? 'warning' : 'info')
  } catch {
    if (isCurrent()) {
      setWorkNotificationStatus(WORK_NOTIFICATION_SAVE_UNCONFIRMED, 'warning')
    }
  } finally {
    save.finish()
  }
}

// Card-config lock §3.3 必做交互: regenerate is destructive for in-flight links → explicit
// ElMessageBox warning confirm (service API — works app-wide even though this view is hand-rolled).
async function confirmApprovalCardSecretRegenerate(): Promise<boolean> {
  try {
    await ElMessageBox.confirm(
      '重新生成将使已发出但未处理的审批卡片链接失效，确定吗？',
      '重新生成密钥',
      { type: 'warning', confirmButtonText: '重新生成', cancelButtonText: '取消' },
    )
    return true
  } catch {
    return false
  }
}

// Only pre-write refusals prove nothing changed. Even a 400 can come from audit after the write.
function approvalCardRefusal(status: number, code: string): string | null {
  if (status === 401 && code === 'UNAUTHENTICATED') return '请登录后重试'
  if (status === 403 && code === 'FORBIDDEN') return '仅系统管理员可配置审批卡片'
  if (status === 404 && code === 'DIRECTORY_NOT_FOUND') return '目录集成不存在，请刷新列表'
  if (status === 400 && code === 'DIRECTORY_INTEGRATION_ID_INVALID') return '目录集成标识无效，请刷新列表'
  return null
}

// Advance only the field written by this card action. Keep edits made before and during the
// request dirty, and never bless an unrelated replacement of the saved integration.
function applyApprovalCardChange(start: DirectoryIntegration, current: DirectoryIntegration, fields: {
  approvalCardLinkSecretConfigured?: true
  approvalCardPublicAppUrl?: string | null
}) {
  const saved = { ...current, config: { ...current.config, ...fields } }
  const currentVersion = integrationDraftVersion(current)
  // A manual refresh may observe this write before its receipt. Only accept that exact change.
  const observedWrite = draftRecordBaseline.value === integrationDraftVersion(start)
    && currentVersion === integrationDraftVersion({ ...start, config: { ...start.config, ...fields } })
  if (draftRecordBaseline.value === currentVersion || observedWrite) {
    draftRecordBaseline.value = integrationDraftVersion(saved)
    if (fields.approvalCardPublicAppUrl !== undefined) {
      draftInputBaseline = JSON.stringify({
        ...JSON.parse(draftInputBaseline),
        approvalCardPublicAppUrl: fields.approvalCardPublicAppUrl ?? '',
      })
    }
  }
  integrations.value = integrations.value.map((item) => item.id === current.id ? saved : item)
}

// CFG-3 (card-config lock §3.3): generate button never sends a secret — it only asks the
// backend to generate+store one (encrypted) and returns presence booleans, never the value.
async function generateApprovalCardLinkSecret() {
  if (approvalCardBusy.value) return
  const integration = selectedIntegration.value
  if (!integration) {
    setApprovalCardStatus('请先选择或创建钉钉目录集成', 'error')
    return
  }
  const version = directorySelectionVersion
  const first = approvalCardSecretState.value === 'missing'
  const uncertain = '无法确认一键卡片密钥生成结果，请刷新列表核对'
  approvalCardBusy.value = true
  try {
    if (!first && !(await confirmApprovalCardSecretRegenerate())) return
    if (!isCurrentDirectoryContext(version, integration.id) || !selectedIntegration.value) return
    // An interrupted rotation also needs confirmation if a later list predates the stored secret.
    if (!approvalCardSecretWrites.has(integration.id)) approvalCardSecretWrites.set(integration.id, 'unknown')
    const response = await apiFetch(`/api/admin/directory/integrations/${integration.id}/approval-card-config/secret/generate`, {
      method: 'POST',
    })
    const body = await readJson(response)
    if (!isCurrentDirectoryContext(version, integration.id) || !selectedIntegration.value) return
    const result = body?.data?.status
    if (!response.ok || body?.ok !== true || result?.integration?.id !== integration.id
      || result.linkSecret?.configured !== true) {
      const refusal = body?.ok === false ? approvalCardRefusal(response.status, readApiErrorCode(body)) : null
      if (first && refusal) approvalCardSecretWrites.delete(integration.id)
      setApprovalCardStatus(refusal ?? uncertain, 'error')
      return
    }
    approvalCardSecretWrites.set(integration.id, 'configured')
    applyApprovalCardChange(integration, selectedIntegration.value, { approvalCardLinkSecretConfigured: true })
    approvalCardLinkSecretEnvOverrideActive.value = result.linkSecret.envOverrideActive === true
    setApprovalCardStatus('已生成新的一键卡片密钥')
    await loadIntegrations({
      version,
      integrationId: integration.id,
      onRefreshFailure: () => setApprovalCardStatus('密钥已生成，列表刷新失败，请重试加载集成', 'warning'),
    })
  } catch {
    if (isCurrentDirectoryContext(version, integration.id) && selectedIntegration.value) setApprovalCardStatus(uncertain, 'error')
  } finally {
    approvalCardBusy.value = false
  }
}

function buildApprovalCardConfigPayload() {
  return {
    publicAppUrl: draft.approvalCardPublicAppUrl.trim(),
  }
}

async function saveApprovalCardPublicAppUrl() {
  if (approvalCardBusy.value) return
  const integration = selectedIntegration.value
  if (!integration) {
    setApprovalCardStatus('请先选择或创建钉钉目录集成', 'error')
    return
  }
  const version = directorySelectionVersion
  const payload = buildApprovalCardConfigPayload()
  const addressResult = (message: string, tone: 'info' | 'error' | 'warning' = 'info') => {
    const late = draft.approvalCardPublicAppUrl.trim() !== payload.publicAppUrl
    setApprovalCardStatus(late ? `${message}（对应先前提交的地址，当前输入未在本次提交中保存）` : message, tone)
  }
  const uncertain = '无法确认一键卡片对外访问地址保存结果，请刷新列表核对'
  approvalCardBusy.value = true
  try {
    const response = await apiFetch(`/api/admin/directory/integrations/${integration.id}/approval-card-config`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
    const body = await readJson(response)
    if (!isCurrentDirectoryContext(version, integration.id) || !selectedIntegration.value) return
    const result = body?.data?.status
    const stored = payload.publicAppUrl || null
    if (!response.ok || body?.ok !== true || result?.integration?.id !== integration.id
      || result.publicAppUrl?.storedValue !== stored) {
      const code = body?.ok === false ? readApiErrorCode(body) : ''
      const validation = response.status === 400 && code === 'APPROVAL_CARD_CONFIG_SAVE_FAILED'
        ? ['publicAppUrl must be an absolute http(s) URL', 'publicAppUrl must use http or https']
          .find((sentence) => sentence === body.error.message)
        : null
      addressResult(validation ?? approvalCardRefusal(response.status, code) ?? uncertain, 'error')
      return
    }
    applyApprovalCardChange(integration, selectedIntegration.value, { approvalCardPublicAppUrl: stored })
    const savedMessage = result.publicAppUrl?.envOverrideActive === true
      ? '一键卡片对外访问地址已保存，当前仍使用部署配置。'
      : '一键卡片对外访问地址已保存'
    addressResult(savedMessage)
    await loadIntegrations({
      version,
      integrationId: integration.id,
      onRefreshFailure: () => addressResult(savedMessage.replace(/。$/, '') + '，列表刷新失败，请重试加载集成', 'warning'),
    })
  } catch {
    if (isCurrentDirectoryContext(version, integration.id) && selectedIntegration.value) addressResult(uncertain, 'error')
  } finally {
    approvalCardBusy.value = false
  }
}

const SYNC_UNCONFIRMED = '目录同步结果尚未确认，请刷新运行记录核对后再决定是否重试'
const ASYNC_SYNC_UNCONFIRMED = '后台同步是否启动尚未确认，请刷新运行记录核对后再决定是否重试'

// A run can commit before the response fails. Only a known refusal warrants retry advice.
function syncRefusal(status: number, body: { ok?: unknown } | null): string | null {
  if (body?.ok !== false) return null
  const code = readApiErrorCode(body)
  if (status === 409 && code === 'DIRECTORY_SYNC_IN_PROGRESS') return buildSyncInProgressMessage(body)
  return syncRefusalMessage(status, code)
}

function invalidateSyncPreview() {
  unconfirmedPreviewRuns.clear()
  previewScopeVersion += 1
  previewResult.value = null
}

async function syncIntegration() {
  const integration = selectedIntegration.value
  if (!integration || manualSyncBlocked.value) return
  const integrationId = integration.id
  const integrationName = integration.name
  const isCurrent = captureMemberContext(integrationId)
  busy.value = true
  try {
    clearAutoAdmissionOnboardingPackets()
    const response = await apiFetch(`/api/admin/directory/integrations/${integrationId}/sync`, {
      method: 'POST',
    })
    const body = await readJson(response)
    if (!isCurrent()) return
    if (!confirmedSyncRunId('manual', integrationId, response.status, body)) {
      setStatus(syncRefusal(response.status, body) ?? SYNC_UNCONFIRMED, 'error')
      return
    }
    invalidateSyncPreview()
    const runStats = body.data.run.stats ?? {}
    const { usable, incomplete } = checkAutoAdmissionPackets(
      readAutoAdmissionOnboardingPackets(body.data),
      body.data.autoAdmissionOnboardingPackets,
      runStats.autoAdmittedNoEmailCount,
    )
    autoAdmissionOnboardingPackets.value = stampDirectoryOnboardingPackets(usable, integrationName)
    autoAdmissionPacketsIncomplete.value = incomplete
    const conflictSummary = describeOwnershipConflicts(runStats)
    const autoAdmittedCount = Number(body?.data?.run?.stats?.autoAdmittedCount ?? 0)
    const autoAdmittedNoEmailCount = usable.length
    const autoAdmissionSkippedMissingEmailCount = Number(body?.data?.run?.stats?.autoAdmissionSkippedMissingEmailCount ?? 0)
    const autoAdmissionExcludedCount = Number(body?.data?.run?.stats?.autoAdmissionExcludedCount ?? 0)
    const memberGroupsSyncedCount = Number(body?.data?.run?.stats?.memberGroupsSyncedCount ?? 0)
    const memberGroupsCreatedCount = Number(body?.data?.run?.stats?.memberGroupsCreatedCount ?? 0)
    const memberGroupGovernedUserCount = Number(body?.data?.run?.stats?.memberGroupGovernedUserCount ?? 0)
    const memberGroupDefaultRoleAssignmentsCount = Number(body?.data?.run?.stats?.memberGroupDefaultRoleAssignmentsCount ?? 0)
    const memberGroupDefaultNamespaceAdmissionsCount = Number(body?.data?.run?.stats?.memberGroupDefaultNamespaceAdmissionsCount ?? 0)
    if (
      conflictSummary
      || incomplete
      || autoAdmittedCount > 0
      || autoAdmittedNoEmailCount > 0
      || autoAdmissionSkippedMissingEmailCount > 0
      || autoAdmissionExcludedCount > 0
      || memberGroupsSyncedCount > 0
      || memberGroupGovernedUserCount > 0
    ) {
      const parts = [conflictSummary || '目录同步已完成']
      if (autoAdmittedCount > 0) parts.push(`自动准入 ${autoAdmittedCount} 位成员`)
      if (incomplete) parts.push('请核对本次自动准入结果')
      else if (autoAdmittedNoEmailCount > 0) parts.push(`其中 ${autoAdmittedNoEmailCount} 位成员无邮箱，已生成平台登录账号和临时密码`)
      if (autoAdmissionSkippedMissingEmailCount > 0) parts.push(`${autoAdmissionSkippedMissingEmailCount} 位成员因缺少邮箱未自动创建`)
      if (autoAdmissionExcludedCount > 0) parts.push(`${autoAdmissionExcludedCount} 位成员命中排除部门，未自动创建`)
      if (memberGroupsSyncedCount > 0) {
        if (memberGroupsCreatedCount > 0) {
          parts.push(`同步 ${memberGroupsSyncedCount} 个成员组（新建 ${memberGroupsCreatedCount} 个）`)
        } else {
          parts.push(`同步 ${memberGroupsSyncedCount} 个成员组`)
        }
      }
      if (memberGroupGovernedUserCount > 0) {
        const governanceDetails: string[] = []
        if (memberGroupDefaultRoleAssignmentsCount > 0) governanceDetails.push(`角色新增 ${memberGroupDefaultRoleAssignmentsCount} 项`)
        if (memberGroupDefaultNamespaceAdmissionsCount > 0) governanceDetails.push(`插件开通新增 ${memberGroupDefaultNamespaceAdmissionsCount} 项`)
        parts.push(
          governanceDetails.length > 0
            ? `为 ${memberGroupGovernedUserCount} 位成员补齐默认治理（${governanceDetails.join('，')}）`
            : `为 ${memberGroupGovernedUserCount} 位成员补齐默认治理`,
        )
      }
      setStatus(parts.join('，'), conflictSummary || incomplete ? 'warning' : 'info')
    } else {
      setStatus('目录同步已完成')
    }
    await refreshAfterDirectorySync(integrationId)
  } catch {
    if (!isCurrent()) return
    setStatus(SYNC_UNCONFIRMED, 'error')
  } finally {
    busy.value = false
  }
}

/** The post-sync panel refresh both the synchronous and the background (polled) path share. */
async function refreshAfterDirectorySync(integrationId: string): Promise<void> {
  await Promise.all([
    loadIntegrations(),
    loadRuns(integrationId),
    loadScheduleSnapshot(integrationId),
    loadAlerts(integrationId),
    loadReviewItems(integrationId),
    loadAccounts(integrationId),
    departmentsLoaded.value ? loadDepartments(integrationId, { force: true }) : Promise.resolve(),
  ])
}

function readActiveRunId(payload: unknown): string {
  const error = payload && typeof payload === 'object'
    ? (payload as { error?: { details?: unknown } }).error
    : undefined
  const details = error && typeof error === 'object' ? error.details : undefined
  const activeRunId = details && typeof details === 'object'
    ? (details as { activeRunId?: unknown }).activeRunId
    : undefined
  return typeof activeRunId === 'string' ? activeRunId : ''
}

/** #4049: 409 DIRECTORY_SYNC_IN_PROGRESS carries details.activeRunId — surface it, not a generic error. */
function buildSyncInProgressMessage(payload: unknown): string {
  const activeRunId = readActiveRunId(payload)
  return activeRunId ? `已有同步在进行中（运行 ${activeRunId}）` : '已有同步在进行中'
}

// DT-OPS-02 dry-run preview: read-only, but it performs a FULL DingTalk directory pull —
// hence its own busy flag and the same 409 lease refusal handling as the sync triggers.
async function previewSync() {
  const integration = selectedIntegration.value
  if (!integration || previewBusy.value || previewBlockedBySync.value) return
  const contextVersion = directorySelectionVersion
  const scopeVersion = previewScopeVersion
  const isCurrentPreview = () => scopeVersion === previewScopeVersion
    && isCurrentDirectoryContext(contextVersion, integration.id)
  previewBusy.value = true
  unconfirmedPreviewRuns.clear()
  previewResult.value = null
  setStatus('')
  try {
    const response = await apiFetch(`/api/admin/directory/integrations/${integration.id}/sync/preview`, {
      method: 'POST',
    })
    const body = await readJson(response)
    if (!isCurrentPreview()) return
    if (!response.ok) {
      if (readApiErrorCode(body) === 'DIRECTORY_SYNC_IN_PROGRESS') {
        setStatus(buildSyncInProgressMessage(body), 'error')
        return
      }
      throw new Error(readApiError(body, '同步预览失败'))
    }
    const preview: unknown = body?.data?.preview
    if (body?.ok !== true || !validSyncPreview(preview) || preview.integrationId !== integration.id) {
      throw new Error('同步预览未返回结果')
    }
    previewResult.value = preview
    setStatus(PREVIEW_SUCCESS_MESSAGE)
  } catch (error) {
    if (!isCurrentPreview()) return
    setStatus(error instanceof Error ? error.message : '同步预览失败', 'error')
  } finally {
    if (isCurrentDirectoryContext(contextVersion, integration.id)) previewBusy.value = false
  }
}

function formatPreviewDeactivationSample(
  entries: Array<{ externalUserId: string; name: string; linked: boolean }>,
  total: number,
): string {
  if (entries.length === 0) return '无'
  const summary = entries
    .map((entry) => `${entry.name} (${entry.externalUserId}${entry.linked ? '，已绑定本地用户' : ''})`)
    .join('，')
  return total > entries.length ? `${summary} 等 ${total} 人` : summary
}

// MAIN-LOOP-RATIFIED FAIL-SAFE: async mode discards the one-time temp-password onboarding
// packets (the backend never persists them — a 202 cannot carry them). When auto-admission
// is enabled the admin must explicitly acknowledge that before a background sync runs.
async function confirmAsyncSyncDiscardsOnboardingPackets(): Promise<boolean> {
  try {
    await ElMessageBox.confirm(
      '后台同步不会返回一次性临时密码入职凭据：这些凭据从不持久化，异步模式下会被直接丢弃且无法找回。当前集成已开启自动准入，如本次同步可能为新成员创建账号，建议改用「手动同步」（同步模式）以获取临时凭据。确定继续后台同步吗？',
      '后台同步将丢弃临时凭据',
      { type: 'warning', confirmButtonText: '仍然后台同步', cancelButtonText: '取消' },
    )
    return true
  } catch {
    return false
  }
}

function stopRunPolling(reason?: 'unconfirmed'): void {
  // A later run snapshot can still confirm this run after polling stops.
  if (reason === 'unconfirmed' && (previewResult.value || previewBusy.value)) {
    unconfirmedPreviewRuns.add(pollingRunId.value)
  }
  if (runPollTimer) {
    clearTimeout(runPollTimer)
    runPollTimer = null
  }
  // Invalidate any in-flight poll continuation (checked after every await in pollAsyncRun).
  runPollToken += 1
  pollingRunId.value = ''
  pollingIntegrationId = ''
}

const DIRECTORY_RUN_POLL_INTERVAL_MS = 5000
// P3 hardening: a crashed worker (scheduler disabled) leaves the run row 'running' forever, and
// this tab locks its own sync/preview buttons on pollingRunId — the very actions that would
// reclaim the lease. Bound the poll so the tab gives up and unlocks instead of hammering /runs
// indefinitely; the run itself is untouched server-side.
const DIRECTORY_RUN_POLL_MAX_DURATION_MS = 10 * 60 * 1000
let runPollStartedAtMs = 0

function readDirectoryRunItems(body: unknown): DirectoryRun[] | null {
  const response = body as { ok?: unknown; data?: { items?: unknown } } | null
  const items = response?.data?.items
  if (response?.ok !== true || !Array.isArray(items)) return null
  if (!items.every((item) => typeof item?.id === 'string' && item.id.length > 0
    && typeof item.status === 'string' && item.status.length > 0
    && item.stats !== null && typeof item.stats === 'object' && !Array.isArray(item.stats))) return null
  return items
}

function applyRunSnapshot(integrationId: string, requestVersion: number, items: DirectoryRun[]): void {
  runSnapshotVersion = requestVersion
  runs.value = items
  runsLoadFailed.value = false
  if (items.some((run) => unconfirmedPreviewRuns.has(run.id)
    && run.integrationId === integrationId && run.status === 'completed'
    && typeof run.finishedAt === 'string' && run.finishedAt.trim()
    && (run.errorMessage == null || run.errorMessage === ''))) {
    invalidateSyncPreview()
    if (status.value === PREVIEW_SUCCESS_MESSAGE) setStatus('')
  }
}

async function pollAsyncRun(integrationId: string, runId: string, token: number): Promise<void> {
  const requestVersion = ++runRequestVersion
  let body: unknown = null
  let responseOk = false
  try {
    const response = await apiFetch(`/api/admin/directory/integrations/${integrationId}/runs?page=1&pageSize=10`)
    body = await readJson(response)
    responseOk = response.ok
  } catch {
    responseOk = false
  }
  if (token !== runPollToken || selectedIntegrationId.value !== integrationId) return
  const items = responseOk ? readDirectoryRunItems(body) : null
  const hasNewerRunSnapshot = requestVersion < runSnapshotVersion && !runsLoadFailed.value
  if (!items && !hasNewerRunSnapshot) {
    stopRunPolling('unconfirmed')
    if (requestVersion > runSnapshotVersion) {
      runSnapshotVersion = requestVersion
      runsLoadFailed.value = true
    }
    const message = responseOk
      ? '后台同步状态响应无效，已停止轮询，请手动刷新运行记录'
      : readApiError(body, '后台同步状态查询失败，已停止轮询，请手动刷新运行记录')
    setStatus(message, 'error', 'runs')
    return
  }
  if (items && requestVersion > runSnapshotVersion) {
    applyRunSnapshot(integrationId, requestVersion, items)
    if (statusSource === 'runs') setStatus('')
  }
  const acceptedRun = hasNewerRunSnapshot && runs.value.find((item) => item.id === runId)
  const run = acceptedRun && acceptedRun.status !== 'running'
    ? acceptedRun
    : items?.find((item) => item.id === runId)
  if (run && run.status !== 'running') {
    stopRunPolling()
    // DISPLAY TRUTH (B1 rework): the success summary is an ALLOWLIST — reachable only by an
    // explicit 'completed'. Every other terminal value, including ones this build has never
    // heard of, must fall through to the fail-safe `else` and say the sync did NOT complete.
    // Blocklisting the known-bad states instead ("not running, not failed, no errorMessage
    // ⇒ 完成") is exactly how the deliberate 'aborted' state rendered as SUCCESS: the admin
    // is not going to retry on their own, and the message never corrects itself.
    if (run.status === 'failed' || run.errorMessage) {
      setStatus(`后台同步失败（运行 ${runId}）：${run.errorMessage || '未知错误'}`, 'error')
    } else if (run.status === 'aborted') {
      // 'aborted' is written by exactly one backend path — markSyncAbortedByFreeze, i.e. the
      // apply-time recheck found an active org transfer and rolled the apply back (deliberate
      // state, no alert, error_message stays NULL). The reason lives in the run's `meta`, which
      // this runs payload does not carry, so the wording is derived from the status alone.
      setStatus(
        `后台同步已中止（运行 ${runId}）：该集成的来源正被进行中的组织迁移冻结，本次同步未写入任何数据。请先完成或取消该迁移，然后重新发起同步。`,
        'error',
      )
    } else if (run.status === 'completed') {
      invalidateSyncPreview()
      setStatus(buildAsyncRunSummary(run), readNumericStat(run.stats, 'ownershipConflictCount') > 0 ? 'warning' : 'info')
    } else {
      setStatus(
        `后台同步以未识别的终态结束（运行 ${runId}，状态 ${run.status}），无法确认是否成功，请前往下方运行记录核对后再决定是否重试。`,
        'error',
      )
    }
    await refreshAfterDirectorySync(integrationId)
    return
  }
  if (Date.now() - runPollStartedAtMs >= DIRECTORY_RUN_POLL_MAX_DURATION_MS) {
    stopRunPolling('unconfirmed')
    setStatus('已停止自动轮询（超过 10 分钟），运行可能仍在进行，请前往下方运行记录手动刷新查看最新状态', 'error')
    return
  }
  // Still running — or paged out of the first page (>10 newer runs between polls; the run is
  // still live, keep polling rather than fail). Reschedule exactly one next tick.
  runPollTimer = setTimeout(() => {
    runPollTimer = null
    void pollAsyncRun(integrationId, runId, token)
  }, DIRECTORY_RUN_POLL_INTERVAL_MS)
}

function describeOwnershipConflicts(stats: Record<string, unknown>): string {
  const count = readNumericStat(stats, 'ownershipConflictCount')
  return count > 0 ? `本次已同步 ${readNumericStat(stats, 'accountsSynced')} 人，归属待核验 ${count} 人。请在运行记录中核验成员归属` : ''
}

function buildAsyncRunSummary(run: DirectoryRun): string {
  const stats = run.stats ?? {}
  const parts = [describeOwnershipConflicts(stats) || `后台同步已完成（运行 ${run.id}）`]
  parts.push(
    `目录账号 ${readNumericStat(stats, 'accountsSynced')} / 目录部门 ${readNumericStat(stats, 'departmentsSynced')} / 待确认 ${readNumericStat(stats, 'pendingCount')} / 已链接 ${readNumericStat(stats, 'linkedCount')}`,
    ...formatDirectoryRunChanges(stats),
  )
  const autoAdmittedCount = readNumericStat(stats, 'autoAdmittedCount')
  if (autoAdmittedCount > 0) {
    parts.push(`自动准入 ${autoAdmittedCount} 位成员（后台同步不返回一次性临时凭据）`)
  }
  return parts.join('，')
}

async function startAsyncSync() {
  const integration = selectedIntegration.value
  if (!integration || asyncSyncBlocked.value || asyncSyncConfirming) return
  const integrationId = integration.id
  const contextVersion = directorySelectionVersion
  if (integration.config.admissionMode === 'auto_for_scoped_departments') {
    asyncSyncConfirming = true
    try {
      if (!(await confirmAsyncSyncDiscardsOnboardingPackets())) return
    } finally {
      asyncSyncConfirming = false
    }
    if (asyncSyncBlocked.value) return
  }
  if (!isCurrentDirectoryContext(contextVersion, integrationId)) return
  const launch = Symbol()
  pendingAsyncLaunches.value.set(launch, integrationId)
  try {
    const response = await apiFetch(`/api/admin/directory/integrations/${integrationId}/sync`, {
      method: 'POST',
      body: JSON.stringify({ async: true }),
    })
    const body = await readJson(response)
    if (!isCurrentDirectoryContext(contextVersion, integrationId)) return
    const runId = confirmedSyncRunId('background', integrationId, response.status, body)
    if (!runId) {
      setStatus(syncRefusal(response.status, body) ?? ASYNC_SYNC_UNCONFIRMED, 'error')
      return
    }
    stopRunPolling()
    pollingRunId.value = runId
    pollingIntegrationId = integrationId
    runPollStartedAtMs = Date.now()
    const token = runPollToken
    setStatus(`后台同步已启动（运行 ${runId}），正在轮询运行状态...`)
    void pollAsyncRun(integrationId, runId, token)
  } catch {
    if (!isCurrentDirectoryContext(contextVersion, integrationId)) return
    setStatus(ASYNC_SYNC_UNCONFIRMED, 'error')
  } finally {
    pendingAsyncLaunches.value.delete(launch)
  }
}

function applyAccountQuery(value: string, integrationId = '') {
  accountQueryIntegrationId = integrationId
  accountQuery.value = value
  appliedAccountQuery = value.trim()
}

async function searchAccounts() {
  if (!selectedIntegration.value) return
  clearFocusedAccount()
  applyAccountQuery(accountQuery.value, accountQuery.value.trim() === appliedAccountQuery ? accountQueryIntegrationId : '')
  accountPage.value = 1
  await loadAccounts(selectedIntegration.value.id)
}

async function changeAccountPage(nextPage: number) {
  if (!selectedIntegration.value) return
  const normalizedPage = Math.max(1, Math.min(nextPage, accountPageCount.value))
  if (normalizedPage === accountPage.value) return
  clearFocusedAccount()
  accountPage.value = normalizedPage
  await loadAccounts(selectedIntegration.value.id)
}

async function updateAccountPageSize(event: Event) {
  if (!selectedIntegration.value) return
  const target = event.target
  const nextPageSize = Number(target instanceof HTMLSelectElement ? target.value : accountPageSize.value)
  if (!Number.isFinite(nextPageSize) || nextPageSize <= 0 || nextPageSize === accountPageSize.value) return
  clearFocusedAccount()
  accountPageSize.value = nextPageSize
  accountPage.value = 1
  await loadAccounts(selectedIntegration.value.id)
}

async function scrollFocusedAccountIntoView() {
  await nextTick()
  const section = accountsSectionRef.value
  const focusedAccountElement = section?.querySelector('.directory-admin__account--focused')
  if (focusedAccountElement instanceof HTMLElement) {
    focusedAccountElement.scrollIntoView({ behavior: 'smooth', block: 'start' })
    return
  }
  if (section instanceof HTMLElement) {
    section.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}

async function loadAccounts(integrationId: string, intake?: IntakeFocus) {
  if (selectedIntegrationId.value !== integrationId) return
  const version = ++accountLoadVersion
  if (statusSource === 'accounts') setStatus('')
  loadingAccounts.value = true
  accountsLoadFailed.value = false
  try {
    const params = new URLSearchParams({
      page: String(accountPage.value),
      pageSize: String(accountPageSize.value),
    })
    if (appliedAccountQuery.length > 0) {
      params.set('q', appliedAccountQuery)
    }
    const request = apiFetch(`/api/admin/directory/integrations/${integrationId}/accounts?${params.toString()}`)
    const [response] = intake
      ? await Promise.all([request, loadReviewItems(integrationId, { afterIntake: intake })])
      : [await request]
    const body = await readJson(response)
    if (version !== accountLoadVersion || selectedIntegrationId.value !== integrationId || (intake && !intake.current())) return
    if (memberReadDenied(response)) return clearDeniedMemberData('accounts', intake)
    if (!response.ok) throw new Error(adminAccessRefusalMessage(body) ?? '加载目录成员失败')
    let items = body?.data?.items
    if (body?.ok === false || !Array.isArray(items)) throw new Error('目录成员响应格式错误')
    let detail = false
    if (intake) {
      if (body?.ok !== true) throw new Error('接入上下文已变化')
      const match = matchIntakeAccount(items, intake)
      if (match === 'conflict') throw new Error('接入成员与回执不符')
      if (match === 'missing') {
        const account = await readIntakeDetail(intake)
        if (version !== accountLoadVersion || !intake.current()) return
        if (!account) return clearDeniedMemberData('accounts', intake)
        items = [account]
        detail = true
      }
      focusedAccountId.value = intake.id
      pendingFocusedAccountScroll.value = true
      setStatus(`${intake.result}。钉钉登录授权需另行核对。`, 'info', 'accounts')
    }
    const total = typeof body?.data?.total === 'number'
      ? body.data.total
      : Number(body?.data?.total ?? items.length)
    // Rows and total are read separately. A stale count cannot invalidate rows we received.
    const rowFloor = items.length > 0 ? (accountPage.value - 1) * accountPageSize.value + items.length : 0
    const normalizedTotal = Math.max(Number.isFinite(total) && total >= 0 ? total : items.length, rowFloor)
    const maxPage = Math.max(1, Math.ceil(normalizedTotal / accountPageSize.value))
    if (normalizedTotal > 0 && accountPage.value > maxPage) {
      accountPage.value = maxPage
      await loadAccounts(integrationId)
      return
    }
    showingIntakeDetail.value = detail
    accountTotal.value = detail ? 0 : normalizedTotal
    accounts.value = items
    accountSnapshotIntegrationId.value = detail ? '' : integrationId
    accountSnapshotHasQuery.value = params.has('q')
    if (pendingFocusedAccountScroll.value) {
      pendingFocusedAccountScroll.value = false
      await scrollFocusedAccountIntoView()
    }
  } catch (error) {
    if (version !== accountLoadVersion || selectedIntegrationId.value !== integrationId || (intake && !intake.current())) return
    accountsLoadFailed.value = true
    accountSnapshotIntegrationId.value = ''
    accountSnapshotHasQuery.value = false
    accounts.value = []
    accountTotal.value = 0
    pendingFocusedAccountScroll.value = false
    const message = intake ? `${intake.result}，暂未定位到对应成员。请核对连接后刷新。`
      : error instanceof Error ? error.message : '加载目录成员失败'
    setStatus(message, 'error', 'accounts')
  } finally {
    if (version === accountLoadVersion && selectedIntegrationId.value === integrationId) loadingAccounts.value = false
  }
}

// Bumped whenever an in-flight department load must be ignored (integration switch, draft reset,
// or a newer load). DingTalk department ids repeat across corps, so a late response for
// integration A must never land in integration B's tree / pickers.
let departmentLoadToken = 0

function cancelPendingDepartmentLoad(): void {
  departmentLoadToken += 1
  loadingDepartments.value = false
}

async function loadDepartments(integrationId: string, options: { force?: boolean } = {}) {
  if (departmentsLoaded.value && options.force !== true) return
  const token = ++departmentLoadToken
  const isStale = () => token !== departmentLoadToken || selectedIntegrationId.value !== integrationId
  loadingDepartments.value = true
  departmentLoadError.value = ''
  try {
    const response = await apiFetch(`/api/admin/directory/integrations/${integrationId}/departments`)
    const body = await readJson(response)
    if (isStale()) return
    if (!response.ok) throw new Error(readApiError(body, '加载组织架构失败'))
    const items = body?.data?.items
    if (body?.ok !== true || !Array.isArray(items) || body.data.total !== items.length
      || !items.every((item) => typeof item?.externalDepartmentId === 'string'
        && item.externalDepartmentId.length > 0 && item.externalDepartmentId === item.externalDepartmentId.trim()
        && typeof item.isActive === 'boolean')
      || new Set(items.map((item) => item.externalDepartmentId)).size !== items.length) {
      throw new Error('组织架构读取结果无效，请重新加载')
    }
    departments.value = items
    if (pickedDepartmentId.value && !rootDepartmentTreeIds.value.has(pickedDepartmentId.value)) pickedDepartmentId.value = ''
    departmentsLoaded.value = true
  } catch (error) {
    if (isStale()) return
    departments.value = []
    departmentsLoaded.value = false
    departmentLoadError.value = error instanceof Error ? error.message : '加载组织架构失败'
    setStatus(departmentLoadError.value, 'error')
  } finally {
    if (token === departmentLoadToken) loadingDepartments.value = false
  }
}

async function loadRuns(integrationId: string) {
  if (selectedIntegrationId.value !== integrationId) return
  const version = ++runLoadVersion
  const requestVersion = ++runRequestVersion
  const isStaleLoad = () => version !== runLoadVersion || selectedIntegrationId.value !== integrationId
  const isStaleSnapshot = () => isStaleLoad() || requestVersion < runSnapshotVersion
  if (statusSource === 'runs') setStatus('')
  loadingRuns.value = true
  try {
    const response = await apiFetch(`/api/admin/directory/integrations/${integrationId}/runs?page=1&pageSize=10`)
    const body = await readJson(response)
    if (isStaleSnapshot()) return
    if (!response.ok) throw new Error(readApiError(body, '加载同步记录失败'))
    const items = readDirectoryRunItems(body)
    if (!items) throw new Error('加载同步记录失败')
    applyRunSnapshot(integrationId, requestVersion, items)
  } catch (error) {
    if (isStaleSnapshot()) return
    runSnapshotVersion = requestVersion
    runs.value = []
    runsLoadFailed.value = true
    setStatus(error instanceof Error ? error.message : '加载同步记录失败', 'error', 'runs')
  } finally {
    if (!isStaleLoad()) loadingRuns.value = false
  }
}

async function loadScheduleSnapshot(integrationId: string) {
  if (selectedIntegrationId.value !== integrationId) return
  const version = ++scheduleLoadVersion
  if (statusSource === 'schedule') setStatus('')
  loadingSchedule.value = true
  scheduleLoadFailed.value = false
  try {
    const response = await apiFetch(`/api/admin/directory/integrations/${integrationId}/schedule`)
    const body = await readJson(response)
    if (version !== scheduleLoadVersion || selectedIntegrationId.value !== integrationId) return
    if (!response.ok) throw new Error(readApiError(body, '加载自动同步观测失败'))
    const snapshot = body?.data?.snapshot
    if (body?.ok !== true || snapshot?.integrationId !== integrationId
      || typeof snapshot.syncEnabled !== 'boolean' || typeof snapshot.cronValid !== 'boolean'
      || typeof snapshot.observationStatus !== 'string' || !snapshot.observationStatus.trim()) {
      // A malformed observation must not replace a successful save receipt.
      scheduleLoadFailed.value = true
      scheduleSnapshot.value = null
      return
    }
    scheduleSnapshot.value = snapshot
  } catch (error) {
    if (version !== scheduleLoadVersion || selectedIntegrationId.value !== integrationId) return
    scheduleLoadFailed.value = true
    scheduleSnapshot.value = null
    setStatus(error instanceof Error ? error.message : '加载自动同步观测失败', 'error', 'schedule')
  } finally {
    if (version === scheduleLoadVersion && selectedIntegrationId.value === integrationId) loadingSchedule.value = false
  }
}

async function loadAlerts(integrationId: string) {
  if (selectedIntegrationId.value !== integrationId) return
  const version = ++alertLoadVersion
  if (statusSource === 'alerts') setStatus('')
  loadingAlerts.value = true
  alertsLoadFailed.value = false
  try {
    const params = new URLSearchParams({ page: '1', pageSize: '20', filter: 'all' })
    const response = await apiFetch(`/api/admin/directory/integrations/${integrationId}/alerts?${params.toString()}`)
    const body = await readJson(response)
    if (version !== alertLoadVersion || selectedIntegrationId.value !== integrationId) return
    if (!response.ok) throw new Error(readApiError(body, '加载最近告警失败'))
    const items = body?.data?.items
    if (body?.ok === false || !Array.isArray(items)) throw new Error('目录告警响应格式错误')
    alerts.value = items
    for (const id of unconfirmedAlertIds) {
      if (!alerts.value.some((alert) => alert.id === id && !alert.acknowledgedAt)) unconfirmedAlertIds.delete(id)
    }
    alertSnapshotIntegrationId.value = integrationId
  } catch (error) {
    if (version !== alertLoadVersion || selectedIntegrationId.value !== integrationId) return
    alertsLoadFailed.value = true
    alertSnapshotIntegrationId.value = ''
    alerts.value = []
    setStatus(error instanceof Error ? error.message : '加载最近告警失败', 'error', 'alerts')
  } finally {
    if (version === alertLoadVersion && selectedIntegrationId.value === integrationId) loadingAlerts.value = false
  }
}

function normalizeReviewItems(items: unknown[]): DirectoryReviewItem[] {
  return items.map((item) => {
    const raw = item && typeof item === 'object' ? item as Record<string, unknown> : {}
    const recommendationStatusRaw = raw.recommendationStatus && typeof raw.recommendationStatus === 'object'
      ? raw.recommendationStatus as Record<string, unknown>
      : null
    const actionableRaw = raw.actionable && typeof raw.actionable === 'object'
      ? raw.actionable as Record<string, unknown>
      : null

    return {
      ...raw,
      recommendations: Array.isArray(raw.recommendations) ? raw.recommendations as DirectoryBindingRecommendation[] : [],
      recommendationStatus: recommendationStatusRaw
        ? {
          code: typeof recommendationStatusRaw.code === 'string' ? recommendationStatusRaw.code as DirectoryBindingRecommendationStatusCode : 'no_exact_match',
          message: typeof recommendationStatusRaw.message === 'string'
            ? recommendationStatusRaw.message
            : '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
        }
        : null,
      actionable: {
        canBatchUnbind: actionableRaw?.canBatchUnbind === true,
        canConfirmRecommendation: actionableRaw?.canConfirmRecommendation === true,
      },
    } as DirectoryReviewItem
  })
}

function mergeReviewItems(existingItems: DirectoryReviewItem[], incomingItems: DirectoryReviewItem[]): DirectoryReviewItem[] {
  if (existingItems.length === 0) return incomingItems
  const merged = [...existingItems]
  const indexByAccountId = new Map(existingItems.map((item, index) => [item.account.id, index]))
  for (const item of incomingItems) {
    const existingIndex = indexByAccountId.get(item.account.id)
    if (typeof existingIndex === 'number') {
      merged[existingIndex] = item
      continue
    }
    indexByAccountId.set(item.account.id, merged.length)
    merged.push(item)
  }
  return merged
}

async function loadReviewItems(integrationId: string, options: { append?: boolean, selectionRevision?: number, afterIntake?: IntakeFocus } = {}) {
  const append = options.append === true
  if (selectedIntegrationId.value !== integrationId) return
  // A full reload retires an in-flight "load more" and releases its control immediately.
  // The two requests keep separate versions so the late page cannot merge, and so its
  // completion cannot clear a newer load-more that started after the reload.
  if (!append) {
    reviewAppendVersion += 1
    loadingMoreReviewItems.value = false
  }
  const version = append ? ++reviewAppendVersion : ++reviewLoadVersion
  if (append) loadingMoreReviewItems.value = true
  else loadingReviewItems.value = true
  if (statusSource === 'review') setStatus('')
  reviewReadFailure.value = null
  try {
    const nextPage = append ? reviewPage.value + 1 : 1
    const response = await apiFetch(`/api/admin/directory/integrations/${integrationId}/review-items?page=${nextPage}&pageSize=${reviewPageSize}&filter=all`)
    const body = await readJson(response)
    if (append) {
      if (version !== reviewAppendVersion || selectedIntegrationId.value !== integrationId) return
    } else if (version !== reviewLoadVersion || selectedIntegrationId.value !== integrationId) return
    if (memberReadDenied(response)) return clearDeniedMemberData('review', options.afterIntake)
    if (!response.ok || body?.ok !== true || !Array.isArray(body?.data?.items)) {
      throw new Error('加载待处理队列失败')
    }
    const items = body.data.items
    const total = typeof body?.data?.total === 'number'
      ? body.data.total
      : Number(body?.data?.total ?? items.length)
    const normalizedTotal = Number.isFinite(total) && total >= 0 ? total : items.length
    // An empty selection may be deliberate. Only a new directory gets fresh defaults.
    const preserveChoices = (options.selectionRevision ?? initialReviewSelectionRevision) !== reviewSelectionRevision
    const previousKinds = preserveChoices
      ? new Map(reviewItems.value.map((item) => [item.account.id, item.kind]))
      : undefined
    const normalizedItems = normalizeReviewItems(items)
    reviewItems.value = append
      ? mergeReviewItems(reviewItems.value, normalizedItems)
      : normalizedItems
    reviewTotal.value = normalizedTotal
    if (!append) reviewPage.value = 1
    else if (normalizedItems.length > 0) reviewPage.value = nextPage
    const nextKinds = new Map(reviewItems.value.map((item) => [item.account.id, item.kind]))
    for (const key of Object.keys(selectedReviewIds)) {
      if (!nextKinds.has(key) || (previousKinds && previousKinds.get(key) !== nextKinds.get(key))) {
        delete selectedReviewIds[key]
      }
    }
    syncPendingBindingQueueDefaults(!preserveChoices)
  } catch {
    if (append) {
      if (version !== reviewAppendVersion || selectedIntegrationId.value !== integrationId) return
    } else if (version !== reviewLoadVersion || selectedIntegrationId.value !== integrationId) return
    if (!append) {
      reviewItems.value = []
      reviewPage.value = 1
      reviewTotal.value = 0
      for (const key of Object.keys(selectedReviewIds)) delete selectedReviewIds[key]
    }
    reviewReadFailure.value = append ? 'append' : 'initial'
    if (!append && !options.afterIntake) setStatus('加载待处理队列失败', 'error', 'review')
  } finally {
    if (append) {
      if (version === reviewAppendVersion && selectedIntegrationId.value === integrationId) {
        loadingMoreReviewItems.value = false
      }
    } else if (version === reviewLoadVersion && selectedIntegrationId.value === integrationId) {
      loadingReviewItems.value = false
    }
  }
}

async function updateAlertFilter(value: DirectoryAlertFilter) {
  alertFilter.value = value
}

async function updateReviewFilter(value: DirectoryReviewItemFilter) {
  reviewFilter.value = value
}

function updatePendingBindingView(value: PendingBindingView) {
  pendingBindingView.value = value
  pendingBindingViewTouched.value = true
  if (value !== 'manual') pendingBindingManualReason.value = 'all'
}

function updatePendingBindingManualReason(value: PendingBindingManualReasonFilter) {
  pendingBindingManualReason.value = value
}

function syncPendingBindingQueueDefaults(allowSelection = true) {
  if (reviewCounts.value.pending_binding === 0) {
    pendingBindingView.value = 'all'
    pendingBindingViewTouched.value = false
    pendingBindingManualReason.value = 'all'
    if (allowSelection) clearReviewSelection(false)
    return
  }

  const recommendedAvailable = pendingBindingCounts.value.recommended > 0
  const manualAvailable = pendingBindingCounts.value.manual > 0

  const currentViewInvalid = (
    (pendingBindingView.value === 'recommended' && !recommendedAvailable)
    || (pendingBindingView.value === 'manual' && !manualAvailable)
  )

  if (!pendingBindingViewTouched.value || currentViewInvalid) {
    if (recommendedAvailable) pendingBindingView.value = 'recommended'
    else if (manualAvailable) pendingBindingView.value = 'manual'
    else pendingBindingView.value = 'all'
    pendingBindingViewTouched.value = false
  }

  if (!manualAvailable || pendingBindingView.value !== 'manual') {
    pendingBindingManualReason.value = 'all'
  } else if (
    pendingBindingManualReason.value !== 'all'
    && pendingBindingManualReasonCounts.value[pendingBindingManualReason.value] === 0
  ) {
    pendingBindingManualReason.value = 'all'
  }

  const hasSelection = Object.keys(selectedReviewIds).length > 0
  if (
    allowSelection
    && !hasSelection
    && pendingBindingView.value === 'recommended'
    && selectableVisibleRecommendedReviewIds.value.length > 0
  ) {
    selectVisibleRecommendedReviewItems(false)
  }
}

async function loadMoreReviewItems() {
  if (!selectedIntegration.value || !hasMoreReviewItems.value || loadingMoreReviewItems.value) return
  await loadReviewItems(selectedIntegration.value.id, { append: true })
}

function clearReviewBatchProgress() {
  reviewBatchProgress.value = null
}

function readReviewBatchProgressKindLabel(kind: ReviewBatchProgressKind): string {
  if (kind === 'recommend') return '推荐绑定确认'
  if (kind === 'admit') return '批量创建并绑定'
  if (kind === 'unbind') return '批量停权处理'
  return '批量绑定'
}

function readReviewBatchProgressPhaseLabel(phase: ReviewBatchProgressPhase): string {
  if (phase === 'submitting') return '提交中'
  if (phase === 'refreshing') return '刷新中'
  if (phase === 'completed') return '已完成'
  return '失败'
}

function readReviewBatchProgressPhaseClass(phase: ReviewBatchProgressPhase): string {
  if (phase === 'completed') return 'directory-admin__chip--success'
  if (phase === 'failed') return 'directory-admin__chip--danger'
  return 'directory-admin__chip--warning'
}

function setReviewBatchProgress(progress: ReviewBatchProgress) {
  reviewBatchProgress.value = progress
}

function readPendingBindingManualReasonCode(item: DirectoryReviewItem): PendingBindingManualReasonFilter {
  if (item.kind !== 'pending_binding' || item.actionable.canConfirmRecommendation) return 'all'
  const code = item.recommendationStatus?.code ?? 'no_exact_match'
  return code === 'no_exact_match' ? 'no_exact_match' : 'conflict'
}

function matchesPendingBindingView(item: DirectoryReviewItem): boolean {
  if (pendingBindingView.value === 'all') return true
  if (pendingBindingView.value === 'recommended') return item.actionable.canConfirmRecommendation
  if (item.actionable.canConfirmRecommendation) return false
  if (pendingBindingManualReason.value === 'all') return true
  return readPendingBindingManualReasonCode(item) === pendingBindingManualReason.value
}

async function acknowledgeAlert(alert: DirectorySyncAlert) {
  const integration = selectedIntegration.value
  if (!integration || alert.integrationId !== integration.id || alert.acknowledgedAt || acknowledgingAlertIds.has(alert.id)) return
  const integrationId = integration.id
  const selectionVersion = directorySelectionVersion
  if (statusSource === 'alerts') setStatus('')
  unconfirmedAlertIds.delete(alert.id)
  acknowledgingAlertIds.add(alert.id)
  try {
    const response = await apiFetch(`/api/admin/directory/alerts/${alert.id}/ack`, {
      method: 'POST',
    })
    const body = await readJson(response)
    if (!isCurrentDirectoryContext(selectionVersion, integrationId)) return
    const acknowledged = body?.data?.alert
    const acknowledgedAt = acknowledged?.acknowledgedAt
    const acknowledgmentConfirmed =
      body?.ok === true
      && acknowledged?.id === alert.id
      && acknowledged?.integrationId === integrationId
      && typeof acknowledgedAt === 'string'
      && acknowledgedAt.trim() !== ''
      && !Number.isNaN(Date.parse(acknowledgedAt))
    if (!response.ok || !acknowledgmentConfirmed) {
      throw new Error('ALERT_ACK_UNCONFIRMED')
    }
    const reload = loadAlerts(integrationId)
    const reloadVersion = alertLoadVersion
    await reload
    if (!isCurrentDirectoryContext(selectionVersion, integrationId)) return
    if (reloadVersion !== alertLoadVersion || alertsLoadFailed.value) return
    if (!unconfirmedAlertIds.size) setStatus('目录告警已确认', 'info', 'alerts')
  } catch {
    if (!isCurrentDirectoryContext(selectionVersion, integrationId)) return
    unconfirmedAlertIds.add(alert.id)
  } finally {
    acknowledgingAlertIds.delete(alert.id)
  }
}

async function refreshOwnedAccountDirectory(integrationId: string, isCurrent: () => boolean) {
  await loadIntegrations()
  if (!isCurrent() || !selectedIntegration.value) return
  await loadReviewItems(integrationId)
  if (!isCurrent() || !selectedIntegration.value) return
  await loadAccounts(integrationId)
}

async function bindAccount(account: DirectoryAccount) {
  if (selectedIntegration.value?.id !== account.integrationId) return
  const pendingRows = bindingAccountIds.value
  if (isDirectoryRowBusy(account.id)) return
  pendingRows.add(account.id)
  const integrationId = selectedIntegrationId.value
  const isCurrent = captureMemberContext(integrationId)
  const draft = readBindingDraft(account)
  const chosen = selectedBindingUsers[account.id]
  try {
    const response = await apiFetch(`/api/admin/directory/accounts/${account.id}/bind`, {
      method: 'POST',
      body: JSON.stringify({
        localUserRef: chosen?.id ?? draft.trim(),
        enableDingTalkGrant: readAccountGrantToggle(account),
      }),
    })
    const body = await readJson(response)
    if (!isCurrent()) return
    if (!response.ok) {
      unconfirmedBindingIds.add(account.id)
      setStatus(adminAccessRefusalMessage(body) ?? '绑定目录成员失败', 'error')
      return
    }

    const boundAccount = body?.data?.account as DirectoryAccount | undefined
    if (body?.ok !== true || boundAccount?.id !== account.id || boundAccount.integrationId !== integrationId
      || boundAccount.linkStatus !== 'linked' || typeof boundAccount.localUser?.id !== 'string'
      || !boundAccount.localUser.id.trim() || (chosen && boundAccount.localUser.id !== chosen.id)) {
      throw new Error('无法确认绑定结果，请刷新成员列表核对')
    }
    accounts.value = accounts.value.map((item) => (item.id === boundAccount.id ? boundAccount : item))
    if (readBindingDraft(account) === draft && selectedBindingUsers[account.id] === chosen) {
      updateBindingDraft(account.id, describeLocalUserIdentifier(boundAccount.localUser))
      clearBindingSearch(account.id)
    }
    unconfirmedBindingIds.delete(account.id)

    setStatus(`目录成员 ${account.name} 已绑定到本地用户`)
    await refreshOwnedAccountDirectory(integrationId, isCurrent)
  } catch (error) {
    if (!isCurrent()) return
    unconfirmedBindingIds.add(account.id)
    setStatus(adminAccessRefusalMessage(error) ?? '无法确认绑定结果，请刷新成员列表核对', 'error')
  } finally {
    pendingRows.delete(account.id)
  }
}

async function unbindAccount(account: DirectoryAccount, options: {
  disableDingTalkGrant?: boolean
  successMessage?: string
} = {}) {
  if (pendingUnbind.value) {
    setStatus('已有解绑操作正在处理，请稍后再试')
    return
  }
  if (isDirectoryRowBusy(account.id)) return
  if (selectedIntegration.value?.id !== account.integrationId) return
  const contextVersion = directoryContextVersion
  const integrationId = selectedIntegrationId.value
  const isCurrent = captureMemberContext(integrationId)
  const accountId = account.id
  const disableDingTalkGrant = options.disableDingTalkGrant === true
  pendingUnbind.value = { id: accountId, rows: bindingAccountIds.value }
  try {
    if (!(await confirmDirectoryUnbind(1))) return
    if (!isCurrentUnbindContext(contextVersion, integrationId)) return
    const response = await apiFetch(`/api/admin/directory/accounts/${accountId}/unbind`, {
      method: 'POST',
      body: JSON.stringify({
        disableDingTalkGrant,
      }),
    })
    const body = await readJson(response)
    if (!isCurrent()) return
    if (!response.ok) {
      setStatus(adminAccessRefusalMessage(body) ?? '解除绑定失败', 'error')
      return
    }

    const unboundAccount = body?.data?.account as DirectoryAccount | undefined
    if (body?.ok !== true || unboundAccount?.id !== accountId || unboundAccount.integrationId !== integrationId
      || unboundAccount.linkStatus !== 'unmatched' || unboundAccount.localUser !== null) {
      throw new Error('无法确认解绑结果，请刷新成员列表核对')
    }
    accounts.value = accounts.value.map((item) => (item.id === accountId ? unboundAccount : item))

    unconfirmedBindingIds.delete(accountId)
    delete bindingDrafts[accountId]
    delete selectedBindingUsers[accountId]
    clearMobileOverrideConfirmation(accountId)
    clearMobileConflictHint(accountId)
    clearBindingSearch(accountId)
    setStatus(options.successMessage ?? `目录成员 ${account.name} 已解除绑定`)
    await refreshOwnedAccountDirectory(integrationId, isCurrent)
  } catch (error) {
    if (!isCurrent()) return
    setStatus(adminAccessRefusalMessage(error) ?? '无法确认解绑结果，请刷新成员列表核对', 'error')
  } finally {
    pendingUnbind.value = null
  }
}

async function confirmDirectoryUnbind(count: number): Promise<boolean> {
  const denials = memberDenialVersion
  try {
    await ElMessageBox.confirm(
      `${count > 1 ? `将解除所选 ${count} 个目录成员的绑定。` : ''}将删除对应人员的钉钉登录身份；如果此人在该组织没有其他有效关联，还会停用其组织成员身份。已登录的会话不会被结束。`,
      '确认解除绑定',
      { type: 'warning', confirmButtonText: '确认解除绑定', cancelButtonText: '取消' },
    )
    return denials === memberDenialVersion
  } catch {
    return false
  }
}

function isCurrentUnbindContext(version: number, integrationId: string): boolean {
  if (!directoryViewActive) return false
  if (directoryContextVersion === version && selectedIntegrationId.value === integrationId) return true
  setStatus('操作未提交：页面上下文已变化，请重新选择成员后确认。', 'error')
  return false
}

// A late read or one-shot result belongs to the integration that started it. Drop it with no
// status when that integration is no longer the one on screen.
function isCurrentDirectoryContext(version: number, integrationId: string): boolean {
  return directoryViewActive
    && directorySelectionVersion === version
    && selectedIntegrationId.value === integrationId
}

let reviewSelectionRevision = 0
let initialReviewSelectionRevision = 0

function updateReviewSelection(accountId: string, checked: boolean) {
  reviewSelectionRevision += 1
  if (checked) selectedReviewIds[accountId] = true
  else delete selectedReviewIds[accountId]
}

function clearReviewSelection(userInitiated = true) {
  if (userInitiated) reviewSelectionRevision += 1
  for (const key of Object.keys(selectedReviewIds)) delete selectedReviewIds[key]
}

function selectVisibleReviewItems() {
  clearReviewSelection()
  for (const accountId of selectableVisibleReviewIds.value) {
    selectedReviewIds[accountId] = true
  }
}

function selectVisibleRecommendedReviewItems(userInitiated = true) {
  clearReviewSelection(userInitiated)
  for (const accountId of selectableVisibleRecommendedReviewIds.value) {
    selectedReviewIds[accountId] = true
  }
}

function onReviewSelectionChange(accountId: string, event: Event) {
  const target = event.target
  updateReviewSelection(accountId, target instanceof HTMLInputElement ? target.checked : false)
}

type IntakeFocus = {
  id: string
  integrationId: string
  externalUserId: string
  corpId: string
  result: string
  current: () => boolean
}

function prepareIntakeFocus(integration: DirectoryIntegration, externalUserId: string) {
  const selection = directorySelectionVersion
  const search = accountLoadVersion
  const denials = memberDenialVersion
  const scope = integrationPreviewScope(integration)
  const integrationId = integration.id
  return async (id: string, result: string) => {
    const refresh = loadIntegrations()
    const revision = integrationListVersion
    await refresh
    const current = () => {
      const selected = selectedIntegration.value
      return isCurrentDirectoryContext(selection, integrationId) && revision === integrationListVersion
        && denials === memberDenialVersion && integrationsLoaded.value && selected?.status === 'active' && selected.provider === 'dingtalk'
        && selected.orgId === integration.orgId && selected.config.identityStatus === 'verified'
        && !selected.config.connectionDisabled && integrationPreviewScope(selected) === scope
    }
    if (!isCurrentDirectoryContext(selection, integrationId) || search !== accountLoadVersion || revision !== integrationListVersion) return
    if (!current()) {
      setStatus(`${result}，暂未定位到对应成员。请核对连接后刷新。`, 'warning')
      return
    }
    await focusDirectoryAccount(integrationId, id, externalUserId, {
      id, integrationId, externalUserId, corpId: integration.corpId, result, current,
    })
  }
}

async function readIntakeDetail(target: IntakeFocus): Promise<DirectoryAccount | null> {
  const failure = '暂未定位到对应成员'
  const response = await apiFetch(`/api/admin/directory/accounts/${encodeURIComponent(target.id)}`)
  const body = await readJson(response)
  if (memberReadDenied(response)) return null
  const account = body?.data?.account
  if (!response.ok || body?.ok !== true || matchIntakeAccount([account], target) !== 'found') throw new Error(failure)
  return account
}

async function focusDirectoryAccount(integrationId: string, accountId: string, externalUserId: string, intake?: IntakeFocus) {
  if (selectedIntegration.value?.id !== integrationId) return
  setDirectoryTab('accounts')
  accountStatusFilter.value = 'all'
  if (intake) {
    accounts.value = []
    accountTotal.value = 0
    accountSnapshotIntegrationId.value = ''
    showingIntakeDetail.value = false
  }
  focusedAccountId.value = intake ? '' : accountId
  pendingFocusedAccountScroll.value = !intake
  applyAccountQuery(externalUserId, integrationId)
  accountPage.value = 1
  await loadAccounts(integrationId, intake)
}

function focusReviewAccount(item: DirectoryReviewItem) {
  if (selectedIntegration.value) {
    void focusDirectoryAccount(selectedIntegration.value.id, item.account.id, item.account.externalUserId)
  }
}

function isCurrentDirectoryNavigation(version: number, integrationId: string) {
  return directoryViewActive && version === directoryContextVersion && selectedIntegrationId.value === integrationId
}

async function loadNavigatedMembers(integrationId: string, denials: number) {
  if (denials !== memberDenialVersion) return
  await Promise.all([loadReviewItems(integrationId), loadAccounts(integrationId)])
}

async function applyInitialDirectoryNavigationBeforeLoads(integrationId: string): Promise<void> {
  const contextVersion = directoryContextVersion
  const denials = memberDenialVersion
  const isCurrentNavigation = () => denials === memberDenialVersion && isCurrentDirectoryNavigation(contextVersion, integrationId)
  const navigation = directoryNavigation.value
  const navigationKey = buildDirectoryNavigationKey(navigation)
  if (navigationKey && appliedDirectoryNavigationKey.value === navigationKey) return
  const targetAccountId = navigation.accountId
  if (!targetAccountId) {
    appliedDirectoryNavigationKey.value = navigationKey
    return
  }
  if (navigation.integrationId && navigation.integrationId !== integrationId) return

  try {
    clearFocusedAccountNavigationState()
    const response = await apiFetch(`/api/admin/directory/accounts/${encodeURIComponent(targetAccountId)}`)
    const body = await readJson(response)
    if (!isCurrentNavigation()) return
    if (memberReadDenied(response)) return clearDeniedMemberData('accounts')
    if (!response.ok) {
      const fallback = response.status === 404
        ? readDirectoryAccountMissingMessage(targetAccountId)
        : '定位目录成员失败'
      throw new Error(readApiError(body, fallback))
    }
    const account = body?.data?.account as DirectoryAccount | undefined
    if (!account) throw new Error(readDirectoryAccountMissingMessage(targetAccountId))
    if (body?.ok !== true || !isSelectedDirectoryAccount(account, targetAccountId)) throw new Error('定位目录成员失败')
    clearRouteNavigationFailureNotice()
    accountStatusFilter.value = 'all'
    focusedAccountId.value = account.id
    pendingFocusedAccountScroll.value = true
    applyAccountQuery(account.externalUserId, integrationId)
    accountPage.value = 1
    if (navigation.source === 'user-management') {
      setStatus(`已从用户管理定位到目录成员 ${account.name}`)
    }
  } catch (error) {
    if (!isCurrentNavigation()) return
    const message = error instanceof Error ? error.message : '定位目录成员失败'
    setStatus(message, 'error')
    setRouteNavigationFailureNotice({
      kind: 'missing_account',
      message,
      targetIntegrationId: navigation.integrationId || integrationId,
      targetAccountId,
      currentIntegrationName: selectedIntegration.value?.name ?? '',
    })
  } finally {
    if (isCurrentNavigation()) appliedDirectoryNavigationKey.value = navigationKey
  }
}

async function handleDirectoryNavigationChange(): Promise<void> {
  const navigation = directoryNavigation.value
  const navigationKey = buildDirectoryNavigationKey(navigation)
  if (!navigation.accountId) {
    clearRouteNavigationFailureNotice()
    appliedDirectoryNavigationKey.value = navigationKey
    return
  }
  if (navigationKey && appliedDirectoryNavigationKey.value === navigationKey) return

  const targetIntegrationId = navigation.integrationId || selectedIntegrationId.value || integrations.value[0]?.id || ''
  if (!targetIntegrationId) return

  if (selectedIntegrationId.value !== targetIntegrationId) {
    const targetExists = integrations.value.some((item) => item.id === targetIntegrationId)
    if (targetExists) {
      await selectIntegration(targetIntegrationId)
      return
    }
    await loadIntegrations()
    return
  }

  const navigationVersion = directoryContextVersion
  const denials = memberDenialVersion
  await applyInitialDirectoryNavigationBeforeLoads(targetIntegrationId)
  if (!isCurrentDirectoryNavigation(navigationVersion, targetIntegrationId)) return
  await loadNavigatedMembers(targetIntegrationId, denials)
}

function buildUserManagementLocation(userId: string, account: Pick<DirectoryAccount, 'id' | 'integrationId'> & Partial<Pick<DirectoryAccount, 'grantOpenIdAvailable'>>): string {
  const params = new URLSearchParams()
  params.set('userId', userId)
  params.set('source', 'directory-sync')
  params.set('integrationId', account.integrationId)
  params.set('accountId', account.id)
  // only when the server said so: a bare {id, integrationId} (manual admission result) carries no verdict
  if (account.grantOpenIdAvailable === false) {
    params.set('filter', 'dingtalk-openid-missing')
  }
  return `/admin/users?${params.toString()}`
}

async function handleReviewUnbind(item: DirectoryReviewItem) {
  await unbindAccount(item.account, {
    disableDingTalkGrant: reviewDisableDingTalkGrant.value,
    successMessage: `待处理成员 ${item.account.name} 已完成停权处理`,
  })
}

// Shared by the batch-bind, batch-admit-users and batch-unbind partial-failure toasts: all
// three server routes return `failed: [{ accountId, error, code? }]` for per-item failures
// (DT-HARDEN-04); a code this client knows is shown with its own sentence. All call sites use the
// same limit so the toasts stay visually consistent.
const FAILED_BINDINGS_PREVIEW_LIMIT = 3

function readFailedBindingsPreview(failed: unknown[], limit: number): string {
  return failed
    .slice(0, limit)
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return ''
      const item = entry as Record<string, unknown>
      const accountId = typeof item.accountId === 'string' ? item.accountId : ''
      const error = adminAccessRefusalMessage(item) ?? (typeof item.error === 'string' ? item.error : '')
      return [accountId, error].filter(Boolean).join(': ')
    })
    .filter(Boolean)
    .join('；')
}

class ReviewBindingNotice extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReviewBindingNotice'
  }
}

async function postReviewBindings(bindings: Array<{
  accountId: string
  localUserRef: string
  enableDingTalkGrant: boolean
}>, failureMessage = '绑定目录成员失败', checkRecommendedUser = false): Promise<ReviewBindingsOutcome> {
  if (!selectedIntegration.value || bindings.length === 0) {
    return { complete: false, appliedCount: 0, failedCount: 0, failed: [], confirmedIds: [] }
  }
  const integrationId = selectedIntegrationId.value
  // Capture clicked targets before dispatch. A mixed batch can also contain typed aliases.
  const expectedUsers = new Map<string, string>()
  const submitted = bindings.map((binding) => {
    const id = checkRecommendedUser ? binding.localUserRef : selectedBindingUsers[binding.accountId]?.id
    if (!id) return binding
    expectedUsers.set(binding.accountId, id)
    return { ...binding, localUserRef: id }
  })
  const response = await apiFetch('/api/admin/directory/accounts/batch-bind', {
    method: 'POST',
    body: JSON.stringify({ bindings: submitted }),
  })
  const body = await readJson(response)
  if (!response.ok) {
    throw new ReviewBindingNotice(
      adminAccessRefusalMessage(body)
        ?? (response.status >= 400 && response.status < 500
          ? failureMessage
          : '无法确认绑定结果，请刷新成员列表核对'),
    )
  }
  return readDirectoryBindingReceipt(body, submitted, integrationId, expectedUsers)
}

// Writes the outcome status, then reloads the integration, queue and member list. The status is
// set before the reload so a failed reload's own error status is not overwritten; a stale
// integrations-load flag clears the status when the reload starts, so the outcome is written back
// when the reload left the status empty. A selection change already cleared that prompt, so the
// rewrite is skipped when this reload no longer belongs to the integration on screen.
async function refreshAfterReviewBindings(
  message: string,
  tone: 'info' | 'error' = 'info',
  revision = reviewSelectionRevision,
): Promise<void> {
  const integrationId = selectedIntegrationId.value
  const isCurrent = captureMemberContext(integrationId)
  setStatus(message, tone)
  if (!selectedIntegration.value) return
  if (revision === reviewSelectionRevision) clearReviewSelection(false)
  await Promise.all([
    loadIntegrations(),
    loadReviewItems(selectedIntegration.value.id, { selectionRevision: revision }),
    loadAccounts(selectedIntegration.value.id),
  ])
  if (!isCurrent()) return
  if (!status.value) setStatus(message, tone)
}

// After a partial batch failure, re-select the failed rows that are still in the reloaded queue and
// still eligible for the same action, so they can be retried. Committed rows are never re-selected,
// and the retry selection replaces whatever the reload pre-selected. The reload may switch to a view
// that hides these rows; `reveal` is only called when some of them are hidden.
function reselectFailedReviewRows(
  batchIds: string[],
  failedItems: unknown[],
  isEligible: (item: DirectoryReviewItem) => boolean,
  countSelectedVisible: () => number,
  reveal: () => void,
  revision = reviewSelectionRevision,
): void {
  if (revision !== reviewSelectionRevision) return
  const failedIds = new Set(failedItems.map((entry) => (
    entry && typeof entry === 'object' ? (entry as Record<string, unknown>).accountId : undefined
  )))
  const retryableIds = new Set(reviewItems.value.filter(isEligible).map((item) => item.account.id))
  const retryIds = batchIds.filter((accountId) => failedIds.has(accountId) && retryableIds.has(accountId))
  if (retryIds.length === 0) return
  clearReviewSelection(false)
  for (const accountId of retryIds) selectedReviewIds[accountId] = true
  if (countSelectedVisible() < retryIds.length) reveal()
}

function showPendingBindingView(view: PendingBindingView): void {
  if (reviewFilter.value !== 'all' && reviewFilter.value !== 'pending_binding') reviewFilter.value = 'pending_binding'
  updatePendingBindingView(view)
  // A manual-reason sub-filter could still hide the revealed rows, so show every manual reason.
  if (view === 'manual') pendingBindingManualReason.value = 'all'
}

function beginReviewSubmission(batchIds: string[] = []): (() => void) | undefined {
  const activity = reviewSelectionPending.value
  if (batchIds.length > 0 && (activity.batches > 0 || batchIds.some(isDirectoryRowBusy))) return undefined
  for (const id of batchIds) activity.rows.add(id)
  activity.batches += 1
  return () => {
    activity.batches -= 1
    for (const id of batchIds) activity.rows.delete(id)
  }
}

async function submitReviewBindings(
  bindings: Array<{
    accountId: string
    localUserRef: string
    enableDingTalkGrant: boolean
  }>,
  successMessage: string,
  failureMessage: string,
  action?: ReviewBatchProgressKind | 'selected-user',
  selectionRevision = reviewSelectionRevision,
) {
  const progressKind = action === 'selected-user' ? undefined : action
  if (!selectedIntegration.value || bindings.length === 0) return
  const integrationId = selectedIntegrationId.value
  const isCurrent = captureMemberContext(integrationId)
  const batchIds = bindings.map((binding) => binding.accountId)
  const releaseSubmission = beginReviewSubmission(progressKind ? batchIds : undefined)
  if (!releaseSubmission) return
  let appliedCount = 0
  try {
    if (progressKind) {
      setReviewBatchProgress({
        kind: progressKind,
        phase: 'submitting',
        total: bindings.length,
        applied: 0,
        message: `正在提交${readReviewBatchProgressKindLabel(progressKind)}请求...`,
      })
    }
    const outcome = await postReviewBindings(bindings, failureMessage, action === 'selected-user' || action === 'recommend')
    appliedCount = outcome.appliedCount
    if (!isCurrent()) return
    if (!progressKind && (!outcome.complete || bindings.length !== 1)) {
      await refreshAfterReviewBindings('无法确认绑定结果，请刷新成员列表核对', 'error', selectionRevision)
      return
    }
    for (const id of outcome.confirmedIds) unconfirmedBindingIds.delete(id)
    if (progressKind && !outcome.complete) {
      const message = '无法确认批量绑定结果，请刷新目录成员和待处理队列核对'
      setReviewBatchProgress({ kind: progressKind, phase: 'failed', total: bindings.length, applied: appliedCount, message })
      await refreshAfterReviewBindings(message, 'error', selectionRevision)
      return
    }
    if (progressKind) {
      setReviewBatchProgress({
        kind: progressKind,
        phase: 'refreshing',
        total: bindings.length,
        applied: appliedCount,
        message: `已提交 ${appliedCount} / ${bindings.length}，正在刷新目录成员与待处理队列...`,
      })
    }
    const failedPreview = readFailedBindingsPreview(outcome.failed, FAILED_BINDINGS_PREVIEW_LIMIT)
    const message = outcome.failedCount > 0
      ? `已绑定 ${appliedCount} 个目录成员，另有 ${outcome.failedCount} 个失败${failedPreview ? `：${failedPreview}` : '，请重试'}`
      : successMessage
    await refreshAfterReviewBindings(message, outcome.failedCount > 0 ? 'error' : 'info', selectionRevision)
    if (!isCurrent()) return
    if (progressKind === 'bind') {
      reselectFailedReviewRows(
        batchIds,
        outcome.failed,
        (item) => item.kind === 'pending_binding' && item.account.isActive && readBindingDraft(item.account).trim().length > 0,
        () => selectedReviewBindEntries.value.length,
        () => showPendingBindingView('all'),
        selectionRevision,
      )
    } else if (progressKind === 'recommend') {
      reselectFailedReviewRows(
        batchIds,
        outcome.failed,
        (item) => (
          item.kind === 'pending_binding'
          && item.account.isActive
          && item.actionable.canConfirmRecommendation
          && item.recommendations.length > 0
        ),
        () => selectedRecommendedReviewBindEntries.value.length,
        () => showPendingBindingView('recommended'),
        selectionRevision,
      )
    }
    if (progressKind) {
      setReviewBatchProgress({
        kind: progressKind,
        phase: 'completed',
        total: bindings.length,
        applied: appliedCount,
        message,
      })
    }
  } catch (error) {
    if (!isCurrent()) return
    const message = error instanceof ReviewBindingNotice
      ? error.message
      : adminAccessRefusalMessage(error) ?? '无法确认绑定结果，请刷新成员列表核对'
    if (progressKind) {
      setReviewBatchProgress({
        kind: progressKind,
        phase: 'failed',
        total: bindings.length,
        applied: appliedCount,
        message,
      })
    }
    setStatus(message, 'error')
  } finally {
    releaseSubmission()
  }
}

async function handleReviewBind(item: DirectoryReviewItem) {
  const pendingRows = reviewSelectionPending.value.rows
  if (isDirectoryRowBusy(item.account.id)) return
  pendingRows.add(item.account.id)
  try {
    await submitReviewBindings([{
      accountId: item.account.id,
      localUserRef: readBindingDraft(item.account).trim(),
      enableDingTalkGrant: readAccountGrantToggle(item.account),
    }], `待处理成员 ${item.account.name} 已完成快速绑定`, '快速绑定失败')
  } finally {
    pendingRows.delete(item.account.id)
  }
}

async function backfillUserMobileAndBindReviewItem(item: DirectoryReviewItem) {
  const selectedUser = readSelectedBindingUser(item)
  const mobile = item.account.mobile?.trim()
  if (!selectedUser || !mobile) return
  if (hasSelectedBindingUserMobileConflict(item) && !isAwaitingMobileOverrideConfirmation(item.account.id)) {
    mobileOverrideConfirmations[item.account.id] = true
    return
  }

  const selectionRevision = reviewSelectionRevision
  const isCurrent = captureMemberContext(selectedIntegrationId.value)
  const id = item.account.id
  const chosen = selectedBindingUsers[id]
  const submittedDraft = bindingDrafts[id]
  const sameChoice = () => selectedBindingUsers[id] === chosen && bindingDrafts[id] === submittedDraft

  const pendingRows = reviewSelectionPending.value.rows
  if (isDirectoryRowBusy(item.account.id)) return
  pendingRows.add(item.account.id)
  try {
    delete mobileConflictHints[item.account.id]
    const profileResponse = await apiFetch(`/api/admin/users/${encodeURIComponent(selectedUser.id)}/profile`, {
      method: 'PATCH',
      body: JSON.stringify({
        mobile,
        expectedMobile: selectedUser.mobile ?? null,
      }),
    })
    const profileBody = await readJson(profileResponse)
    if (!isCurrent()) return
    if (!profileResponse.ok) {
      if (readApiErrorCode(profileBody) === 'PROFILE_MOBILE_CONFLICT') {
        if (!sameChoice()) return
        clearMobileOverrideConfirmation(id)
        delete selectedBindingUsers[id]
        await Promise.all([
          refreshSingleReviewItem(item.account.id, isCurrent),
          refreshSingleAccount(item.account.id, isCurrent),
        ])
        if (!isCurrent() || selectedBindingUsers[id] || bindingDrafts[id] !== submittedDraft) return
        const refreshedItem = reviewItems.value.find((entry) => entry.account.id === id)
        if (chosen) {
          const updated = refreshedItem?.recommendations.find(({ localUser }) => localUser.id === chosen.id)
          if (updated) chooseLocalUser(id, updated.localUser)
        }
        const refreshedUser = refreshedItem ? readSelectedBindingUser(refreshedItem) : null
        mobileConflictHints[item.account.id] = refreshedUser?.mobile
          ? `待处理成员 ${item.account.name} 的平台手机号已更新为 ${refreshedUser.mobile}，请按最新差异重新确认。`
          : `待处理成员 ${item.account.name} 的平台手机号已被其他操作更新，请按最新差异重新确认。`
        setStatus(`待处理成员 ${item.account.name} 的平台手机号已被其他操作更新，请刷新后的最新差异为准`, 'error')
        return
      }
      throw new Error(readApiError(profileBody, '回填用户手机号失败'))
    }

    const confirmed = profileBody?.data?.user
    if (profileBody?.ok !== true || confirmed?.id !== selectedUser.id || confirmed.mobile !== mobile.replace(/\s+/g, '')) {
      setStatus('无法确认手机号回填结果，未继续绑定，请刷新后核对', 'error')
      return
    }
    if (sameChoice()) {
      selectedBindingUsers[id] = { ...selectedUser, mobile }
      clearMobileOverrideConfirmation(id)
    }

    await submitReviewBindings([{
      accountId: item.account.id,
      localUserRef: selectedUser.id,
      enableDingTalkGrant: readAccountGrantToggle(item.account),
    }], `待处理成员 ${item.account.name} 已回填手机号并完成绑定`, '回填手机号并绑定失败', 'selected-user', selectionRevision)
  } catch (error) {
    if (!isCurrent()) return
    setStatus(error instanceof Error ? error.message : '回填手机号并绑定失败', 'error')
  } finally {
    pendingRows.delete(item.account.id)
  }
}

async function createAndBindDirectoryAccountUser(account: DirectoryAccount, context: 'review' | 'account') {
  const memberLabel = context === 'review' ? '待处理成员' : '目录成员'
  const draft = readManualAdmissionDraft(account)
  const nextDraft: ManualAdmissionDraft = {
    name: draft.name.trim(),
    email: draft.email.trim(),
    username: draft.username.trim(),
    mobile: draft.mobile.trim(),
  }
  manualAdmissionDrafts[account.id] = nextDraft
  if (!nextDraft.name || (!nextDraft.email && !nextDraft.username && !nextDraft.mobile)) {
    setStatus(`${memberLabel} ${account.name} 的姓名必填，且邮箱、登录名、手机号至少填写一项`, 'error')
    return
  }

  const integrationId = selectedIntegrationId.value
  const integrationName = selectedIntegration.value?.name ?? ''
  const isCurrent = captureMemberContext(integrationId)
  const selectionRevision = reviewSelectionRevision
  const pendingRows = context === 'review' ? reviewSelectionPending.value.rows : bindingAccountIds.value
  if (isDirectoryRowBusy(account.id)) return
  pendingRows.add(account.id)
  try {
    const response = await apiFetch(`/api/admin/directory/accounts/${encodeURIComponent(account.id)}/admit-user`, {
      method: 'POST',
      body: JSON.stringify({
        name: nextDraft.name,
        email: nextDraft.email || undefined,
        username: nextDraft.username || undefined,
        mobile: nextDraft.mobile || undefined,
        enableDingTalkGrant: readAccountGrantToggle(account),
      }),
    })
    const body = await readJson(response)
    if (!isCurrent()) return
    if (!response.ok || body?.ok !== true) {
      // #6259: known input-rule codes render Chinese copy; anything else keeps the server message.
      throw new Error(describeCreateUserError(body?.error, 'zh') ?? readApiError(body, '创建本地用户并绑定失败'))
    }
    const data = body?.data as Record<string, unknown> | undefined
    const createdUser = readCreatedLocalUserOption(data ?? {}, nextDraft)
    const temporaryPassword = typeof data?.temporaryPassword === 'string' ? data.temporaryPassword : ''
    const onboarding = data?.onboarding && typeof data.onboarding === 'object'
      ? data.onboarding as OnboardingPacket
      : null

    updateBindingDraft(account.id, describeLocalUserIdentifier(createdUser))
    selectedBindingUsers[account.id] = createdUser
    unconfirmedBindingIds.delete(account.id)
    clearBindingSearch(account.id)
    delete mobileOverrideConfirmations[account.id]
    delete mobileConflictHints[account.id]
    delete manualAdmissionExpanded[account.id]
    delete manualAdmissionDrafts[account.id]
    await refreshAfterReviewBindings(`${memberLabel} ${account.name} 已创建本地用户并完成绑定`, 'info', selectionRevision)
    if (!isCurrent()) return
    manualAdmissionResult.value = {
      accountId: account.id,
      accountName: account.name,
      integrationId: account.integrationId,
      integrationName,
      userId: createdUser.id,
      userName: createdUser.name || nextDraft.name,
      email: createdUser.email || nextDraft.email || null,
      username: createdUser.username || nextDraft.username || null,
      mobile: createdUser.mobile || nextDraft.mobile,
      temporaryPassword,
      onboarding,
      bound: true,
      bindError: '',
      mobileBackfilled: nextDraft.mobile.length === 0 || (createdUser.mobile ?? '') === nextDraft.mobile,
      mobileBackfillError: '',
    }
  } catch (error) {
    if (!isCurrent()) return
    setStatus(error instanceof Error ? error.message : '创建本地用户并绑定失败', 'error')
  } finally {
    pendingRows.delete(account.id)
  }
}

async function createAndBindReviewUser(item: DirectoryReviewItem) {
  await createAndBindDirectoryAccountUser(item.account, 'review')
}

async function createAndBindAccountUser(account: DirectoryAccount) {
  await createAndBindDirectoryAccountUser(account, 'account')
}

async function retryBackfillUserMobileAndBindReviewItem(item: DirectoryReviewItem) {
  clearMobileConflictHint(item.account.id)
  clearMobileOverrideConfirmation(item.account.id)
  await backfillUserMobileAndBindReviewItem(item)
}

async function batchAdmitReviewItems() {
  const integration = selectedIntegration.value
  if (!integration || selectedReviewAdmissionIds.value.length === 0) return
  const integrationId = integration.id
  const integrationName = integration.name
  const isCurrent = captureMemberContext(integrationId)
  const selectionRevision = reviewSelectionRevision
  const batchIds = [...selectedReviewAdmissionIds.value]
  const releaseSubmission = beginReviewSubmission(batchIds)
  if (!releaseSubmission) return
  let appliedCount = 0
  try {
    clearBatchAdmissionOnboardingPackets()
    setReviewBatchProgress({
      kind: 'admit',
      phase: 'submitting',
      total: batchIds.length,
      applied: 0,
      message: '正在批量创建本地用户并绑定目录成员...',
    })
    const response = await apiFetch('/api/admin/directory/accounts/batch-admit-users', {
      method: 'POST',
      body: JSON.stringify({
        accountIds: batchIds,
        enableDingTalkGrant: false,
      }),
    })
    const body = await readJson(response)
    if (!isCurrent()) return
    if (!response.ok) throw new Error(readApiError(body, '批量创建并绑定失败'))
    const data = body?.data as Record<string, unknown> | undefined
    const processedItems = Array.isArray(data?.items) ? data.items : []
    appliedCount = Number(data?.updatedCount ?? processedItems.length)
    batchAdmissionOnboardingPackets.value = stampDirectoryOnboardingPackets(
      readBatchAdmissionOnboardingPackets(data),
      integrationName,
    )
    setReviewBatchProgress({
      kind: 'admit',
      phase: 'refreshing',
      total: batchIds.length,
      applied: appliedCount,
      message: `已创建并绑定 ${appliedCount} / ${batchIds.length}，正在刷新目录成员与待处理队列...`,
    })
    const failedCount = Number(data?.failedCount ?? 0)
    const failedItems = Array.isArray(data?.failed) ? data.failed : []
    const failedPreview = readFailedBindingsPreview(failedItems, FAILED_BINDINGS_PREVIEW_LIMIT)
    const message = failedCount > 0
      ? `已创建并绑定 ${appliedCount} 个目录成员，另有 ${failedCount} 个失败${failedPreview ? `：${failedPreview}` : '，请重试'}`
      : `已创建并绑定 ${appliedCount} 个目录成员`
    await refreshAfterReviewBindings(message, failedCount > 0 ? 'error' : 'info', selectionRevision)
    if (!isCurrent()) return
    reselectFailedReviewRows(
      batchIds,
      failedItems,
      (item) => (
        item.kind === 'pending_binding'
        && item.account.isActive
        && !item.account.localUser
        && !item.actionable.canConfirmRecommendation
      ),
      () => selectedReviewAdmissionIds.value.length,
      () => showPendingBindingView('manual'),
      selectionRevision,
    )
    setReviewBatchProgress({
      kind: 'admit',
      phase: 'completed',
      total: batchIds.length,
      applied: appliedCount,
      message,
    })
  } catch (error) {
    if (!isCurrent()) return
    setReviewBatchProgress({
      kind: 'admit',
      phase: 'failed',
      total: batchIds.length,
      applied: appliedCount,
      message: error instanceof Error ? error.message : '批量创建并绑定失败',
    })
    setStatus(error instanceof Error ? error.message : '批量创建并绑定失败', 'error')
  } finally {
    releaseSubmission()
  }
}

async function batchBindReviewItems() {
  await submitReviewBindings(
    selectedReviewBindEntries.value.map((item) => ({
      accountId: item.accountId,
      localUserRef: item.localUserRef,
      enableDingTalkGrant: item.enableDingTalkGrant,
    })),
    `已完成 ${selectedReviewBindEntries.value.length} 个目录成员的批量绑定`,
    '批量绑定失败',
    'bind',
  )
}

async function confirmRecommendedReviewBinding(item: DirectoryReviewItem) {
  if (item.recommendations.length === 0) return
  const pendingRows = reviewSelectionPending.value.rows
  if (isDirectoryRowBusy(item.account.id)) return
  pendingRows.add(item.account.id)
  try {
    const recommendation = item.recommendations[0]
    await submitReviewBindings([{
      accountId: item.account.id,
      localUserRef: recommendation.localUser.id,
      enableDingTalkGrant: readAccountGrantToggle(item.account),
    }], `待处理成员 ${item.account.name} 已确认推荐绑定`, '确认推荐绑定失败', 'selected-user')
  } finally {
    pendingRows.delete(item.account.id)
  }
}

async function batchConfirmRecommendedReviewItems() {
  await submitReviewBindings(
    selectedRecommendedReviewBindEntries.value.map((item) => ({
      accountId: item.accountId,
      localUserRef: item.localUserRef,
      enableDingTalkGrant: item.enableDingTalkGrant,
    })),
    `已完成 ${selectedRecommendedReviewBindEntries.value.length} 个目录成员的推荐绑定确认`,
    '批量确认推荐绑定失败',
    'recommend',
  )
}

async function batchUnbindReviewItems() {
  if (!selectedIntegration.value || selectedReviewBatchIds.value.length === 0) return
  const selectionRevision = reviewSelectionRevision
  const batchIds = [...selectedReviewBatchIds.value]
  const releaseSubmission = beginReviewSubmission(batchIds)
  if (!releaseSubmission) return
  let appliedCount = 0
  const integrationId = selectedIntegrationId.value
  const isCurrent = captureMemberContext(integrationId)
  try {
    const contextVersion = directoryContextVersion
    const disableDingTalkGrant = reviewDisableDingTalkGrant.value
    if (!(await confirmDirectoryUnbind(batchIds.length))) return
    if (!isCurrentUnbindContext(contextVersion, integrationId)) return
    setReviewBatchProgress({
      kind: 'unbind',
      phase: 'submitting',
      total: batchIds.length,
      applied: 0,
      message: '正在提交批量停权处理请求...',
    })
    const response = await apiFetch('/api/admin/directory/accounts/batch-unbind', {
      method: 'POST',
      body: JSON.stringify({
        accountIds: batchIds,
        disableDingTalkGrant,
      }),
    })
    const body = await readJson(response)
    if (!response.ok) throw new Error(readApiError(body, '批量停权处理失败'))
    const data = body?.data as Record<string, unknown> | undefined
    const processedItems = Array.isArray(data?.items) ? data.items : []
    appliedCount = Number(data?.updatedCount ?? processedItems.length)
    const failedCount = Number(data?.failedCount ?? 0)
    const failedItems = Array.isArray(data?.failed) ? data.failed : []
    if (!isCurrent()) return
    setReviewBatchProgress({
      kind: 'unbind',
      phase: 'refreshing',
      total: batchIds.length,
      applied: appliedCount,
      message: `已提交 ${appliedCount} / ${batchIds.length}，正在刷新目录成员与待处理队列...`,
    })
    const failedPreview = readFailedBindingsPreview(failedItems, FAILED_BINDINGS_PREVIEW_LIMIT)
    const message = failedCount > 0
      ? `已停权处理 ${appliedCount} 个目录成员，另有 ${failedCount} 个失败${failedPreview ? `：${failedPreview}` : '，请重试'}`
      : `已完成 ${batchIds.length} 个目录成员的批量停权处理`
    await refreshAfterReviewBindings(message, failedCount > 0 ? 'error' : 'info', selectionRevision)
    if (!isCurrent()) return
    // Deprovision acts on inactive linked accounts, so eligibility is canBatchUnbind alone.
    reselectFailedReviewRows(
      batchIds,
      failedItems,
      (item) => item.actionable.canBatchUnbind,
      () => selectedReviewBatchIds.value.length,
      () => { reviewFilter.value = 'inactive_linked' },
      selectionRevision,
    )
    setReviewBatchProgress({
      kind: 'unbind',
      phase: 'completed',
      total: batchIds.length,
      applied: appliedCount,
      message,
    })
  } catch (error) {
    if (!isCurrent()) return
    setReviewBatchProgress({
      kind: 'unbind',
      phase: 'failed',
      total: batchIds.length,
      applied: appliedCount,
      message: error instanceof Error ? error.message : '批量停权处理失败',
    })
    setStatus(error instanceof Error ? error.message : '批量停权处理失败', 'error')
  } finally {
    releaseSubmission()
  }
}

function formatDateTime(value: string | null): string {
  if (!value) return '未记录'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function readObservationStatusLabel(status: DirectoryObservationStatus | null | undefined): string {
  if (status === 'auto_observed' || status === 'scheduler_observed') return '已观察到自动触发'
  if (status === 'configured_no_runs' || status === 'awaiting_first_run') return '等待首次自动触发'
  if (status === 'manual_only') return '仅观察到手动执行'
  if (status === 'missing_cron') return '缺少 cron'
  if (status === 'invalid_cron') return 'cron 无效'
  if (status === 'disabled') return '自动同步未启用'
  return '状态未知'
}

function readObservationStatusClass(status: DirectoryObservationStatus | null | undefined): string {
  if (status === 'auto_observed' || status === 'scheduler_observed') return 'directory-admin__chip--success'
  if (status === 'manual_only' || status === 'configured_no_runs' || status === 'awaiting_first_run' || status === 'missing_cron' || status === 'disabled') {
    return 'directory-admin__chip--warning'
  }
  if (status === 'invalid_cron') return 'directory-admin__chip--danger'
  return ''
}

function readTriggerSourceLabel(triggerSource: string | null | undefined): string {
  if (!triggerSource) return '未记录'
  if (triggerSource === 'scheduler') return '自动调度'
  if (triggerSource === 'manual') return '手动触发'
  return triggerSource
}

function readAlertLevelLabel(level: DirectorySyncAlert['level']): string {
  if (level === 'info') return '信息'
  if (level === 'warning') return '警告'
  return '错误'
}

function readAlertLevelClass(level: DirectorySyncAlert['level']): string {
  if (level === 'info') return 'directory-admin__chip--success'
  if (level === 'warning') return 'directory-admin__chip--warning'
  return 'directory-admin__chip--danger'
}

function readReviewKindLabel(kind: DirectoryReviewItem['kind']): string {
  if (kind === 'pending_binding') return '待绑定'
  if (kind === 'inactive_linked') return '停用待停权'
  if (kind === 'missing_identifier') return '缺身份标识'
  return '待处理'
}

function readReviewKindClass(kind: DirectoryReviewItem['kind']): string {
  if (kind === 'pending_binding') return 'directory-admin__chip--warning'
  if (kind === 'inactive_linked') return 'directory-admin__chip--danger'
  if (kind === 'missing_identifier') return 'directory-admin__chip--warning'
  return ''
}

function readNumericStat(stats: Record<string, unknown>, key: string): number {
  const value = stats[key]
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim().length > 0 && !Number.isNaN(Number(value))) return Number(value)
  return 0
}

/**
 * R5 (#4054) stats keys are additive jsonb — pre-R5 runs simply lack them. Where rendering
 * a defaulted 0 would mislead ("this run deactivated 0" vs "this run predates counting"),
 * gate on actual key presence instead of readNumericStat's 0 fallback.
 */
function hasRunStat(stats: Record<string, unknown> | null | undefined, key: string): boolean {
  const value = stats?.[key]
  return value !== undefined && value !== null
}

function formatManagerCoverage(stats: Record<string, unknown>): string {
  const managerCount = readNumericStat(stats, 'managerCount')
  const linkedManagerCount = readNumericStat(stats, 'linkedManagerCount')
  const coverage = stats['managerCoverage']
  const percent = typeof coverage === 'number' && Number.isFinite(coverage)
    ? `${Math.round(coverage * 100)}%`
    : '—'
  return `${percent}（${linkedManagerCount}/${managerCount}）`
}

function formatRunDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '—'
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  const seconds = durationMs / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const remainder = Math.round(seconds % 60)
  return `${minutes}m${remainder}s`
}

function readStringStat(stats: Record<string, unknown>, key: string): string {
  const value = stats[key]
  return typeof value === 'string' ? value : ''
}

function readStringArrayStat(stats: Record<string, unknown>, key: string): string[] {
  const value = stats[key]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function formatSampleUsers(users: Array<{ userId: string; name: string }>, hasMore: boolean): string {
  const summary = users.map((user) => `${user.name} (${user.userId})`).join('，')
  if (!summary) return '无'
  return hasMore ? `${summary} 等` : summary
}

const stopDirectoryLocationSync = subscribeToLocationChanges(() => {
  if (!onDirectoryRoute()) {
    clearMemberRefreshState()
    directoryContextVersion += 1
    return
  }
  activeDirectoryTab.value = readDirectoryTab()
  const navigationChanged = syncDirectoryNavigationFromLocation()
  if (directoryNavigation.value.accountId && new URL(window.location.href).searchParams.get('tab') !== 'accounts') {
    setDirectoryTab('accounts')
  }
  if (!navigationChanged) return
  clearMemberRefreshState()
  directoryContextVersion += 1
  void handleDirectoryNavigationChange()
})

onMounted(() => {
  if (directoryNavigation.value.accountId) setDirectoryTab('accounts')
  void loadIntegrations()
})

onUnmounted(() => {
  directoryViewActive = false
  clearMemberRefreshState()
  directoryContextVersion += 1
  directorySelectionVersion += 1
  bindingAccountIds.value = new Set<string>()
  unconfirmedBindingIds.clear()
  reviewSelectionPending.value = { rows: new Set<string>(), batches: 0 }
  stopDirectoryLocationSync()
  // Timer hygiene: never leak the background-sync poll past the view's lifetime.
  stopRunPolling()
  invalidateSyncPreview()
})
return {
  activeDirectoryTab,
  directoryTabs,
  setDirectoryTab,
  integrations,
  integrationsLoaded,
  integrationsLoadError,
  runs,
  accounts,
  visibleAccounts,
  accountSnapshotIntegrationId,
  accountSnapshotHasQuery,
  showingIntakeDetail,
  alertSnapshotIntegrationId,
  accountsLoadFailed,
  alertsLoadFailed,
  scheduleLoadFailed,
  departments,
  scheduleSnapshot,
  alerts,
  reviewItems,
  accountsSectionRef,
  accountPageSizeOptions,
  accountPage,
  accountPageSize,
  accountTotal,
  focusedAccountId,
  pendingFocusedAccountScroll,
  selectedIntegrationId,
  loading,
  loadingRuns,
  runsLoadFailed,
  loadingSchedule,
  loadingAlerts,
  loadingReviewItems,
  reviewReadFailure,
  loadingMoreReviewItems,
  loadingAccounts,
  loadingDepartments,
  busy,
  approvalCardBusy,
  approvalCardSecretState,
  previewBusy,
  previewBlockedBySync,
  previewResult,
  asyncSyncBusy,
  asyncSyncBlocked,
  manualSyncBlocked,
  pollingRunId,
  approvalCardLinkSecretEnvOverrideActive,
  isAccountBinding,
  unconfirmedBindingIds,
  unbindingAccountId,
  acknowledgingAlertIds,
  unconfirmedAlertIds,
  isDirectoryRowBusy,
  reviewBatchProcessing,
  reviewBatchProgress,
  inlineStatusTarget,
  status,
  statusTone,
  dingtalkLoginProbeBusy,
  dingtalkLoginProbeMessage,
  routeNavigationFailureNotice,
  routeNavigationFailureAction,
  testResult,
  DINGTALK_LOGIN_PROBE_FAILED,
  describeDingTalkLoginProbe,
  checkDingTalkLoginProbe,
  departmentsLoaded,
  departmentLoadError,
  departmentQuery,
  departmentScopeFilter,
  manualDepartmentId,
  manualDepartmentName,
  pickedDepartmentId,
  pickedTreeDepartment,
  roleCatalog,
  roleCatalogLoaded,
  roleCatalogLoading,
  roleCatalogError,
  accountQuery,
  accountStatusFilter,
  alertFilter,
  reviewFilter,
  pendingBindingView,
  pendingBindingViewTouched,
  pendingBindingManualReason,
  bindingDrafts,
  selectedBindingUsers,
  mobileOverrideConfirmations,
  mobileConflictHints,
  userSearchResults,
  userSearchLoading,
  userSearchError,
  manualAdmissionDrafts,
  manualAdmissionExpanded,
  manualAdmissionResult,
  autoAdmissionOnboardingPackets,
  autoAdmissionPacketsIncomplete,
  batchAdmissionOnboardingPackets,
  grantToggles,
  selectedReviewIds,
  reviewDisableDingTalkGrant,
  reviewPageSize,
  reviewPage,
  reviewTotal,
  appliedDirectoryNavigationKey,
  alertFilterOptions,
  DIRECTORY_ADMIN_UNBIND_REVIEW_NOTE,
  reviewFilterOptions,
  pendingBindingViewOptions,
  pendingBindingManualReasonOptions,
  departmentScopeFilterOptions,
  departmentTargetFields,
  directoryNavigation,
  draft,
  selectedIntegration,
  routeNavigationFailureUserManagementLocation,
  accountPageCount,
  accountRangeStart,
  accountRangeEnd,
  alertCounts,
  filteredAlerts,
  reviewCounts,
  pendingBindingCounts,
  pendingBindingManualReasonCounts,
  showPendingBindingManualReasonFilters,
  focusedVisibleAccount,
  departmentRows,
  unexpandedDepartments,
  departmentFilterActive,
  departmentAccountCount,
  departmentLinkedAccountCount,
  departmentUnlinkedAccountCount,
  departmentUnlinkedMirrorCount,
  inactiveDepartmentCount,
  departmentMirrorLatestSeenAt,
  departmentMirrorLatestUpdatedAt,
  departmentMirrorCurrentBatchCount,
  departmentMirrorStaleSeenCount,
  departmentMirrorObservationHasWarnings,
  departmentMirrorObservationMessage,
  departmentConfigScope,
  departmentSavedConfigScope,
  departmentDraftScopeChanges,
  hasDepartmentDraftScopeChanges,
  departmentDraftScopeAddedCount,
  departmentDraftScopeRemovedCount,
  hasScopedDepartmentConfig,
  departmentConfigReferenceIssues,
  departmentReferencesReady,
  configuredDepartmentIds,
  configuredDepartmentCount,
  departmentReferenceIssueIds,
  scopeFilteredDepartmentRows,
  visibleDepartmentRows,
  visibleDepartmentIdPreview,
  visibleDepartmentNamePreview,
  departmentPickerOptions,
  departmentPickerLoaded,
  departmentPickerError,
  departmentPickerEmptyText,
  memberGroupRoleOptions,
  memberGroupNamespaceOptions,
  rootDepartmentPickerAvailable,
  rootDepartmentTreeIds,
  rootDepartmentNeedsFallbackOption,
  departmentViewFilterActive,
  showVisibleDepartmentBulkActions,
  departmentTreeEmptyMessage,
  focusedVisibleAccountBindDraft,
  focusedVisibleAccountBindLabel,
  hasMoreReviewItems,
  filteredReviewItems,
  isBulkSelectablePendingBinding,
  selectableVisibleReviewIds,
  selectableVisibleRecommendedReviewIds,
  selectedRecommendedReviewBindEntries,
  selectedReviewBindEntries,
  selectedReviewAdmissionIds,
  selectedReviewBatchIds,
  canSave,
  draftIsStale,
  staleDraftMessage,
  setStatus,
  readInitialDirectoryNavigation,
  buildDirectoryNavigationKey,
  buildDirectoryLocation,
  replaceDirectoryNavigation,
  syncDirectoryNavigationFromLocation,
  resetDraft,
  applyIntegrationToDraft,
  parseAdmissionDepartmentIdsText,
  readDepartmentTargetText,
  writeDepartmentTargetText,
  readDepartmentTargetLabel,
  readSavedDepartmentTargetIds,
  buildConfiguredDepartmentIdSet,
  buildDepartmentScopeChanges,
  readTimestampMs,
  readLatestDepartmentTimestamp,
  isDepartmentInLatestMirrorBatch,
  readDepartmentUnlinkedAccountCount,
  filterDirectoryDepartmentRowsByScope,
  readDepartmentScopeFilterCount,
  readDepartmentScopeFilterLabel,
  resetDepartmentViewFilters,
  focusDepartmentScopeFilter,
  restoreDepartmentScopeDraftsToSavedConfig,
  restoreDepartmentScopeDraftToSavedConfig,
  writeClipboardText,
  copyVisibleDepartmentIds,
  buildVisibleDepartmentReport,
  copyVisibleDepartmentReport,
  copyDepartmentId,
  buildDepartmentReferenceIssueReport,
  describeDepartmentConfigReference,
  buildDepartmentConfigReferenceReport,
  buildDepartmentBindingGapReport,
  buildInactiveDepartmentReport,
  buildDepartmentMirrorObservationReport,
  buildDepartmentDraftScopeChangeReport,
  copyDepartmentReferenceIssueReport,
  copyDepartmentConfigReferenceReport,
  copyDepartmentBindingGapReport,
  copyInactiveDepartmentReport,
  copyDepartmentMirrorObservationReport,
  copyDepartmentDraftScopeChangeReport,
  buildDepartmentConfigReferenceIssues,
  readDepartmentReferenceIssueLabel,
  addDepartmentIdToTarget,
  addDepartmentToTarget,
  addVisibleDepartmentsToTarget,
  removeVisibleDepartmentsFromTarget,
  addManualDepartmentToTarget,
  writePickedDepartment,
  addPickedDepartmentToTarget,
  readDepartmentTargetIds,
  writeMemberGroupDefaultRoleIds,
  writeMemberGroupDefaultNamespaces,
  readDepartmentPickerPath,
  readDepartmentPreviewLine,
  readUnknownDepartmentLabel,
  readUnknownRoleLabel,
  readUnknownNamespaceLabel,
  readRootDepartmentFallbackLabel,
  loadDepartmentsForPicker,
  ensureRoleCatalogLoaded,
  removeDepartmentFromTarget,
  removeAllDepartmentReferenceIssues,
  readAdmissionModeLabel,
  readMemberGroupSyncLabel,
  buildDirectoryDepartmentTreeRows,
  normalizeDepartmentSearchValue,
  filterDirectoryDepartmentRows,
  readDepartmentIndentStyle,
  describeDepartmentParent,
  selectIntegration,
  readApiError,
  readApiErrorCode,
  DIRECTORY_ADMISSION_LOGIN_NAME_HINT: getCreateUserRuleHints('zh').loginName,
  readJson,
  loadIntegrations,
  readBindingDraft,
  readBindingDraftByAccountId,
  clearFocusedAccount,
  clearFocusedAccountNavigationState,
  clearRouteNavigationFailureNotice,
  retryRouteNavigationFailureNotice,
  clearFailedDirectoryNavigation,
  setRouteNavigationFailureNotice,
  readDirectoryIntegrationMissingMessage,
  readDirectoryAccountMissingMessage,
  updateBindingDraft,
  onBindingDraftInput,
  readBindingSearchResults,
  readBindingSearchLoading,
  readBindingSearchError,
  readBindingSearchEmpty,
  setBindingSearchState,
  searchLocalUsers,
  chooseLocalUser,
  applyRecommendedLocalUser,
  readSelectedBindingUser,
  hasSelectedBindingUserMobileConflict,
  shouldOfferMobileBackfill,
  isAwaitingMobileOverrideConfirmation,
  clearMobileOverrideConfirmation,
  readBackfillAndBindLabel,
  refreshSingleReviewItem,
  readMemberRefreshError,
  readMemberRefreshPending,
  refreshMember,
  readMobileConflictHint,
  clearMobileConflictHint,
  refreshSingleAccount,
  readRecommendationReasonLabel,
  readGrantToggle,
  canEnableDingTalkGrant,
  readAccountGrantToggle,
  shouldWarnMissingOpenIdForGrant,
  updateGrantToggle,
  onGrantToggleChange,
  clearBindingSearch,
  buildManualAdmissionDraft,
  readManualAdmissionDraft,
  isManualAdmissionExpanded,
  toggleManualAdmission,
  onManualAdmissionDraftInput,
  canSubmitManualAdmission,
  describeLocalUserIdentifier,
  describeLocalUserLabel,
  clearManualAdmissionResult,
  clearAutoAdmissionOnboardingPackets,
  clearBatchAdmissionOnboardingPackets,
  readCreatedLocalUserOption,
  readAutoAdmissionOnboardingPackets,
  readBatchAdmissionOnboardingPackets,
  readDirectoryOnboardingPackets,
  buildPayload,
  saveIntegration,
  testIntegration,
  buildWorkNotificationPayload,
  testWorkNotificationAgentId,
  workNotificationSavePending,
  workNotificationTestPending,
  previousWorkTest,
  saveWorkNotificationAgentId,
  confirmApprovalCardSecretRegenerate,
  generateApprovalCardLinkSecret,
  buildApprovalCardConfigPayload,
  saveApprovalCardPublicAppUrl,
  syncIntegration,
  refreshAfterDirectorySync,
  readActiveRunId,
  buildSyncInProgressMessage,
  previewSync,
  formatPreviewDeactivationSample,
  confirmAsyncSyncDiscardsOnboardingPackets,
  stopRunPolling,
  DIRECTORY_RUN_POLL_INTERVAL_MS,
  DIRECTORY_RUN_POLL_MAX_DURATION_MS,
  pollAsyncRun,
  buildAsyncRunSummary,
  startAsyncSync,
  searchAccounts,
  changeAccountPage,
  updateAccountPageSize,
  scrollFocusedAccountIntoView,
  loadAccounts,
  cancelPendingDepartmentLoad,
  loadDepartments,
  loadRuns,
  loadScheduleSnapshot,
  loadAlerts,
  normalizeReviewItems,
  mergeReviewItems,
  loadReviewItems,
  updateAlertFilter,
  updateReviewFilter,
  updatePendingBindingView,
  updatePendingBindingManualReason,
  syncPendingBindingQueueDefaults,
  loadMoreReviewItems,
  clearReviewBatchProgress,
  readReviewBatchProgressKindLabel,
  readReviewBatchProgressPhaseLabel,
  readReviewBatchProgressPhaseClass,
  setReviewBatchProgress,
  readPendingBindingManualReasonCode,
  matchesPendingBindingView,
  acknowledgeAlert,
  bindAccount,
  unbindAccount,
  updateReviewSelection,
  clearReviewSelection,
  selectVisibleReviewItems,
  selectVisibleRecommendedReviewItems,
  onReviewSelectionChange,
  prepareIntakeFocus,
  focusReviewAccount,
  applyInitialDirectoryNavigationBeforeLoads,
  handleDirectoryNavigationChange,
  buildUserManagementLocation,
  handleReviewUnbind,
  FAILED_BINDINGS_PREVIEW_LIMIT,
  readFailedBindingsPreview,
  postReviewBindings,
  refreshAfterReviewBindings,
  reselectFailedReviewRows,
  showPendingBindingView,
  submitReviewBindings,
  handleReviewBind,
  backfillUserMobileAndBindReviewItem,
  createAndBindDirectoryAccountUser,
  createAndBindReviewUser,
  createAndBindAccountUser,
  retryBackfillUserMobileAndBindReviewItem,
  batchAdmitReviewItems,
  batchBindReviewItems,
  confirmRecommendedReviewBinding,
  batchConfirmRecommendedReviewItems,
  batchUnbindReviewItems,
  formatDateTime,
  readObservationStatusLabel,
  readObservationStatusClass,
  readTriggerSourceLabel,
  readAlertLevelLabel,
  readAlertLevelClass,
  readReviewKindLabel,
  readReviewKindClass,
  readNumericStat,
  hasRunStat,
  formatManagerCoverage,
  formatRunDurationMs,
  readStringStat,
  readStringArrayStat,
  formatSampleUsers,
  stopDirectoryLocationSync,
}
}

export type DirectoryManagementContext = ReturnType<typeof useDirectoryManagement>

export const directoryManagementKey: InjectionKey<DirectoryManagementContext> = Symbol('directoryManagement')
