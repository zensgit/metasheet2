import { isAssignmentResultsStorageId } from './multitable/assignment-results-identity-protection'
/**
 * MetaSheet Backend Core
 * 后端核心服务器入口
 * CI trigger for pnpm lockfile sync
 */

import type { Application, Request, Response, NextFunction, RequestHandler } from 'express';
import type { Server as HttpServer } from 'http';
import express from 'express'
import { createServer } from 'http'
import cors from 'cors'
import crypto from 'crypto'
import { EventEmitter } from 'eventemitter3'
import { Injector } from '@wendellhu/redi' // IoC Container
import { createContainer } from './di/container'
import { IConfigService, ILogger, ICollabService, ICoreAPI, IPluginLoader, ICollectionManager, IPLMAdapter, IAthenaAdapter, IDedupCADAdapter, ICADMLAdapter, IVisionAdapter, IFormulaService, ICommentService, type MessageOrganization } from './di/identifiers'
import { PluginLoader, type LoadedPlugin } from './core/plugin-loader'
import { Logger, runWithLogContext, runWithRootTraceContext, setLogContext } from './core/logger'
import { getRequestContextStorage } from './context/request-context'
import { createClientConnectionShutdown, type ClientConnectionShutdown, type ClientConnectionStop } from './lifecycle/client-connection-shutdown'
import { dispatchElearningNotification, isElearningNotificationDispatchEnabled } from './services/elearning-notification-dispatch'
import { collectElearningNotificationEvents, checkElearningEventNotificationEligibility } from './services/elearning-notification-events'
import {
  getWorkdayCalendarRegistry,
  type WorkdayCalendarPort,
} from './core/workday-calendar-port'
// R-69 1b-ii: the plugin → host IntegrationRunPort registry (owner-tracked in its module, no server field).
import {
  registerIntegrationRunPort,
  unregisterIntegrationRunPortOwnedBy,
  type IntegrationRunPort,
} from './core/integration-run-port'
import {
  registerConnectionCallPort,
  unregisterConnectionCallPortOwnedBy,
  type ConnectionCallPort,
} from './core/connection-call-port'
// R-69 1c: the integration.run_finished publish port and sink registry (module-level, no server field).
import { publishIntegrationRunFinished, registerIntegrationRunFinishedSink } from './core/integration-run-events'
import type {
  CoreAPI,
  UserInfo,
  TokenOptions,
  UploadOptions,
  MessageHandler,
  RpcHandler,
  QueueJobData,
  PluginContext,
  PluginCommunication,
  PluginStorage,
  PluginApiMethod,
  PluginLifecycle,
} from './types/plugin'
import type { User } from './auth/AuthService'
import { poolManager } from './integration/db/connection-pool'
import { pgClientCleanup } from './db/pg-client-cleanup'
import { reconcileOrphanedBulkJobs } from './services/ai-bulk-job-service'
import type { AiUsageQueryFn } from './services/ai-usage-ledger'
// 列映射副驾 (schema-mapping copilot): the ONE governed AI boundary. Injected into
// plugin-integration-core so its copilot routes can ask the boundary to PROPOSE column meanings with
// business data routed local-only. The plugin never reaches a provider any other way.
import { GovernedAiService } from './services/governed-ai-service'
// 按项目导出物料 Excel: the xlsx BUFFER BUILDER, injected into plugin-integration-core ONLY, same
// per-plugin-injected-service shape as GovernedAiService above and for the same reason — the plugin
// has no `xlsx` dependency of its own (not resolvable from its node_modules under the workspace's
// strict pnpm layout) and must not add one; this reuses the ONE existing builder instead of a second
// implementation. See packages/core-backend/src/routes/univer-meta.ts for the generic-export sibling
// that already calls buildXlsxBuffer this same way (xlsx module lazily imported, never top-level).
import { buildXlsxBuffer, type XlsxModule } from './multitable/xlsx-service'
// 一线看得见自己工厂的项目: the tenant PRINCIPAL DIRECTORY port, injected into plugin-integration-core
// ONLY — same per-plugin-injected-service shape as the two above. It exists because a plugin cannot
// establish tenancy from `req.user.tenantId` alone (the auth middleware copies the `x-tenant-id`
// header onto that field when the token carried no claim), and the plugin's first value-bearing
// tenant-scoped read must not be built on a caller-supplied string.
import { createIntegrationSelectedDispatchContext } from './services/integration-selected-append-context'
import { createIntegrationTenantDirectoryContext } from './services/integration-tenant-directory-context'
import { createStockPreparationProjectWriterActivity } from './services/stock-preparation-project-writer-activity'
import { authorizeStockPreparationProjectDeleteWithin } from './services/stock-preparation-project-delete-authority'
// 备料按部门列写权限: the per-column WRITE-scope port, injected into plugin-integration-core ONLY,
// same per-plugin-injected-service shape as GovernedAiService above. It writes `field_permissions`
// — the ONE table the grid's write gate reads — and is structurally write-only (it cannot hide a
// column). See the service file header for the load-bearing property and the removal path.
import { StockPreparationFieldPermissionsService } from './services/stock-preparation-field-permissions'
import { grantStockPreparationProjectSheetRoleWrite } from './services/stock-preparation-project-sheet-grants'
import { grantStockPreparationOverviewRoleRead } from './services/stock-preparation-overview-grants'
import { closeSheetGridExport, readSheetGridExportClosure } from './services/sheet-grid-export-closure-service'
import {
  describeObjectSheetLayout as describeMultitableObjectSheetLayout,
  promoteObjectViewToFirst as promoteMultitableObjectViewToFirst,
} from './multitable/view-landing'
import { loadStockPreparationOverviewSheetIds } from './multitable/stock-preparation-overview-contract'
import { createStockPrepMembersHostPort } from './services/stock-preparation-members-host'
// 通知下一步 (light 备料 handoff): the DingTalk notification seam, injected into plugin-integration-core
// ONLY, same per-plugin-injected-service shape as the two above. It wraps the EXISTING group-robot
// machinery (multitable/dingtalk-group-destination-service.ts) — the plugin gets no DingTalk client
// and no new dependency. GROUP-ONLY: see the note on sendStockPreparationHandoffNotification below.
import { sendStockPreparationHandoffNotificationToDestinations } from './multitable/stock-preparation-handoff-notifier'
import { eventBus } from './integration/events/event-bus'
import { initializeEventBusService } from './integration/events/event-bus-service'
import { messageBus } from './integration/messaging/message-bus'
import { isApiPath } from './auth/api-path-policy'
import { jwtAuthMiddleware, optionalJwtAuthMiddleware, isPublicFormAuthBypass, isWhitelisted } from './auth/jwt-middleware'
import { isReadOnlyAuthorizationRequest, readOnlyAuthorizationJwtAuth } from './auth/jwt-middleware'
import { authService } from './auth/AuthService'
import { classifyVerifiedSessionPayload } from './auth/strict-dingtalk-entry'
import { cache } from './cache-init'
import {
  pluginProjectAccess,
  findObjectSheet as findProvisionedObjectSheet,
  getObjectSheetId as getProvisionedObjectSheetId,
  getObjectFieldId as getProvisionedObjectFieldId,
  getObjectViewId as getProvisionedObjectViewId,
  resolveObjectFieldIds as resolveProvisionedObjectFieldIds,
  ensureObject as ensureMultitableObject,
  ensureMissingObjectFields as ensureMissingMultitableObjectFields,
  resolveExistingObjectFieldIds as resolveExistingMultitableObjectFieldIds,
  readObjectFieldsContent as readMultitableObjectFieldsContent,
  ensureView as ensureMultitableView,
  ensureObjectDefaultView as ensureMultitableObjectDefaultView,
  patchObjectFieldProperty as patchProvisionedObjectFieldProperty,
  getObjectField as getProvisionedObjectField,
  findObjectView as findProvisionedObjectView,
  ensureSystemBase as ensureMultitableSystemBase,
  runObjectFieldsRepairTransactionWith,
  type MultitableProvisioningQueryFn,
} from './multitable/provisioning'
import { runRelabelObjectDisplayNamesWith } from './multitable/object-display-name-relabel'
import {
  createRecord as createMultitableRecord,
  deleteRecord as deleteMultitableRecord,
  getRecord as getMultitableRecord,
  listRecords as listMultitableRecords,
  patchRecord as patchMultitableRecord,
  queryRecords as queryMultitableRecords,
  type MultitableRecordsQueryFn,
} from './multitable/records'
import { resolveSheetCapabilitiesForUser } from './multitable/sheet-capabilities'
import { SheetNotLiveError, assertSheetLive, loadSheetLiveness } from './multitable/sheet-liveness'
import { isRecordReadDeniedForUser, loadRowLevelReadDenyEnabled, type QueryFn } from './multitable/permission-service'
import { createPluginSheetReadAuthority } from './multitable/plugin-sheet-read-authority'
import {
  assertPluginOwnsObject,
  assertPluginOwnsSheet,
  claimPluginObjectScope,
  isOrdinarySheetOfSession,
  isSheetOwnedByProject,
  readSheetChangeTimes,
  createPluginScopedMultitableApi,
  MultitableObjectScopeError,
  MultitableSheetScopeError,
} from './multitable/plugin-scope'
import { resolvePluginSheetScopeMode } from './multitable/pluginSheetScopeMode'
import {
  assertPluginWriteFence,
  assertStockPreparationReplacementFence,
  refusePluginWriteFenceOnUnfencedSurface,
} from './multitable/plugin-write-fence'
import { prepareYidaIssueConfirmWriteCondition, recordYidaIssueConfirmWriteTrace } from './integration/yida-issue-confirm-writeback-authority'
import { assertSheetNotCopiedFromPluginManaged } from './multitable/copied-sheet-plugin-scope'
import {
  acquireStockPreparationPersistUnitOfWorkLocks,
  validateStockPreparationPersistUnitOfWorkInput,
} from './multitable/stock-preparation-persist-unit-of-work'
import {
  installMetrics,
  metrics as promMetrics,
  recoveryArchiveObservability,
  requestMetricsMiddleware,
} from './metrics/metrics'
import { APIGateway } from './gateway/APIGateway'
import { getPoolStats } from './db/pg'
import { getBuildInfo } from './config/build-info'
import { isDatabaseConnectionLossError, isDatabaseSchemaError } from './utils/database-errors'
import { startOperationAuditRetention } from './audit/operation-audit-retention'
import { startAuditLogPartitionEnsure } from './audit/audit-partition-schedule'
import { startMultitableAttachmentCleanup, startMultitableAttachmentBlobPurge } from './multitable/attachment-orphan-retention'
import { startMetaRevisionRetention } from './multitable/meta-revision-retention'
import { startFilesOrphanBlobRetention } from './services/files-orphan-blob-retention'
import { startNotificationRetention } from './multitable/notification-retention'
import {
  approvalAttachmentRefsJsonParser,
  isApprovalAttachmentsEnabled,
} from './routes/approval-attachments'
import { isFieldReadOnlyForPeople, deriveFieldPermissions, isFieldWriteForbidden, FieldWritePermissionDeniedError } from './multitable/permission-derivation'
import { AutomationService, setAutomationServiceInstance } from './multitable/automation-service'
import { tenantContext } from './db/sharding/tenant-context'
import { attendanceAuditMiddleware, attendanceSecurityMiddleware } from './middleware/attendance-production'
import { commercialLicenseRouter } from './middleware/commercial-license'
// W4C-2 (#4556): the single strict IANA validator behind the plugin-attendance
// `attendanceW4SegmentCalculation` service port (lock 12.2 last sentence).
import { validateAttendanceIanaTimezoneV1, resolveAttendanceLocalWallTimeV1 } from './attendance/w4c1-strict-time'
import { acquireAttendanceTimezoneRuntimeLocksV1 } from './attendance/attendance-timezone-runtime-locks'
import { isSupportedFrozenAttendanceContextV1, isSupportedFrozenAttributionSnapshotV1 } from './attendance/w4c1-segment-calculator'
import { registerAttendanceCalculationGroupTimezoneSourceGuard } from './services/AttendanceCalculationGroupMembership'
import { registerAttendanceRequestTimezoneSourceGuardV1 } from './attendance/attendance-business-trip-locks'
import { applyAttendanceInOutMergePolicyPureV1 } from './attendance/w4c1-merge-policy'
import {
  refreshAttendanceReportProjectionAnchor,
  withholdAttendanceReportProjectionAnchors,
  readAttendanceCleaningSourceSeed,
  assertAttendanceCleaningActor,
  readAttendanceCleaningCompletedOperations,
  cleanupAttendanceCleaningProposal,
  lockAttendanceCleaningSource,
} from './attendance/attendance-multitable-cleaning-authority'
import {
  buildAttendanceRequestCreationAttributionSnapshotV1,
  createAttendanceLiveScheduledBoundaryV1,
  computeAttendanceOuterSourceDefinitionFingerprintV1,
} from './attendance/w4c2-live-scheduled-boundary'
import { dispatchAttendanceResultEventOutboxV1 } from './attendance/w4c2-outbox-dispatcher'
// W7-1b (#4556 comments 5293034619 + 5293478713): the single shared issuance
// seam. Exposed on the SAME host-port mechanism
// `computeOuterSourceDefinitionFingerprintV1` already uses, including its
// presence guard — a host that exposes `createLiveScheduledBoundary` but not
// this method must fail closed the way `w4LiveScheduledBoundary` already does,
// never silently take the legacy arm.
import {
  issueAttendanceFrozenContextV1,
  resolveAttendanceW7GroupArmSelectionV1,
  type AttendanceW7IssuanceDepsV1,
  type AttendanceW7IssuanceInputV1,
} from './attendance/w7-resolver/w7-frozen-context-issuance-seam'
import {
  AttendanceW4IdentityError,
  acquireAttendanceCalculationRolloutLock,
  buildAttendanceCalculationRolloutAdvisoryKey,
  buildAttendanceLegacyIdempotencyAdvisoryKey,
  parseCanonicalAttendanceLegacyIdempotencyKeyV1,
  parseCanonicalAttendanceRolloutOrgKeyV1,
  resolveSegmentCalculationPosture,
  type AttendanceW4TransactionClientV1,
} from './attendance/w4c0-identity'
import {
  W4_ADVISORY_HELPER_WAIT_MS,
  W4_TRANSACTION_LOCK_TIMEOUT_MS,
} from './attendance/w4c0-operation-contract'
// W4C-2 P1-1 fix (#4612 verdict second gate round): the recovery-sweep tick and admin-abandon
// connection wrappers (amendment sections 1.7 / 1.1.2) — same least-privilege posture as every
// other `attendanceW4SegmentCalculation` port method below.
import {
  sweepAttendanceScheduledRunsOnceV1,
  abandonScheduledRunOnceV1,
  type AttendanceScheduledRunAdminAbandonInputV1,
} from './attendance/w4c2-scheduled-run-ops-worker'
import { createAttendanceLegacyPlanProcessorV1 } from './attendance/w4c3a-legacy-plan-processor'
import { createAttendanceLegacyPlanReservationHostV1 } from './attendance/w4c3a-legacy-plan-reservation-host'
import { createAttendanceLegacyPlanCommitConnectionV1 } from './attendance/w4c3a-legacy-plan-commit-connection'
import { createAttendanceSyncImportHostV1 } from './attendance/w4c3a-sync-import-host'
import {
  buildAttendanceImportAttributionFreezeV1,
  buildAttendanceImportPolicySourceProofV1,
} from './attendance/w4c3a-import-proof'
import { createAttendanceImportRollbackBoundaryV1 } from './attendance/w4c3a-import-rollback-boundary'
import { createAttendanceRequestOperationBoundaryV1 } from './attendance/w4c3b-request-operation-boundary'
import {
  registerAttendanceCancellationExecutionProvider,
  registerCancelRoundCancelledEventDelivery,
} from './core/attendance-cancellation-execution-port'
import { buildApprovalCancelRoundEntryPort } from './approvals/approval-cancel-round-entry-port'
import { isAdmin as isRbacAdmin, userHasPermission } from './rbac/service'
import {
  deriveApprovalInstanceOrgIdWithSelector,
  ApprovalOrgUnresolvedError,
} from './services/approval-instance-org-derivation'
import { appendApprovedLeaveCancellationCalculationV1 } from './attendance/w4c3b-approved-leave-cancellation'
import { createAttendanceRecordOperationBoundaryV1 } from './attendance/w4c3c-record-operation-boundary'
import { appendOperatorRetirementCalculationV1 } from './attendance/w4c3c-ops-retirement'
import { appendRecomputeCalculationV1 } from './attendance/w4c3c-recompute'
import { appendManualOverrideCalculationV1 } from './attendance/w4c3c-manual-edit-apply'
import {
  ATTENDANCE_ACTIVE_CURRENT_RELATION_V1,
  ATTENDANCE_ACTIVE_CURRENT_VISIBILITY_PREDICATE_V1,
  loadActiveCurrentAttendanceRecordForDecisionTraceV1,
  listActiveCurrentAttendanceRecordsForAnomalyListingV1,
  loadActiveCurrentAttendanceRecordForMakeupAnomalyFactsV1,
  listActiveCurrentOpenRecordsForWorkDateResolverV1,
} from './attendance/w4c3c-active-current'
// W4C-3b P12: immutable request calculation snapshot plumbing (lock §7.2 / §12.5).
import {
  appendAttendanceRequestCreateSnapshotV1,
  appendAttendanceRequestEditSnapshotV1,
  bindAttendanceRequestTerminalSnapshotV1,
  lockAttendanceRequestSnapshotBeforeTerminalDecisionV1,
  buildAttendanceRequestCalculationPayloadFromRequestRowV1,
  computeAttendanceRequestPayloadFingerprintV1,
  buildUnsupportedRequestAttributionSnapshotV1,
  W4C3B_REQUEST_SNAPSHOT_TERMINAL_BINDING_META_KEY,
} from './attendance/w4c3b-request-snapshots'
import {
  correlationContextEnrichmentMiddleware,
  correlationErrorHandler,
  correlationIdMiddleware,
} from './middleware/correlation'
import { approvalsRouter, publishApprovalCountsForUsers } from './routes/approvals'
import { todoRouter } from './routes/todo'
import { tasksRouter } from './routes/tasks'
import { setTaskCountsBroadcaster } from './services/task-counts-realtime'
import { assertPluginRoom } from './services/plugin-websocket-rooms'
import { pendingSourceRegistry } from './services/pending-source-registry'
import { approvalPendingSource } from './services/approval-pending-source'
import { handlerPendingSource } from './services/handler-pending-source'
import { taskPendingSource } from './services/task-pending-source'
import { accountLocaleBodyError, authRouter } from './routes/auth'
import { securityActionParseErrorHandler, securityActionsRouter } from './routes/security-actions'
import { auditLogsRouter } from './routes/audit-logs'
import { approvalHistoryRouter } from './routes/approval-history'
import { approvalMetricsRouter } from './routes/approval-metrics'
import { approvalCommentsRouter } from './routes/approval-comments'
import { approvalFormDraftsRouter } from './routes/approval-form-drafts'
import {
  setApprovalCommentMentionDelivery,
  setApprovalCommentNotifyChecker,
} from './services/approval-comment-service'
import { canReadApprovalInstance } from './services/approval-instance-readability'
import {
  resolveApprovalSlaSchedulerLeaderOptions,
  startApprovalSlaScheduler,
  stopApprovalSlaScheduler,
} from './services/ApprovalSlaScheduler'
import { ApprovalProductService } from './services/ApprovalProductService'
// S7-1/S7-2/S7-3 (OD-S7-5=d): host-resolved chain-depth cap + org-scoped directory-read path the
// attendance dynamic-assignee resolver PORT exposes to plugin-attendance. The plugin validates
// `manager_at_level.level` against MAX (never re-parses APPROVAL_MANAGER_CHAIN_MAX_LEVELS) and freezes
// direct_manager / dept_head via resolveApprovalRequesterOrgRelations (org-anchored, read-only).
import {
  MAX_MANAGER_CHAIN_LEVELS,
  resolveApprovalRequesterOrgRelations,
} from './services/ApprovalDirectoryOrg'
import { query as pgQuery } from './db/pg'
import {
  resolveAttendanceSchedulerIntervalMs,
  resolveAttendanceSchedulerLeaderOptions,
  resolveAttendanceNotificationJobs,
  registerAttendanceSchedulerJob,
  startAttendanceScheduler,
  stopAttendanceScheduler,
} from './services/AttendanceScheduler'
import { startTaskScheduler, stopTaskScheduler } from './services/task-scheduler'
import {
  resolveWebhookRetrySchedulerIntervalMs,
  resolveWebhookRetrySchedulerLeaderOptions,
  startWebhookRetryScheduler,
  stopWebhookRetryScheduler,
} from './services/WebhookRetryScheduler'
import {
  resolveLedgerRetentionSchedulerIntervalMs,
  resolveLedgerRetentionSchedulerLeaderOptions,
  startLedgerRetentionScheduler,
  stopLedgerRetentionScheduler,
} from './services/LedgerRetentionScheduler'
import {
  resolveDingTalkGroupDeliveryRetentionSchedulerIntervalMs,
  resolveDingTalkGroupDeliveryRetentionSchedulerLeaderOptions,
  startDingTalkGroupDeliveryRetentionScheduler,
  stopDingTalkGroupDeliveryRetentionScheduler,
} from './services/dingtalk-group-delivery-retention-scheduler'
import {
  resolveDingTalkCardPersonDeliveryRetentionSchedulerIntervalMs,
  resolveDingTalkCardPersonDeliveryRetentionSchedulerLeaderOptions,
  startDingTalkCardPersonDeliveryRetentionScheduler,
  stopDingTalkCardPersonDeliveryRetentionScheduler,
} from './services/dingtalk-card-person-delivery-retention-scheduler'
import { startUserRecycleSweeper, stopUserRecycleSweeper } from './admin/user-recycle-scheduler'
import { initWebhookEventBridge } from './multitable/webhook-event-bridge'
import { ApprovalBreachNotifier } from './services/ApprovalBreachNotifier'
import {
  createApprovalBreachChannelsFromEnv,
} from './services/breach-channels'
import { rolesRouter } from './routes/roles'
import { snapshotsRouter } from './routes/snapshots'
import changeManagementRouter from './routes/change-management'
import { permissionsRouter } from './routes/permissions'
import { attendanceAdminRouter } from './routes/attendance-admin'
import { filesRouter } from './routes/files'
import { spreadsheetsRouter } from './routes/spreadsheets'
import { spreadsheetPermissionsRouter } from './routes/spreadsheet-permissions'
import { eventsRouter } from './routes/events'
import { commentsRouter } from './routes/comments'
import { withDataSourceRequestOrg } from './data-adapters/DataSourceManager'
import { dataSourcesRouter, getDataSourceManager, initializeDataSourceManager } from './routes/data-sources'
import {
  createDataSourcePluginFacade,
  createDataSourceSealedSnapshotConnectionFacade,
  createDataSourceWritePluginFacade,
} from './data-adapters/data-source-plugin-facade'
import { federationRouter } from './routes/federation'
import internalRouter from './routes/internal'
import cacheTestRouter from './routes/cache-test'
import { kanbanRouter } from './routes/kanban'
import { createPlatformAppsRouter } from './routes/platform-apps'
import {
  createElearningAppInstallationRouter,
  requireElearningAppInstallation,
  requireElearningEnabled,
} from './routes/elearning-app-installation'
import { authenticate as authenticateElearningApp } from './middleware/auth'
import { methodOverrideMiddleware } from './middleware/method-override'
import { methodProbeRouter } from './routes/method-probe'
import { applyRequestId, resolveRequestId, withApiJsonNotFound } from './middleware/request-id'
import {
  isElearningAssignmentSurfaceEnabled,
  isElearningAnalyticsSurfaceEnabled,
  isElearningContentSurfaceEnabled,
  isElearningEnabled,
  isElearningExamSurfaceEnabled,
  isElearningWatchSurfaceEnabled,
  resolveElearningCatalogFeature,
} from './elearning/feature-flags'
import { isElearningOnboardingEnabled } from './elearning/onboarding-flag'
import { runDueElearningOnboarding } from './services/elearning-onboarding'
import { createElearningMediaPlaybackRouter } from './routes/elearning-media-playback'
import { isElearningCreditSurfaceEnabled } from './services/elearning-credit-ledger'
import { getBootedElearningMediaRangeStore } from './services/elearning-media-runtime'
import { isElearningPracticeSurfaceEnabled } from './services/elearning-question-practice-postgres'
import { createElearningPilotRuntime } from './services/elearning-pilot-runtime'
import {
  checkElearningAssignmentReminderEligibility,
  ElearningAssignmentReminderError,
  produceElearningAssignmentReminder,
} from './services/elearning-assignment-reminder'
import {
  ElearningExamError,
  settleExpiredElearningExamAttempt,
} from './services/elearning-exam'
import {
  ElearningStatsDailyProjectionError,
  projectElearningDepartmentStatsDaily,
} from './services/elearning-stats-daily-projection'
import {
  ElearningStatsDailyJobProducerError,
  enqueueElearningStatsDailyJobs,
} from './services/elearning-stats-daily-job-producer'
import {
  projectElearningStatsToMultitable,
  reconcileElearningStatsMultitable,
} from './services/elearning-stats-multitable-projection'
import {
  cleanupElearningAnalyticsExport,
  ElearningAnalyticsExportError,
  materializeElearningAnalyticsExport,
} from './services/elearning-analytics-export'
import { viewsRouter } from './routes/views'
import { initAdminRoutes } from './routes/admin-routes'
import { attendanceRosterRouter } from './routes/attendance-roster'
import { employeeDirectoryRouter } from './routes/employee-directory'
import { adminUsersRouter } from './routes/admin-users'
import { adminHomeOrgRouter } from './routes/admin-home-org'
import { adminRoleMembersRouter } from './routes/admin-role-members'
import { ORG_PROFILE_HTTP_PREFIXES, orgProfileNoStoreMiddleware, orgProfileRouter } from './routes/org-profile'
import { adminDirectoryRouter } from './routes/admin-directory'
import { adminOrgsRouter } from './routes/admin-orgs'
import { adminApprovalsRouter } from './routes/admin-approvals'
import { MULTI_ORG_LATCHED_EXIT_CODE, MultiOrgFence } from './org/multi-org-fence'
import { multiOrgFenceMiddleware } from './routes/multi-org-fence-middleware'
import { strictSessionOrgMiddleware } from './routes/strict-session-org-middleware'
import { refuseClosedSurface, strictModeSurfaceGate } from './org/strict-mode-surface-gate'
import { actingOrgOf, requireActingOrg } from './org/acting-org'
import { isOrgActive } from './org/org-membership'
import { isFileOfOrg } from './org/file-org'
import { isSheetInsideFence } from './org/object-org'
import { createPluginSheetOrgAuthority } from './multitable/plugin-sheet-org-authority'
import { filterActiveMembers } from './org/org-membership'
import { keepMembersOfAfterSalesProject } from './services/after-sales-recipients'
import { isMultiOrgStrict, isRequestStrict, readMultiOrgLatch, type MultiOrgLatch } from './org/multi-org-mode'
import { isRealtimeRevalidationEnabled, REALTIME_REVALIDATION_FLAG } from './realtime-authz/revalidation-flag'
import { secretManager } from './security/SecretManager'
import { adminDirectoryLocalRouter } from './routes/admin-directory-local'
import { adminDirectoryDepartmentBindingsRouter } from './routes/admin-directory-department-bindings'
import { adminDirectoryRoutingPolicyRouter } from './routes/admin-directory-routing-policy'
import { adminDirectoryCapabilitiesRouter } from './routes/admin-directory-capabilities'
import { adminRealtimeDiagnosticsRouter } from './routes/admin-realtime-diagnostics'
import { adminCommercialLicenseRouter } from './routes/admin-commercial-license'
import { meNotificationEndpointsRouter } from './routes/me-notification-endpoints'
import { meNotificationTestSendRouter } from './routes/me-notification-test-send'
import { adminNotificationVerificationsRouter } from './routes/admin-notification-verifications'
import './services/notification-adapter-bootstrap'
import { meNotificationPreferencesRouter } from './routes/me-notification-preferences'
import { adminDirectoryOrgTransfersRouter } from './routes/admin-directory-org-transfers'
import { configureUserAccessBatchCapacity } from './auth/user-access-capacity'
import { userAccessTransaction } from './auth/user-access-transaction'
import { startHandoffNoticeRecovery } from './multitable/stock-preparation-row-handoff'
import { assertUnleasedPluginProjectWritable, stockPrepProjectSheetsEnabledForManualRows } from './multitable/stock-preparation-manual-rows-gate'
import { startDirectorySyncScheduler, stopDirectorySyncScheduler } from './directory/directory-sync-scheduler'
import { startApprovalPersonalNoticeWorker } from './services/approval-personal-worker'
import { canaryRoutes } from './routes/canary-routes'
import { CanaryRouter } from './canary/CanaryRouter'
import { createCanaryInterceptor } from './canary/CanaryInterceptor'
import { PluginRuntimeSecurityService } from './security/plugin-runtime-security-service'
import workflowRouter, { shutdownWorkflowEngine, startWorkflowEngine } from './routes/workflow'
import workflowDesignerRouter, { shutdownWorkflowDesignerEngine } from './routes/workflow-designer'
import plmWorkbenchRouter from './routes/plm-workbench'
import plmEmbedRouter from './routes/plm-embed'
import plmEmbedDiscussionWriteRouter from './routes/plm-embed-discussion'
import plmEmbedDiscussionReadRouter from './routes/plm-embed-discussion-read'
import { createHostPluginStorage } from './plugins/plugin-durable-storage'
import { univerMockRouter } from './routes/univer-mock'
import { invalidateSheetDisplayNameCaches, stockPreparationExportDates, univerMetaRouter } from './routes/univer-meta'
import {
  createRecoveryArchiveApplication,
  type RecoveryArchiveApplication,
  type RecoveryArchiveApplicationCompositionFactory,
  type RecoveryArchiveApplicationDatabaseRuntime,
} from './multitable/recovery-archive-application'
import { isOapiAllowlistRequest } from './multitable/oapi-read-allowlist'
import { dashboardRouter } from './routes/dashboard'
import { automationWebhookJsonParser, createAutomationRoutes } from './routes/automation'
import { createMultitableAiRoutes } from './routes/multitable-ai'
import { QueueServiceImpl } from './services/QueueService'
import { createMultitableButtonRoutes } from './routes/multitable-button'
import { createMultitableRecordApprovalRoutes } from './routes/multitable-record-approvals'
import { createMultitableBatchPushRoutes } from './routes/multitable-batch-push'
import { createMultitableRecordTaskRoutes } from './routes/multitable-record-tasks'
import { createMultitableCopySheetRoutes } from './routes/multitable-copy-sheet'
import { apiTokensRouter } from './routes/api-tokens'
import { SnapshotService } from './services/SnapshotService'
import { MetricsStreamService } from './services/MetricsStreamService'
import { isMetricsStreamEnabled } from './services/metrics-stream-flag'
import { DingTalkInteractiveCardStreamWorker } from './integrations/dingtalk/interactive-card-stream'
import { DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED, isDingTalkIntegrationScopedCredentialsEnabled } from './integrations/dingtalk/integration-scoped-credentials-flag'
import { notificationService } from './services/NotificationService'
import { AfterSalesApprovalBridgeService } from './services/AfterSalesApprovalBridgeService'
import {
  listAutomationRules,
  upsertAutomationRules,
  type AutomationRegistryQueryFn,
} from './services/PluginAutomationRegistryService'
import {
  applyRoleMatrix,
  type RbacProvisioningQueryFn,
} from './services/PluginRbacProvisioningService'
import {
  getPlatformAppInstance,
  listPlatformAppInstances,
  upsertPlatformAppInstance,
  type PlatformAppInstanceRegistryQueryFn,
} from './services/PlatformAppInstanceRegistryService'
import type { UnifiedApprovalDTO } from './services/approval-bridge-types'
import { cacheRegistry } from '../core/cache/CacheRegistry'
import { loadObservabilityConfig } from './config/observability'
import { initObservability } from './observability/otel'
import { isPlmEnabled } from './config/product-mode'
import { resolvePluginRuntimeConfig } from './plugin-runtime-config'

import { createYidaOwnerRuntime, type YidaOwnerRuntimeDependencies } from './integration/yida-owner-runtime'
import type { TransactionalQueryable } from './multitable/pg-transaction-guard'
import { createYidaInitializationRuntime } from './integration/yida-initialization-runtime'
import { createYidaConnectionTestRuntime } from './integration/yida-connection-test-runtime'
import { createYidaSavedConnectionResolver, createYidaSavedConnectionRuntime } from './integration/yida-saved-connection-runtime'
import { createYidaSetupDraftRuntime } from './integration/yida-setup-draft-runtime'
import { createYidaReconciliationRuntime } from './integration/yida-reconciliation-runtime'
import { checkYidaSetting, createYidaTargetSettings, YIDA_SETTING_REASON_HEADER } from './integration/yida-target-settings'
import { createYidaSheetSourceHostDependencies } from './integration/yida-sheet-source-host'
import { createYidaSourceBindingReauthorizer } from './integration/yida-source-reauthorization-host'
import { isYidaOwnerHttpObservationPath } from './integration/yida-owner-http-observation'
import { createIntegrationYidaOwnerRouter, YIDA_OWNER_HTTP_PREFIX, yidaOwnerNoStoreMiddleware,
  yidaOwnerJsonOnlyMiddleware, yidaOwnerParseErrorHandler } from './routes/integration-yida-owner'
type PluginRuntimeState = {
  status: 'active' | 'inactive' | 'failed'
  error?: string
  lastAttempt?: string
}

type PluginRouteRegistration = {
  active: boolean
  method: string
  path: string
}

function disabledFeatureHandler(message: string): RequestHandler {
  return (_req, res) => {
    res.status(404).json({
      ok: false,
      error: {
        code: 'FEATURE_DISABLED',
        message,
      },
    })
  }
}

export interface MetaSheetServerOptions {
  readonly port?: number
  readonly host?: string
  readonly pluginDirs?: string[]
  readonly createRecoveryArchiveComposition?: RecoveryArchiveApplicationCompositionFactory
  readonly startupSignal?: AbortSignal
  readonly manageProcessSignals?: boolean
  /**
   * MO-A2b: passed by code only (tests). Production entry points pass nothing: the latch is read from the database,
   * strict mode needs the build seal, and a process that finds the latch down exits so its supervisor restarts it.
   */
  readonly multiOrg?: {
    readonly readLatch?: () => Promise<MultiOrgLatch>
    readonly buildCompleteOverride?: boolean
    readonly pollMs?: number
    readonly exitOnLatch?: (code: number) => void
  }
}

// 按项目导出物料 Excel: lazily imports `xlsx` (same lazy-import discipline as routes/univer-meta.ts's
// own loadXlsxModule — never a top-level import, so a deployment that never touches an xlsx route
// never pays for it) and wraps the existing buildXlsxBuffer behind the small duck-typed interface
// plugin-integration-core's http-routes.cjs expects from services.stockPreparationXlsxExport.
async function buildStockPreparationExportWorkbookBuffer(params: {
  sheetName?: string
  headers: string[]
  rows: Array<Array<string | number | boolean | null | undefined>>
}): Promise<Buffer> {
  const xlsx = (await import('xlsx')) as unknown as XlsxModule
  return buildXlsxBuffer(xlsx, params)
}

// 通知下一步: the DingTalk group-destination service used by the handoff notifier, built once and
// reused. Lazily imported for the same reason `./db/db` is lazily imported everywhere else in this
// file — importing it constructs a Kysely instance over the pool, which must not happen as a
// side effect of loading this module.
let stockPreparationHandoffDingTalkService:
  | import('./multitable/dingtalk-group-destination-service').DingTalkGroupDestinationService
  | undefined

async function resolveStockPreparationHandoffDingTalkService(): Promise<
  import('./multitable/dingtalk-group-destination-service').DingTalkGroupDestinationService
> {
  if (!stockPreparationHandoffDingTalkService) {
    const { db: kyselyDbDingTalkGroups } = await import('./db/db')
    const { DingTalkGroupDestinationService } = await import('./multitable/dingtalk-group-destination-service')
    // Same construction the `/api/multitable/dingtalk-groups` routes use (see
    // src/routes/api-tokens.ts): the shared Kysely handle, default global fetch.
    stockPreparationHandoffDingTalkService = new DingTalkGroupDestinationService(kyselyDbDingTalkGroups)
  }
  return stockPreparationHandoffDingTalkService
}

// 通知下一步 (light 备料 handoff): fan one composed notification out to the configured DingTalk GROUP
// destinations, and report how many actually landed.
//
// GROUP-ONLY, and that is a limitation rather than a preference. The group robot webhook is the only
// DingTalk send path in this repository reachable WITHOUT an automation-rule record context: the
// person-targeted `sendDingTalkWorkNotification` needs directory_account_links rows plus a
// per-integration corp-app token that a stock-prep route has no access to. A DingTalk 待办/todo API DOES
// now exist in this codebase (client.ts createDingTalkTodoTask), but it is bound to exactly ONE ledger —
// the approval-seat one-way mirror (dingtalk_todo_mirrors, DINGTALK_TODO_MIRROR_ENABLED, #5772/#5768) —
// which fires off an `approval.task_created` event, not off this stock-prep handoff. This 备料接力游标
// (#5442) fan-out has no per-person todo of its own to ride, so it pings the group; it cannot put a task
// in one person's DingTalk.
//
// This function is the WIRING (resolve the one service, hand it to the fan-out); the loop itself,
// including the "one broken webhook must not silence the others" rule, lives in
// multitable/stock-preparation-handoff-notifier.ts so a unit test can prove it.
//
// The seam takes destination ids, a title, a body and the verified tenant. `sendToDestination` also
// accepts an `initiatedBy` for the delivery ledger, but it is deliberately NOT plumbed through from
// the plugin: an id arriving over this seam is not one the host authenticated, and a ledger row that
// names an unverified human as the initiator of a server-originated send is worse than one that
// honestly records none. Server sends land with `initiated_by: null`.
async function sendStockPreparationHandoffNotification(params: {
  destinationIds: string[]
  tenantId?: string
  title: string
  body: string
}): Promise<{ delivered: number; failed: number }> {
  const service = await resolveStockPreparationHandoffDingTalkService()
  return sendStockPreparationHandoffNotificationToDestinations(service, params)
}

export function resolveRecoveryArchiveMainPoolRuntime(): RecoveryArchiveApplicationDatabaseRuntime {
  const pool = poolManager.get()
  const query = pool.query.bind(pool) as unknown as RecoveryArchiveApplicationDatabaseRuntime['query']
  const transaction: RecoveryArchiveApplicationDatabaseRuntime['transaction'] = async (work) =>
    pool.transaction(async ({ query: transactionQuery }) =>
      work(transactionQuery as unknown as RecoveryArchiveApplicationDatabaseRuntime['query']))
  return Object.freeze({
    transaction,
    query,
    transactionDepthProbe: pool.transactionDepthProbe,
  })
}

// Y9 (D5 a, C2, UNWRITTEN, D3-1): the owner runtime reports a post-ACK write-back run that failed, that finished with a
// retryable row (YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED), with a terminal non-write outcome (YIDA_ISSUE_CONFIRM_WRITEBACK_UNWRITTEN
// plus outcome=count pairs) or with a written_inactive row (YIDA_ISSUE_CONFIRM_WRITEBACK_WRITTEN_INACTIVE count=<n>), as fixed
// values-free text, written outside the request, log and trace contexts the detached run inherited (the HTTP surface would rewrite it).
let yidaOwnerRuntimeLogger: Logger | undefined
function yidaOwnerRuntimeWarn(code: string): void {
  const write = () => (yidaOwnerRuntimeLogger ??= new Logger('YidaOwnerRuntime')).warn(code)
  getRequestContextStorage().exit(() => runWithLogContext({}, () => runWithRootTraceContext(write)))
}

// Host-owned RC transaction; never the plugin's row-only wrapper or request ALS.
const yidaOwnerTransaction: YidaOwnerRuntimeDependencies['database']['transaction'] = work =>
  poolManager.get().transaction(async ({ query }) => {
    await query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    const transaction: TransactionalQueryable = {
      isTransaction: true,
      query: (sql, params) => query(sql, params),
    }
    return work(transaction)
  })

export class MetaSheetServer {
  private app: Application
  private httpServer: HttpServer
  private logger: Logger
  private eventBus: EventEmitter
  private pluginStatus = new Map<string, PluginRuntimeState>()
  private disabledPlugins = new Set<string>()
  private pluginApis = new Map<string, Record<string, PluginApiMethod>>()
  private pluginRouteRegistrationSeq = 0
  private pluginRouteRegistrations = new Map<string, PluginRouteRegistration>()
  private pluginRouteRegistrationIdsByPlugin = new Map<string, Set<string>>()
  private pluginCommunicationNamespacesByPlugin = new Map<string, Set<string>>()
  private pluginCommunicationNamespaceOwners = new Map<string, string>()
  private pluginAttendanceSchedulerUnregistersByPlugin = new Map<string, Set<() => void>>()
  // T3-2: the plugin (if any) that currently owns the bound WorkdayCalendarPort provider, so a
  // reload/deactivate of that plugin unbinds it and the SLA path fails open again.
  private workdayCalendarProviderOwner: string | null = null
  private port: number
  private host?: string
  private portLocked: boolean
  private stopPromise: Promise<void> | null = null
  // Client connections still open at the stop: one instance per server (lifecycle/client-connection-shutdown.ts).
  private readonly clientConnectionShutdown: ClientConnectionShutdown
  private snapshotService: SnapshotService
  private observabilityShutdown?: () => Promise<void>
  private observabilityEnabled = false
  private stopOperationAuditRetention?: () => void
  private stopAuditPartitionEnsure?: () => void
  private stopMultitableAttachmentCleanup?: () => void
  private stopMetaRevisionRetention?: () => void
  private stopFilesOrphanBlobRetention?: () => void
  private stopMultitableAttachmentBlobPurge?: () => void
  // E(2026-09-12): 通知中心保留期清理。默认关 —— 没配 MULTITABLE_NOTIFICATION_RETENTION_DAYS
  // 时 startNotificationRetention 返回 no-op,这个句柄就是个空 async 函数,stop 时照调不误。
  // async 是必须的:stop 要 await 在飞的那一轮 sweep,否则关停会和 pool.end() 赛跑(fix r1-A4)。
  private stopNotificationRetention?: () => Promise<void>
  private stopApprovalAttachmentWorkers?: () => void | Promise<void>
  private stopElearningMediaWorkers?: () => void | Promise<void>
  private automationService?: AutomationService
  // Owner P1 (head 1d3854c7a): explicit readiness bit for the durable fail-closed chain. TRUE only after
  // the FULL AutomationService init sequence (constructor + init() + loadAndRegisterAllScheduled()) has
  // succeeded — `Boolean(this.automationService)` alone was bypassable, because the field used to be
  // assigned right after construction and never cleared when init()/load threw. The init block below is
  // publish-last (field + this bit + singleton set only on full success), so the two can never disagree;
  // the durable boot asserts THIS bit.
  private automationServiceReady = false
  private apiGateway?: APIGateway
  private stopHandoffNoticeRecovery?: () => Promise<void>
  private stopHandoffFlowRecovery?: () => Promise<void>
  private yjsCleanupTimer?: NodeJS.Timeout
  /** The orderly stop of the realtime record documents; set where they are started. */
  private stopYjsDocuments?: () => Promise<'done' | 'out-of-time' | 'failed'>
  private realtimeProtection?: import('./realtime-authz/production').ProductionRealtimeProtection
  private yjsSyncMetricsSource?: { getMetrics(): { activeDocCount: number; docIds: string[] } }
  private yjsBridgeMetricsSource?: { getMetrics(): { pendingWriteCount: number; observedDocCount: number; flushSuccessCount: number; flushFailureCount: number } }
  private yjsSocketMetricsSource?: { getMetrics(): { activeRecordCount: number; activeSocketCount: number } }
  private afterSalesApprovalBridgeService: AfterSalesApprovalBridgeService
  private pluginRuntimeSecurityService = new PluginRuntimeSecurityService()
  private yidaOwnerRuntime = createYidaOwnerRuntime({
    database: { transaction: yidaOwnerTransaction },
    security: this.pluginRuntimeSecurityService,
    fetch: globalThis.fetch.bind(globalThis),
    // Host-owned switch, not a request claim. The actual owner/admin, immutable
    // grant and one-use admission still gate every external request.
    readEnablement: () => process.env.INTEGRATION_YIDA_OWNER_SEND_ENABLED,
    // Y2 multi-target + sheet source: its own default-OFF switch (exact 'true'), never the send switch.
    readMultiTargetEnablement: () => process.env.INTEGRATION_YIDA_MULTI_TARGET_ENABLED,
    // D17 b (R-88): the sheet/view source on slot 1 without multi-target; its own default-OFF switch (exact 'true').
    readSheetSourceEnablement: () => process.env.INTEGRATION_YIDA_SHEET_SOURCE_ENABLED,
    // D20 (design baseline v2.3): the exact list of target refs that may still take unbound rows besides slot 1.
    // Default empty: every target other than slot 1 requires a source binding.
    readUnboundTestTargetRefs: () => process.env.INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS,
    // D21 (design baseline v2.3 §7.2): a bound row is re-authorized inside the approval and admission transactions
    // from the rows the protocol locked there, never from the request or the RBAC cache.
    reauthorizeSourceBinding: createYidaSourceBindingReauthorizer(),
    checkSetting: checkYidaSetting,
    warn: yidaOwnerRuntimeWarn,
  })
  // Issue #7066: reads one tenant's active saved connection inside the caller's already authorized transaction.
  // The decrypted material goes to the connection-test and initialization runtimes only, never to a reply.
  private yidaSavedConnectionResolver = createYidaSavedConnectionResolver(this.pluginRuntimeSecurityService)
  // Local initialization is an independent authority, not the send switch or
  // an existing target owner check. The immutable server anchor and live ACL
  // are enforced by this host runtime before any private plugin writer.
  private yidaInitializationRuntime = createYidaInitializationRuntime({
    database: { transaction: yidaOwnerTransaction },
    security: this.pluginRuntimeSecurityService,
    readMultiTargetEnablement: () => process.env.INTEGRATION_YIDA_MULTI_TARGET_ENABLED,
    hasVerifiedFormRead: (actor, input, missing) => this.yidaConnectionTestRuntime.hasVerifiedFormRead(actor, input, false, missing),
    readRotationEnablement: () => process.env.INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED,
    hasVerifiedRotationForm: (actor, command, form, saved) =>
      this.yidaConnectionTestRuntime.hasVerifiedRotationForm(actor, command, form, saved),
    // Issue #7066: the connectionId form of initialize/register; its own default-OFF switch (exact 'true').
    readSavedConnectionsEnablement: () => process.env.INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED,
    saveFromInitialized: (trx, actor, input) =>
      this.yidaSavedConnectionRuntime.saveFromInitializedInTransaction(trx, actor, input),
    resolveSavedConnection: this.yidaSavedConnectionResolver,
  })
  // Owner-run token-only 测试连接 before initialization: its own default-OFF switch, never the send
  // switch. Anchor owner + live integration admin are re-proved per call; nothing is persisted.
  private yidaConnectionTestRuntime = createYidaConnectionTestRuntime({
    database: { transaction: yidaOwnerTransaction },
    verifyBinding: (trx, scope, targetRef) => this.yidaInitializationRuntime.verifyBinding(trx, scope, targetRef),
    fetch: globalThis.fetch.bind(globalThis),
    readEnablement: () => process.env.INTEGRATION_YIDA_CONNECTION_TEST_ENABLED,
    // ADR addendum 2026-11-23: the one form-definition read inside the same test click; its own default-OFF switch.
    readFormFieldsEnablement: () => process.env.INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED,
    // Issue #7066: mode 'saved' (test one more form of an application with a saved connection); its own switch.
    readSavedConnectionsEnablement: () => process.env.INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED,
    resolveSavedConnection: this.yidaSavedConnectionResolver,
  })
  // Issue #7066: named application connections. Local table only, no network, no send authority; the material is
  // encrypted with the host security service and every reply carries the id and masked hints only. Own default-OFF
  // switch (exact 'true'). Saving or replacing needs this owner's just-passed candidate test with a form read.
  private yidaSavedConnectionRuntime = createYidaSavedConnectionRuntime({
    database: { transaction: yidaOwnerTransaction },
    security: this.pluginRuntimeSecurityService,
    readEnablement: () => process.env.INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED,
    hasVerifiedConnection: (actor, input) => this.yidaConnectionTestRuntime.hasVerifiedConnection(actor, input),
  })
  // Issue #7066 (refresh and continue): the setup panel's unfinished, credential-free inputs per admin and target form,
  // encrypted by the host security service. No network, no send authority, never a slot. Own default-OFF switch (exact 'true').
  private yidaSetupDraftRuntime = createYidaSetupDraftRuntime({
    database: { transaction: yidaOwnerTransaction },
    security: this.pluginRuntimeSecurityService,
    readEnablement: () => process.env.INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED,
  })
  // R-71 ⑦.5 cut-over reconciliation: read-only paginated search + local insert-only evidence. Its own
  // default-OFF switch (exact 'true'), never the send switch; anchor owner + live admin re-proved per call.
  private yidaReconciliationRuntime = createYidaReconciliationRuntime({
    database: { transaction: yidaOwnerTransaction },
    fetch: globalThis.fetch.bind(globalThis),
    readEnablement: () => process.env.INTEGRATION_YIDA_RECONCILE_READ_ENABLED,
    readMultiTargetEnablement: () => process.env.INTEGRATION_YIDA_MULTI_TARGET_ENABLED,
  })
  // Optional bypass/degraded-mode flags for local debug
  private disableWorkflow = process.env.DISABLE_WORKFLOW === 'true'
  private disableEventBus = process.env.DISABLE_EVENT_BUS === 'true'
  private metricsStreamService?: MetricsStreamService
  private dingtalkInteractiveCardStreamWorker?: DingTalkInteractiveCardStreamWorker
  // P2 durable-delivery S5: the outbox dispatch loop handle. null unless AUTOMATION_DURABLE_DELIVERY_ENABLED
  // is ON (bootDurableDelivery returns null when the flag is off → no loop, no reads, byte-identical startup).
  private durableDeliveryLoop: import('./multitable/automation-durable-dispatch-loop').DispatchLoopHandle | null = null
  /** Record-level submit-for-approval completion sink (eventBus leg + durable consumer share this object). */
  private recordApprovalCompletionSink:
    import('./multitable/record-approval-submission-service').RecordApprovalCompletionSink | null = null
  private recordApprovalCompletionSubscription:
    import('./multitable/record-approval-submission-service').RecordApprovalCompletionSubscription | null = null
  private approvalProjectionService:
    import('./multitable/approval-record-projection-service').ApprovalRecordProjectionService | null = null
  private approvalProjectionSweepScheduler:
    import('./services/ApprovalProjectionSweepScheduler').ApprovalProjectionSweepScheduler | null = null
  /**
   * DingTalk approval-todo ONE-WAY mirror sink (eventBus leg + durable consumer_key
   * `dingtalk-todo-mirror` share this object). Built unconditionally — the sink itself is a no-op
   * while DINGTALK_TODO_MIRROR_ENABLED is not exactly 'true', and the durable registry REQUIRES the
   * adapter to exist (manifest v3 completeness) regardless of the flag.
   */
  private dingtalkTodoMirrorSink:
    import('./services/dingtalk-todo-mirror-service').DingTalkTodoMirrorSink | null = null
  private dingtalkTodoMirrorSubscription:
    import('./services/dingtalk-todo-mirror-service').DingTalkTodoMirrorSubscription | null = null
  /** Mirror delivery worker interval handle — only ever set when the mirror flag is ON. */
  private stopDingTalkTodoMirrorWorker?: () => Promise<void>
  private stopApprovalPersonalNoticeWorker?: () => Promise<void>
  private readonly recoveryArchiveApplication: RecoveryArchiveApplication
  private readonly startupSignal?: AbortSignal
  private readonly manageProcessSignals: boolean
  /** MO-A2b / X.8 E1: what this process knows about the multi-organization latch (src/org/multi-org-fence.ts). */
  private readonly multiOrgFence: MultiOrgFence
  private startupDatabaseLossStep?: string

  // IoC Container
  private injector: Injector

  // Helper to get PluginLoader from container
  private get pluginLoader(): PluginLoader {
    return this.injector.get(IPluginLoader)
  }

  constructor(options: MetaSheetServerOptions = {}) {
    // Initialize IoC Container
    this.injector = createContainer({ pluginDirs: options.pluginDirs })
    
    this.app = express()
    // Unmatched `/api/**` routes answer the JSON error contract instead of Express's HTML 404
    // (middleware/request-id.ts explains why this is the `done` callback and not a terminal route).
    this.httpServer = createServer(withApiJsonNotFound(this.app))
    this.clientConnectionShutdown = createClientConnectionShutdown()
    this.eventBus = new EventEmitter()
    this.logger = new Logger('MetaSheetServer')
    this.portLocked = typeof options.port === 'number'
    this.port = options.port ?? parseInt(process.env.PORT || '7778')
    this.host = options.host ?? process.env.HOST
    this.recoveryArchiveApplication = createRecoveryArchiveApplication(
      options.createRecoveryArchiveComposition,
      resolveRecoveryArchiveMainPoolRuntime,
      process.env,
      recoveryArchiveObservability,
    )
    this.startupSignal = options.startupSignal
    this.manageProcessSignals = options.manageProcessSignals !== false
    const multiOrg = options.multiOrg ?? {}
    const exitOnLatch = multiOrg.exitOnLatch ?? ((code: number) => process.exit(code))
    this.multiOrgFence = new MultiOrgFence({
      // A failed read is `unreachable` when a database is configured (fenced at startup) and `no_database` when none is
      // (unit tests, an image started without one; production requires DATABASE_URL): nothing to serve, nothing to fence.
      readLatch: multiOrg.readLatch ?? (async () => {
        const latch = await readMultiOrgLatch((sql, params) => poolManager.get().query(sql, params))
        return latch === 'unreachable' && !secretManager.get('DATABASE_URL') ? 'no_database' : latch
      }),
      strict: () => isMultiOrgStrict(process.env, { buildCompleteOverride: multiOrg.buildCompleteOverride }),
      pollMs: multiOrg.pollMs,
      // Found the latch down while running: every further business request is already answered 503; stop like a
      // SIGTERM (realtime, schedulers and workers drain) and exit, so the supervisor restarts this process fenced.
      onFenced: (latch) => {
        this.logger.error(`MULTI_ORG_LATCHED: the multi-organization latch is ${latch} and this process is not in strict mode; stopping`)
        void this.stop('MULTI_ORG_LATCHED').then(() => exitOnLatch(MULTI_ORG_LATCHED_EXIT_CODE), () => exitOnLatch(1))
      },
      // Fenced at startup only because the latch could not be read, and now read as not down: restart through the
      // normal startup path (the supervisor restarts on the same exit code), which starts every consumer.
      onRecovered: (latch) => {
        this.logger.warn(`MULTI_ORG_LATCH_READABLE: the multi-organization latch is ${latch}; restarting to leave the provisional fence`)
        void this.stop('MULTI_ORG_LATCH_READABLE').then(() => exitOnLatch(MULTI_ORG_LATCHED_EXIT_CODE), () => exitOnLatch(1))
      },
    })

    // 创建核心API
    const coreAPI = this.createCoreAPI()
    
    // Bind CoreAPI to container (needed by PluginLoader)
    this.injector.add([ICoreAPI, { useValue: coreAPI }])
    // Task counts use internal authenticated user rooms, which plugins cannot address in strict mode.
    if (isMultiOrgStrict()) {
      setTaskCountsBroadcaster((room, event, payload, organizationId) =>
        this.injector.get(ICollabService).broadcastTo(room, event, payload, organizationId))
    } else {
      setTaskCountsBroadcaster((room, event, payload) => coreAPI.websocket.broadcastTo(room, event, payload))
    }
    this.afterSalesApprovalBridgeService = new AfterSalesApprovalBridgeService(
      undefined,
      undefined,
      {
        onApproved: async (approval, decision) => {
          await this.handleAfterSalesApprovalDecisionCallback(approval, decision)
        },
        onRejected: async (approval, decision) => {
          await this.handleAfterSalesApprovalDecisionCallback(approval, decision)
        },
      },
    )
    
    this.snapshotService = new SnapshotService()

    this.setupMiddleware()
    // WebSocket setup is now handled by CollabService via start()
    this.initializeCache()
    this.registerInternalPluginApis()
  }

  /** MO-S1: this server's mode for a token check made outside a request, added only when strict. */
  private strictTokenOptions(): [options?: { multiOrgStrict: boolean }] {
    // Optional: the plugin SDK factory is also exercised on a bare prototype, which has no fence and is not strict.
    return this.multiOrgFence?.isStrict() ? [{ multiOrgStrict: true }] : []
  }

  /**
   * 创建核心API
   */

  private createCoreAPI(): CoreAPI {
    const routes = new Map<string, RequestHandler>()

    return {
      injector: this.injector,
      tenant: {
        getTenantId: () => tenantContext.getTenantId(),
        requireTenantId: () => tenantContext.requireTenantId(),
        isMultiOrgStrict: () => isMultiOrgStrict(),
        requireActingOrg,
        isOrgActive: (tenantId) => isOrgActive((sql, params) => poolManager.get().query(sql, params), tenantId),
      },
      formula: {
        calculate: (name, ...args) => this.injector.get(IFormulaService).calculate(name, ...args),
        calculateFormula: (exp, resolver) => this.injector.get(IFormulaService).calculateFormula(exp, resolver),
        getAvailableFunctions: () => this.injector.get(IFormulaService).getAvailableFunctions()
      },
      collection: {
        register: (definition) => {
          this.injector.get(ICollectionManager).register(definition)
        },
        getRepository: (name) => {
          return this.injector.get(ICollectionManager).getRepository(name)
        },
        sync: async () => {
          await this.injector.get(ICollectionManager).sync()
        }
      },

      http: {
        // ... (existing http impl)
        addRoute: (method: string, path: string, handler: RequestHandler) => {
          const key = `${method.toUpperCase()}:${path}`
          routes.set(key, handler)

          // 动态注册路由到Express
          const methodLower = method.toLowerCase() as 'get' | 'post' | 'put' | 'delete' | 'patch'
          this.app[methodLower](path,
            // 保护 /api/**（auth 白名单在全局中间件判定）
            async (req: Request, res: Response, next: NextFunction) => {
              const endTimer = (res as unknown as Record<string, unknown>).__metricsTimer as ((opts: { route: string; method: string }) => (statusCode: number) => void) | undefined
              try {
                await handler(req, res, next)
              } catch (error) {
                this.logger.error(`Route handler error: ${path}`, error as Error)
                if (!res.headersSent) {
                  res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } })
                }
              } finally {
                // 结束计时（如果已安装指标中间件）
                if (typeof endTimer === 'function') endTimer({ route: path, method: req.method })(res.statusCode)
              }
            }
          )

          this.logger.info(`Route registered: ${method} ${path}`)
        },
        removeRoute: (path: string) => {
          // Express doesn't support removing routes easily
          // In production, you'd need a more sophisticated solution
          this.logger.warn(`Route removal not implemented: ${path}`)
        },
        middleware: (_name: string) => {
          // Return middleware by name
          return undefined
        }
      },

      plm: {
        getProducts: (options) => this.injector.get(IPLMAdapter).getProducts(options),
        getProductBOM: (id) => this.injector.get(IPLMAdapter).getProductBOM(id)
      },

      athena: {
        listFolders: (parentId) => this.injector.get(IAthenaAdapter).listFolders(parentId),
        searchDocuments: (params) => this.injector.get(IAthenaAdapter).searchDocuments(params),
        getDocument: (id) => this.injector.get(IAthenaAdapter).getDocument(id),
        uploadDocument: (params) => this.injector.get(IAthenaAdapter).uploadDocument(params)
      },

      dedup: {
        search: (fileId, threshold) => this.injector.get(IDedupCADAdapter).search(fileId, threshold),
        compare: (sourceId, targetId) => this.injector.get(IDedupCADAdapter).compare(sourceId, targetId)
      },

      ai: {
        analyze: (fileId) => this.injector.get(ICADMLAdapter).analyze(fileId),
        extractText: (fileId) => this.injector.get(ICADMLAdapter).extractText(fileId),
        predictCost: (fileId, params) => this.injector.get(ICADMLAdapter).predictCost(fileId, params)
      },

      vision: {
        generateDiff: (sourceId, targetId) => this.injector.get(IVisionAdapter).generateDiff(sourceId, targetId)
      },

      database: {
        query: async (sql: string, params?: unknown[]) => {
          try {
            return (await poolManager.get().query(sql, params)).rows
          } catch (error) {
            // A plugin may read something only once, while it is activated, and go on without it.
            this.recordStartupDatabaseLoss('plugins', error)
            throw error
          }
        },
        transaction: async <T>(callback: (trx: import('./types/plugin').DatabaseTransaction) => Promise<T>): Promise<T> => {
          return poolManager.get().transaction(async (client) => {
            // Adapt the pool client to DatabaseTransaction interface
            const trx: import('./types/plugin').DatabaseTransaction = {
              query: async (sql: string, params?: unknown[]) => {
                const result = await client.query(sql, params)
                return result.rows
              },
              rawQuery: async (queryConfig: unknown) => {
                return client.query(queryConfig as any)
              },
              __rawClient: client,
              commit: async () => {
                // Commit is handled by the pool manager
              },
              rollback: async () => {
                // Rollback is handled by the pool manager
              }
            }
            return callback(trx)
          })
        },
        // Read-only occupancy of the same main pool, no SQL (attendance org isolation AOI-0: the
        // shadow recorder opens a background transaction only when no request is waiting for a
        // connection and spare ones remain).
        poolHeadroom: (): import('./types/plugin').DatabasePoolHeadroom => {
          const pool = poolManager.get().getInternalPool() as unknown as {
            totalCount?: unknown
            idleCount?: unknown
            waitingCount?: unknown
            options?: { max?: unknown }
          }
          // A field that is missing or not a finite number is null, never 0: the recorder then
          // admits nothing (AOI-0 round 2, H7).
          const reading = (value: unknown): number | null =>
            (typeof value === 'number' && Number.isFinite(value) ? value : null)
          return {
            total: reading(pool.totalCount),
            idle: reading(pool.idleCount),
            waiting: reading(pool.waitingCount),
            max: reading(pool.options?.max),
          }
        },
        model: (_name: string): import('./types/plugin').DatabaseModel => ({
          find: async () => [],
          findOne: async () => null,
          create: async (data) => data,
          update: async () => 0,
          delete: async () => 0
        })
      },

      multitable: {
        provisioning: {
          getObjectSheetId: (projectId, objectId) => getProvisionedObjectSheetId(projectId, objectId),
          getFieldId: (projectId, objectId, fieldId) => getProvisionedObjectFieldId(projectId, objectId, fieldId),
          // IS THIS SHEET OWNED BY THIS PROJECT. Backed by `plugin_multitable_object_registry`,
          // the one place a sheet's project is actually recorded — `meta_sheets` has no project
          // column, and the derived id is one-way and is not an invariant any consumer maintains.
          // A boolean by design: see the type's doc for why returning the owner would leak across
          // tenants of the same plugin. Read-only.
          isSheetOwnedByProject: async (sheetId, projectId) => {
            const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
              const result = await poolManager.get().query(sql, params)
              return {
                rows: Array.isArray((result as { rows?: unknown[] }).rows)
                  ? (result as { rows: unknown[] }).rows
                  : [],
                rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                  ? (result as { rowCount: number }).rowCount
                  : undefined,
              }
            }
            return isSheetOwnedByProject(txQuery, sheetId, projectId)
          },
          // Pure deterministic id derivation — no IO, no view touched, no access granted. The
          // read-only sibling of the two accessors above. 项目备料页 composes its multitable deep
          // link from this, AFTER proving the sheet itself exists through findObjectSheet.
          getObjectViewId: (projectId, objectId, viewId) => getProvisionedObjectViewId(projectId, objectId, viewId),
          // S3 fix round 1 (R8c): this host stamps a requested `systemKind` at INSERT, refuses to adopt an
          // existing sheet of another kind (provisioning.ts), and reports `systemKind` on every sheet it
          // returns. The overview plugin checks this declaration before any write and fails closed without it.
          supportsSystemKindStamp: true,
          findObjectSheet: async ({ projectId, objectId }) => {
            const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
              const result = await poolManager.get().query(sql, params)
              return {
                rows: Array.isArray((result as { rows?: unknown[] }).rows)
                  ? (result as { rows: unknown[] }).rows
                  : [],
                rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                  ? (result as { rowCount: number }).rowCount
                  : undefined,
              }
            }
            return findProvisionedObjectSheet(txQuery, projectId, objectId)
          },
          resolveFieldIds: async ({ projectId, objectId, fieldIds }) => {
            return resolveProvisionedObjectFieldIds(projectId, objectId, fieldIds)
          },
          // `overwriteMode` must be destructured and forwarded explicitly: this
          // hook is the FALLBACK that plugin-scope's ensureObject takes when no
          // ensureObjectInScope hook is registered (multitable/plugin-scope.ts —
          // the scoped branch spreads ...input, and index.ts's scoped hook does
          // forward it). Dropping it here silently downgraded a caller's explicit
          // opt-in to the fail-closed default, i.e. an advertised API option
          // (types/plugin.ts EnsureObjectInput) was inert on this path.
          // S3: `systemKind` likewise — the host-owned stamp the plugin-scope gate admitted (only
          // plugin-integration-core's overview object); provisioning re-checks it is a known kind.
          ensureObject: async ({ projectId, baseId, descriptor, overwriteMode, systemKind }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                }
              }
              return ensureMultitableObject({
                query: txQuery,
                projectId,
                baseId,
                descriptor,
                overwriteMode,
                systemKind,
              })
            })
          },
          // W2: DB-backed field existence — repair discovers genuinely-missing
          // template fields from meta_fields (resolveFieldIds is compute-only and
          // never omits a field, so it cannot drive a repair).
          resolveExistingObjectFieldIds: async ({ projectId, objectId, fieldIds }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                }
              }
              return resolveExistingMultitableObjectFieldIds({ query: txQuery, projectId, objectId, fieldIds })
            })
          },
          // W2: DB-backed field CONTENT read (repair's before/after mutation snapshot).
          readObjectFieldsContent: async ({ projectId, objectId, fieldIds }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                }
              }
              return readMultitableObjectFieldsContent({ query: txQuery, projectId, objectId, fieldIds })
            })
          },
          // W2 template-evolution rung: ADDITIVE-ONLY missing-field provisioning
          // (DO NOTHING) so an already-provisioned table can gain a new template
          // column without the DO-UPDATE overwrite `ensureObject` would inflict.
          ensureMissingObjectFields: async ({ projectId, objectId, fields }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
                }
              }
              return ensureMissingMultitableObjectFields({
                query: txQuery,
                projectId,
                objectId,
                fields,
              })
            })
          },
          // Default-view provisioning: a managed table is created WITH a view, because a
          // sheet with zero views cannot be opened and blocks its whole base. Writes only
          // when the sheet has NO views; any existing view list is left untouched.
          ensureObjectDefaultView: async ({ projectId, objectId, name, type }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
                }
              }
              return ensureMultitableObjectDefaultView({ query: txQuery, projectId, objectId, name, type })
            })
          },
          // W2/P2-3 (round-5 review): ATOMIC repair transaction. Runs the caller's whole
          // read → additive-write → re-read → verify sequence inside ONE DB transaction, so
          // a thrown verify (mutated/incomplete/race) ROLLS BACK the additive write instead
          // of leaving it committed. All four surface methods are bound to the SAME tx query;
          // this is what upgrades the before/after guards from post-commit canaries (safe
          // only because the wired write is append-only DO NOTHING) to a true atomic
          // fail-close — the W3-entry gate for wiring repair into production routes.
          runObjectFieldsRepairTransaction: async (fn) => {
            // The whole runner is the tested glue runObjectFieldsRepairTransactionWith over
            // the poolManager transaction primitive: ONE transaction, surface built from its
            // query, throw ⇒ rollback. No atomicity logic lives inline here.
            return runObjectFieldsRepairTransactionWith(
              (run) =>
                poolManager.get().transaction(async ({ query }) => {
                  const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                    const result = await query(sql, params)
                    return {
                      rows: Array.isArray((result as { rows?: unknown[] }).rows)
                        ? (result as { rows: unknown[] }).rows
                        : [],
                      rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
                    }
                  }
                  return run(txQuery)
                }),
              fn,
            )
          },
          ensureView: async ({ projectId, sheetId, descriptor }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                }
              }
              return ensureMultitableView({
                query: txQuery,
                projectId,
                sheetId,
                descriptor,
              })
            })
          },
          patchObjectFieldProperty: async ({ projectId, objectId, fieldId, propertyPatch, expectedSelectProperty }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                    ? (result as { rowCount: number }).rowCount
                    : undefined,
                }
              }
              return patchProvisionedObjectFieldProperty({
                query: txQuery,
                projectId,
                objectId,
                fieldId,
                propertyPatch,
                expectedSelectProperty,
              })
            })
          },
          findObjectView: async ({ projectId, objectId, viewId }) => {
            // Read-only — a plain pooled query (no transaction needed for a SELECT), the read
            // sibling of `ensureView` above.
            const readQuery: MultitableProvisioningQueryFn = async (sql, params) => {
              const result = await poolManager.get().query(sql, params)
              return {
                rows: Array.isArray((result as { rows?: unknown[] }).rows)
                  ? (result as { rows: unknown[] }).rows
                  : [],
              }
            }
            return findProvisionedObjectView({ query: readQuery, projectId, objectId, viewId })
          },
          // 批次标识 BI-5: the landing promotion — ONE transaction (writer fence → lock the sheet's view rows → the single
          // UPDATE of one view's created_at). rowCount is forwarded: it is how the service tells promoted from not.
          promoteObjectViewToFirst: async ({ projectId, objectId, viewLogicalId }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
                }
              }
              return promoteMultitableObjectViewToFirst({ query: txQuery, projectId, objectId, viewLogicalId })
            })
          },
          // 批次标识 BI-5: the values-free layout read — plain pooled SELECTs, no lock, no write.
          describeObjectSheetLayout: async ({ projectId, objectId, candidateViewLogicalIds, leftInsertCount }) => {
            const readQuery: MultitableProvisioningQueryFn = async (sql, params) => {
              const result = await poolManager.get().query(sql, params)
              return {
                rows: Array.isArray((result as { rows?: unknown[] }).rows)
                  ? (result as { rows: unknown[] }).rows
                  : [],
              }
            }
            return describeMultitableObjectSheetLayout({ query: readQuery, projectId, objectId, candidateViewLogicalIds, leftInsertCount })
          },
          getObjectField: async ({ projectId, objectId, fieldId }) => {
            // Read-only — a plain pooled query (no transaction needed for a SELECT).
            const readQuery: MultitableProvisioningQueryFn = async (sql, params) => {
              const result = await poolManager.get().query(sql, params)
              return {
                rows: Array.isArray((result as { rows?: unknown[] }).rows)
                  ? (result as { rows: unknown[] }).rows
                  : [],
                rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                  ? (result as { rowCount: number }).rowCount
                  : undefined,
              }
            }
            return getProvisionedObjectField({ query: readQuery, projectId, objectId, fieldId })
          },
          // B3: plugin-owned system base. Runs in ONE transaction (insert + fail-closed re-read);
          // the prefix rule is applied by the plugin-scope wrapper in front of this, and every
          // refusal propagates unwrapped (connection-pool rethrows) so the plugin route sees
          // `.status` / `.code` on the original error.
          ensureSystemBase: async ({ baseId, name }, projectId) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
                }
              }
              return ensureMultitableSystemBase({ query: txQuery, baseId, name, projectId })
            })
          },
          // Display-name relabel of an already-provisioned object: compare-and-set, one transaction,
          // one config-history row per rename (multitable/object-display-name-relabel.ts). The whole
          // runner is the tested glue over the poolManager transaction primitive; `afterCommit` drops
          // univer-meta's process-lifetime field/sheet caches ONLY after a committed write, so the grid
          // shows the new names without a restart. The plugin-scope wrapper in front of this adds the
          // project-namespace and object-scope checks; the host itself binds the registry triple.
          relabelObjectDisplayNames: async (args) => {
            return runRelabelObjectDisplayNamesWith(
              (run) =>
                poolManager.get().transaction(async ({ query }) => {
                  const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                    const result = await query(sql, params)
                    return {
                      rows: Array.isArray((result as { rows?: unknown[] }).rows)
                        ? (result as { rows: unknown[] }).rows
                        : [],
                      rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
                    }
                  }
                  return run(txQuery)
                }),
              args,
              invalidateSheetDisplayNameCaches,
            )
          },
          // 一个项目一张备料表 G1 (R-35): grant the configured stock-prep roles `spreadsheet:write` on
          // one project sheet. ONE transaction (row lock + liveness, role existence, add-only insert,
          // history row); every refusal propagates unwrapped so the plugin route sees `.status` /
          // `.code`. The plugin-scope wrapper in front of this has already refused everything about
          // WHICH sheet (shape, derivation, registry ownership by plugin and by project); this binds
          // only the DATA (services/stock-preparation-project-sheet-grants.ts). The wrapper also hands
          // the port to plugin-integration-core ONLY (plugin-scope.ts, R5 — the same posture as
          // `stockPreparationFieldPermissions` below): every other plugin's scoped api has no
          // `grantSheetRoleWrite` at all, even though this shared host api carries it.
          grantSheetRoleWrite: async ({ sheetId, roleIds, actorId }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery = async (sql: string, params?: unknown[]) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
                }
              }
              return grantStockPreparationProjectSheetRoleWrite(txQuery, { sheetId, roleIds, actorId })
            })
          },
          // 一个项目一张备料表 S3 fix round 1 (R1): G1 for the PROJECT OVERVIEW — the configured stock-prep
          // roles get `spreadsheet:read` (a literal) on the overview sheet, so the floor can open the
          // read-only overview. ONE transaction (row lock + liveness, the overview kind re-read under the
          // lock, role existence, add-only insert, history row); refusals propagate unwrapped. The scope
          // wrapper (plugin-scope.ts) already refused everything about WHICH sheet and hands the port to
          // plugin-integration-core only.
          grantOverviewRoleRead: async ({ sheetId, roleIds, actorId }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery = async (sql: string, params?: unknown[]) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
                }
              }
              return grantStockPreparationOverviewRoleRead(txQuery, { sheetId, roleIds, actorId })
            })
          },
          // 备料分批拉取第一期 step 3 (PR A): stamp one project sheet closed for generic grid export. ONE
          // transaction (canonical writer fence → row lock + liveness → set-once UPDATE); refusals propagate
          // unwrapped. The scope wrapper (plugin-scope.ts) already refused everything about WHICH sheet and hands
          // this port to plugin-integration-core only. There is no reopen / unset counterpart.
          closeSheetGridExport: async ({ projectId, sheetId, actorId }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery = async (sql: string, params?: unknown[]) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
                }
              }
              return closeSheetGridExport(txQuery, { sheetId, actorId, access: pluginProjectAccess(projectId) })
            })
          },
          // Read-only twin: no transaction, no lock; column-tolerant.
          getSheetGridExportClosure: async ({ projectId, sheetId }) => {
            const readQuery = async (sql: string, params?: unknown[]) => {
              const result = await poolManager.get().query(sql, params)
              return {
                rows: Array.isArray((result as { rows?: unknown[] }).rows)
                  ? (result as { rows: unknown[] }).rows
                  : [],
                rowCount: (result as { rowCount?: number | null }).rowCount ?? null,
              }
            }
            return readSheetGridExportClosure(readQuery, { sheetId, access: pluginProjectAccess(projectId) })
          },
        },
        records: {
          // W9: this records surface routes `queryRecords` straight to the multitable query
          // service, which builds `data ->> $k = ANY($v::text[])` for an array filter value. The
          // declaration lives HERE, next to the implementation it describes, so a caller can tell
          // "the host cannot do this" from "the query was invalid" without guessing from an error
          // message. Wrapping surfaces (plugin-scope, the plugin's own target fence) forward it
          // only when the surface underneath declares it.
          supportsFilterValueLists: true,
          // PR #6501: create / patch honour a plugin-scope-resolved `writeFence` INSIDE the write transaction
          // (multitable/plugin-write-fence.ts). An unresolved fence is refused, never ignored.
          supportsWriteFence: true,
          listRecords: async ({ sheetId, limit, offset }) => {
            const txQuery: MultitableRecordsQueryFn = async (sql, params) => {
              const result = await poolManager.get().query(sql, params)
              return {
                rows: Array.isArray((result as { rows?: unknown[] }).rows)
                  ? (result as { rows: unknown[] }).rows
                  : [],
                rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                  ? (result as { rowCount: number }).rowCount
                  : undefined,
              }
            }
            return listMultitableRecords({
              query: txQuery,
              sheetId,
              limit,
              offset,
            })
          },
          queryRecords: async ({ sheetId, filters, search, orderBy, limit, offset }) => {
            const txQuery: MultitableRecordsQueryFn = async (sql, params) => {
              const result = await poolManager.get().query(sql, params)
              return {
                rows: Array.isArray((result as { rows?: unknown[] }).rows)
                  ? (result as { rows: unknown[] }).rows
                  : [],
                rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                  ? (result as { rowCount: number }).rowCount
                  : undefined,
              }
            }
            return queryMultitableRecords({
              query: txQuery,
              sheetId,
              filters,
              search,
              orderBy,
              limit,
              offset,
            })
          },
          readSheetChangeTimes: async (input) => readSheetChangeTimes(
            (sql, params) => poolManager.get().query(sql, params),
            input,
          ),
          createRecord: async ({ sheetId, data, writeFence }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableRecordsQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                    ? (result as { rowCount: number }).rowCount
                    : undefined,
                }
              }
              if (writeFence === undefined) await assertUnleasedPluginProjectWritable(txQuery, sheetId)
              await assertPluginWriteFence(txQuery, writeFence)
              return createMultitableRecord({
                query: txQuery,
                sheetId,
                data,
              })
            })
          },
          replaceStockPreparationRecord: async ({ sheetId, predecessorId, expectedVersion, predecessorChanges, data, writeFence }) => {
            assertStockPreparationReplacementFence(sheetId, writeFence)
            if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
              throw new Error('Stock-preparation replacement requires a positive record version')
            }
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableRecordsQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return { rows: result.rows, rowCount: result.rowCount ?? undefined }
              }
              await assertPluginWriteFence(txQuery, writeFence)
              await patchMultitableRecord({
                query: txQuery,
                sheetId,
                recordId: predecessorId,
                changes: predecessorChanges,
                expectedVersion,
              })
              return createMultitableRecord({ query: txQuery, sheetId, data })
            })
          },
          getRecord: async ({ sheetId, recordId }) => {
            const txQuery: MultitableRecordsQueryFn = async (sql, params) => {
              const result = await poolManager.get().query(sql, params)
              return {
                rows: Array.isArray((result as { rows?: unknown[] }).rows)
                  ? (result as { rows: unknown[] }).rows
                  : [],
                rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                  ? (result as { rowCount: number }).rowCount
                  : undefined,
              }
            }
            return getMultitableRecord({
              query: txQuery,
              sheetId,
              recordId,
            })
          },
          patchRecord: async ({ sheetId, recordId, changes, expectedVersion, writeFence, writeCondition }) => {
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableRecordsQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                    ? (result as { rowCount: number }).rowCount
                    : undefined,
                }
              }
              // Prepare the YiDa condition under the registry lock. patchRecord takes the platform
              // writer fences before the returned check locks authority rows.
              if (writeCondition !== undefined) await txQuery('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
              if (writeFence === undefined) await assertUnleasedPluginProjectWritable(txQuery, sheetId)
              await assertPluginWriteFence(txQuery, writeFence)
              const assertWriteCondition = await prepareYidaIssueConfirmWriteCondition(txQuery, writeCondition, {
                sheetId,
                fenced: writeFence !== undefined,
              })
              const record = await patchMultitableRecord({
                query: txQuery,
                sheetId,
                recordId,
                changes,
                expectedVersion,
                assertWriteCondition,
              })
              await recordYidaIssueConfirmWriteTrace(txQuery, writeCondition, recordId)
              return record
            })
          },
          deleteRecord: async (input) => {
            // PR #6501 round 6 (S2): delete implements no fence — a `writeFence` is refused, never dropped.
            refusePluginWriteFenceOnUnfencedSurface(input, 'records.deleteRecord')
            const { sheetId, recordId } = input
            return poolManager.get().transaction(async ({ query }) => {
              const txQuery: MultitableRecordsQueryFn = async (sql, params) => {
                const result = await query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                    ? (result as { rowCount: number }).rowCount
                    : undefined,
                }
              }
              await assertUnleasedPluginProjectWritable(txQuery, sheetId)
              return deleteMultitableRecord({
                query: txQuery,
                sheetId,
                recordId,
              })
            })
          },
        },
      },

      auth: {
        verifyToken: async (token: string) => {
          const sessionClass = classifyVerifiedSessionPayload(authService.readTokenPayload(token))
          if (sessionClass === 'strict' || sessionClass === 'conflict') return null
          return await authService.verifyToken(token, ...this.strictTokenOptions())
        },
        checkPermission: (user: UserInfo, resource: string, action: string) => {
          // Convert UserInfo to User for authService
          const userAsUser: User = {
            id: user.id,
            email: user.email || '',
            name: user.name || '',
            role: user.roles?.[0] || 'user',
            permissions: user.permissions || [],
            created_at: new Date(),
            updated_at: new Date()
          }
          return authService.checkPermission(userAsUser, resource, action)
        },
        createToken: (user: UserInfo, _options?: TokenOptions) => {
          // Convert UserInfo to User for authService
          const userAsUser: User = {
            id: user.id,
            email: user.email || '',
            name: user.name || '',
            role: user.roles?.[0] || 'user',
            permissions: user.permissions || [],
            created_at: new Date(),
            updated_at: new Date()
          }
          return authService.createToken(userAsUser, { externalAuth: false })
        }
      },

      events: {
        on: (evt: string | RegExp, handler: MessageHandler) => {
          // Adapt MessageHandler to eventBus handler signature
          const adaptedHandler = (payload: unknown) => handler(payload, evt as string)
          return eventBus.subscribe(evt as string, adaptedHandler)
        },
        once: (evt: string, handler: MessageHandler) => {
          const subscriptionId: { value: string } = { value: '' }
          const wrappedHandler = (data: unknown) => {
            handler(data, evt)
            eventBus.unsubscribe(subscriptionId.value)
          }
          subscriptionId.value = eventBus.subscribe(evt, wrappedHandler)
          return subscriptionId.value
        },
        emit: (evt: string, data?: unknown) => eventBus.emit(evt, data),
        off: (idOrPlugin: string) => eventBus.unsubscribe(idOrPlugin)
      },

      storage: {
        upload: async (_file: Buffer, _options: UploadOptions) => {
          const fileId = `file_${Date.now()}`
          this.logger.info(`File uploaded: ${fileId}`)
          return fileId
        },
        download: async (_fileId: string) => {
          return Buffer.from('mock file content')
        },
        delete: async (fileId: string) => {
          this.logger.info(`File deleted: ${fileId}`)
        },
        getUrl: (fileId: string) => {
          return `http://localhost:${this.port}/files/${fileId}`
        }
      },

      cache: {
        get: async <T = unknown>(key: string): Promise<T | null> => {
          const result = await cache.get(key)
          return result.ok ? (result.value as T) : null
        },
        set: async <T = unknown>(key: string, value: T, ttl?: number): Promise<void> => {
          await cache.set(key, value, ttl)
        },
        delete: async (key: string): Promise<void> => {
          await cache.del(key)
        },
        clear: async (): Promise<void> => {
          // 清空缓存 - 对于内存缓存，需要扩展API
          this.logger.warn('Cache clear not implemented for all cache types')
        }
      },

      queue: {
        push: async <T = unknown>(job: QueueJobData | T): Promise<string> => {
          const jobId = `job_${Date.now()}`
          this.logger.info(`Job queued: ${jobId}`, { job })
          return jobId
        },
        process: <T = unknown>(type: string, _handler: (job: import('./types/plugin').Job<T>) => Promise<unknown>) => {
          this.logger.info(`Queue processor registered: ${type}`)
        },
        cancel: async (jobId: string) => {
          this.logger.info(`Job cancelled: ${jobId}`)
        }
      },

      websocket: {
        broadcast: (event: string, data: unknown) => {
          this.injector.get(ICollabService).broadcast(event, data)
        },
        broadcastTo: (room: string, event: string, data: unknown, ...organization: MessageOrganization) => {
          assertPluginRoom(room, this.logger)
          this.injector.get(ICollabService).broadcastTo(room, event, data, ...organization)
        },
        sendTo: (userId: string, event: string, data: unknown, ...organization: MessageOrganization) => {
          assertPluginRoom(userId, this.logger)
          this.injector.get(ICollabService).sendTo(userId, event, data, ...organization)
        },
        join: async (room: string, options?: { userId?: string; socketId?: string }) => {
          assertPluginRoom(room, this.logger)
          return this.injector.get(ICollabService).join(room, options)
        },
        leave: (room: string, options?: { userId?: string; socketId?: string }) => {
          return this.injector.get(ICollabService).leave(room, options)
        },
        onConnection: (handler: (socket: import('./types/plugin').SocketInfo) => void | Promise<void>) => {
          this.injector.get(ICollabService).onConnection(handler)
        }
      },
      messaging: {
        publish: <T = unknown>(topic: string, payload: T, opts?: import('./types/plugin').PublishOptions) => {
          // Adapt PublishOptions - messageBus uses MessagePriority string, plugin uses number
          const adaptedOpts = opts ? {
            ...opts,
            priority: opts.priority !== undefined
              ? (opts.priority <= 3 ? 'low' : opts.priority <= 6 ? 'normal' : 'high') as 'low' | 'normal' | 'high'
              : undefined
          } : undefined
          messageBus.publish(topic, payload, adaptedOpts)
        },
        subscribe: <T = unknown>(topic: string, handler: MessageHandler<T>) => {
          // Adapt MessageHandler to messageBus Handler signature
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const adaptedHandler = (msg: any) => handler(msg.payload as T, msg.topic)
          return messageBus.subscribe(topic, adaptedHandler)
        },
        subscribePattern: <T = unknown>(pattern: string, handler: MessageHandler<T>) => {
          // Adapt MessageHandler to messageBus Handler signature
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const adaptedHandler = (msg: any) => handler(msg.payload as T, msg.topic)
          return messageBus.subscribePattern(pattern, adaptedHandler)
        },
        unsubscribe: (id: string) => messageBus.unsubscribe(id),
        request: <T = unknown, R = unknown>(topic: string, payload: T, timeoutMs?: number): Promise<R> => messageBus.request(topic, payload, timeoutMs),
        rpcHandler: <T = unknown, R = unknown>(topic: string, handler: RpcHandler<T, R>) => messageBus.createRpcHandler(topic, handler)
      }
    }
  }

  private registerPluginRoute(pluginName: string, method: string, path: string, handler: RequestHandler): void {
    const methodUpper = method.toUpperCase()
    const methodLower = method.toLowerCase()
    if (!['get', 'post', 'put', 'delete', 'patch'].includes(methodLower)) {
      throw new Error(`Unsupported plugin route method: ${method}`)
    }

    const registrationId = `${pluginName}:${methodUpper}:${path}:${++this.pluginRouteRegistrationSeq}`
    const registration: PluginRouteRegistration = {
      active: true,
      method: methodUpper,
      path,
    }
    this.pluginRouteRegistrations.set(registrationId, registration)

    const registrationIds = this.pluginRouteRegistrationIdsByPlugin.get(pluginName) ?? new Set<string>()
    registrationIds.add(registrationId)
    this.pluginRouteRegistrationIdsByPlugin.set(pluginName, registrationIds)

    this.app[methodLower as 'get' | 'post' | 'put' | 'delete' | 'patch'](
      path,
      async (req: Request, res: Response, next: NextFunction) => {
        if (!registration.active) {
          return next()
        }
        if (refuseClosedSurface(req, res, pluginName)) return

        const endTimer = (res as unknown as Record<string, unknown>).__metricsTimer as ((opts: { route: string; method: string }) => (statusCode: number) => void) | undefined
        try {
          if (pluginName === 'plugin-integration-core' && isMultiOrgStrict()) {
            await withDataSourceRequestOrg(actingOrgOf(req), () => handler(req, res, next))
          } else {
            await handler(req, res, next)
          }
        } catch (error) {
          this.logger.error(`Plugin route handler error: ${pluginName} ${methodUpper} ${path}`, error as Error)
          if (!res.headersSent) {
            res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } })
          }
        } finally {
          if (typeof endTimer === 'function') endTimer({ route: path, method: req.method })(res.statusCode)
        }
      },
    )

    this.logger.info(`Plugin route registered: ${pluginName} ${methodUpper} ${path}`)
  }

  private removePluginRoutes(pluginName: string, path?: string): void {
    const registrationIds = this.pluginRouteRegistrationIdsByPlugin.get(pluginName)
    if (!registrationIds) return

    for (const registrationId of Array.from(registrationIds)) {
      const registration = this.pluginRouteRegistrations.get(registrationId)
      if (!registration) {
        registrationIds.delete(registrationId)
        continue
      }
      if (path && registration.path !== path) {
        continue
      }

      registration.active = false
      this.pluginRouteRegistrations.delete(registrationId)
      registrationIds.delete(registrationId)
      this.logger.info(`Plugin route disabled: ${pluginName} ${registration.method} ${registration.path}`)
    }

    if (registrationIds.size === 0) {
      this.pluginRouteRegistrationIdsByPlugin.delete(pluginName)
    }
  }

  private registerPluginCommunicationNamespace(pluginName: string, namespace: string, api: Record<string, PluginApiMethod>): void {
    const owner = this.pluginCommunicationNamespaceOwners.get(namespace)
    if (owner && owner !== pluginName) {
      throw new Error(`Plugin communication namespace already registered: ${namespace}`)
    }

    this.pluginApis.set(namespace, api)
    this.pluginCommunicationNamespaceOwners.set(namespace, pluginName)
    const namespaces = this.pluginCommunicationNamespacesByPlugin.get(pluginName) ?? new Set<string>()
    namespaces.add(namespace)
    this.pluginCommunicationNamespacesByPlugin.set(pluginName, namespaces)
  }

  private unregisterPluginCommunicationNamespace(pluginName: string, namespace: string): boolean {
    if (this.pluginCommunicationNamespaceOwners.get(namespace) !== pluginName) return false

    const namespaces = this.pluginCommunicationNamespacesByPlugin.get(pluginName)
    if (!namespaces?.has(namespace)) return false

    namespaces.delete(namespace)
    this.pluginApis.delete(namespace)
    this.pluginCommunicationNamespaceOwners.delete(namespace)
    if (namespaces.size === 0) {
      this.pluginCommunicationNamespacesByPlugin.delete(pluginName)
    }
    this.logger.info(`Plugin communication namespace unregistered: ${pluginName} -> ${namespace}`)
    return true
  }

  private registerPluginAttendanceSchedulerJob(pluginName: string, job: { name?: string; run(): Promise<unknown> }): (() => void) | null {
    const unregister = registerAttendanceSchedulerJob(job)
    if (!unregister) return null

    const unregisters = this.pluginAttendanceSchedulerUnregistersByPlugin.get(pluginName) ?? new Set<() => void>()
    const wrappedUnregister = () => {
      unregister()
      unregisters.delete(wrappedUnregister)
      if (unregisters.size === 0) {
        this.pluginAttendanceSchedulerUnregistersByPlugin.delete(pluginName)
      }
    }
    unregisters.add(wrappedUnregister)
    this.pluginAttendanceSchedulerUnregistersByPlugin.set(pluginName, unregisters)
    return wrappedUnregister
  }

  // S7-1..S7-4 (RATIFIED attendance-approval-s7 resolver lock, OD-S7-5=d): construct the host
  // binding for the narrow, org-scoped dynamic approval-assignee resolver port plugin-attendance
  // consumes. Exposes the SAME MAX_MANAGER_CHAIN_LEVELS constant the kernel uses (no plugin env
  // re-parse). S7-2 wires `direct_manager` (byte-identical to ApprovalDirectoryOrg §2.1); S7-3 adds
  // `dept_head` (byte-identical to §2.2); S7-4 adds `manager_at_level` (dense chain positional pick,
  // §2.3 B1 — includeManagerChain walk, self-exclusion, no continuous_managers). Directory READ-ONLY.
  private buildApprovalAssigneeResolverPort(): NonNullable<
    import('./types/plugin').PluginServices['approvalAssigneeResolver']
  > {
    return {
      maxManagerChainLevels: MAX_MANAGER_CHAIN_LEVELS,
      implementedKinds: ['direct_manager', 'dept_head', 'manager_at_level'],
      resolve: async (orgId, request) => {
        const kind = typeof request?.kind === 'string' ? request.kind.trim() : ''
        if (kind !== 'direct_manager' && kind !== 'dept_head' && kind !== 'manager_at_level') {
          return { status: 'unimplemented' as const }
        }

        const normalizedOrgId = typeof orgId === 'string' ? orgId.trim() : ''
        const requesterUserId =
          typeof request?.requesterUserId === 'string' ? request.requesterUserId.trim() : ''
        if (!normalizedOrgId || !requesterUserId) {
          return { status: 'unresolved' as const, reason: 'missing_org_or_requester' }
        }

        // CREATE-TIME freeze only (§3.3/§3.4). Always directory-resolve with the attendance org anchor;
        // never trust a caller-supplied snapshot for live re-resolution (step-advance must not call this).
        // QueryFn is unconstrained (Row not bound to QueryResultRow); adapt pg's typed query.
        const queryFn = <Row>(text: string, params?: unknown[]): Promise<{ rows: Row[] }> =>
          pgQuery(text, params).then((r) => ({ rows: r.rows as Row[] }))

        // manager_at_level needs the dense manager chain (includeManagerChain); other kinds do not.
        const relations = await resolveApprovalRequesterOrgRelations(requesterUserId, queryFn, {
          orgId: normalizedOrgId,
          includeManagerChain: kind === 'manager_at_level',
        })

        // S7-2 direct_manager — preserved byte-for-byte (reads only managerId).
        if (kind === 'direct_manager') {
          const managerId =
            typeof relations.managerId === 'string' && relations.managerId.trim().length > 0
              ? relations.managerId.trim()
              : null
          // Self-exclusion at the resolver (§2.1): a manager that resolves to the requester is treated
          // as unresolved — never written as a self-assignment.
          if (!managerId || managerId === requesterUserId) {
            return {
              status: 'unresolved' as const,
              reason: managerId === requesterUserId ? 'self_manager' : 'no_manager_linked',
            }
          }
          return {
            status: 'resolved' as const,
            assignees: [{ assignmentType: 'user' as const, assigneeId: managerId }],
          }
        }

        // S7-3 dept_head — same org-anchored relations call; read ONLY deptHeadId (§2.2).
        if (kind === 'dept_head') {
          const deptHeadId =
            typeof relations.deptHeadId === 'string' && relations.deptHeadId.trim().length > 0
              ? relations.deptHeadId.trim()
              : null
          // Self-exclusion at the resolver (§2.2): a dept head that resolves to the requester is treated
          // as unresolved — never written as a self-assignment.
          if (!deptHeadId || deptHeadId === requesterUserId) {
            return {
              status: 'unresolved' as const,
              reason: deptHeadId === requesterUserId ? 'self_dept_head' : 'no_dept_head_linked',
            }
          }
          return {
            status: 'resolved' as const,
            assignees: [{ assignmentType: 'user' as const, assigneeId: deptHeadId }],
          }
        }

        // S7-4 manager_at_level — dense chain from includeManagerChain walk (§2.3 B1).
        // CREATE-TIME freeze (no level): return the FULL dense chain as ordered assignees so the
        // plugin freezes requesterSnapshot.managerChainIds once; step-advance never re-calls this.
        // With integer level: single positional pick chain[level-1] (1 = direct manager).
        // Self-exclusion / unlinked walk-through / cycle / maxLevels are owned by ApprovalDirectoryOrg.
        const rawChain = Array.isArray(relations.managerChainIds) ? relations.managerChainIds : []
        const chain = rawChain
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter((id) => id.length > 0 && id !== requesterUserId)

        const level = request?.level
        if (typeof level === 'number' && Number.isInteger(level) && level >= 1) {
          const managerId = chain[level - 1] ?? null
          if (!managerId) {
            return {
              status: 'unresolved' as const,
              reason: chain.length === 0 ? 'no_manager_chain' : 'chain_shorter_than_level',
            }
          }
          return {
            status: 'resolved' as const,
            assignees: [{ assignmentType: 'user' as const, assigneeId: managerId }],
          }
        }

        // Freeze path (no level): empty chain ⇒ unresolved; else ordered assignees = dense chain.
        if (chain.length === 0) {
          return { status: 'unresolved' as const, reason: 'no_manager_chain' }
        }
        return {
          status: 'resolved' as const,
          assignees: chain.map((assigneeId) => ({ assignmentType: 'user' as const, assigneeId })),
        }
      },
    }
  }

  private registerPluginWorkdayCalendarProvider(pluginName: string, provider: WorkdayCalendarPort): (() => void) {
    getWorkdayCalendarRegistry().register(provider)
    this.workdayCalendarProviderOwner = pluginName
    this.logger.info(`WorkdayCalendarPort provider bound by plugin: ${pluginName}`)
    return () => {
      if (this.workdayCalendarProviderOwner === pluginName) {
        getWorkdayCalendarRegistry().unregister()
        this.workdayCalendarProviderOwner = null
      }
    }
  }

  private cleanupPluginRuntimeRegistrations(pluginName: string): void {
    this.removePluginRoutes(pluginName)

    // T3-2: unbind this plugin's working-day calendar provider so the SLA path fails open again.
    if (this.workdayCalendarProviderOwner === pluginName) {
      getWorkdayCalendarRegistry().unregister()
      this.workdayCalendarProviderOwner = null
    }
    // R-69 1b-ii: unbind this plugin's IntegrationRunPort (owner-scoped: a non-owner is a no-op) so the
    // run_integration_job action fails closed again instead of calling into an unloaded plugin.
    if (unregisterIntegrationRunPortOwnedBy(pluginName)) {
      this.logger.info(`IntegrationRunPort unbound (plugin ${pluginName})`)
    }
    if (unregisterConnectionCallPortOwnedBy(pluginName)) {
      this.logger.info(`ConnectionCallPort unbound (plugin ${pluginName})`)
    }

    const namespaces = this.pluginCommunicationNamespacesByPlugin.get(pluginName)
    if (namespaces) {
      for (const namespace of Array.from(namespaces)) {
        this.unregisterPluginCommunicationNamespace(pluginName, namespace)
      }
    }

    const unregisters = this.pluginAttendanceSchedulerUnregistersByPlugin.get(pluginName)
    if (unregisters) {
      for (const unregister of Array.from(unregisters)) {
        unregister()
      }
      this.pluginAttendanceSchedulerUnregistersByPlugin.delete(pluginName)
    }
  }

  /**
   * 配置中间件
   */
  private setupMiddleware(): void {
    // Correlation-id must wrap every downstream middleware so AsyncLocalStorage
    // is populated before CORS, request logging, auth, and route handlers run.
    this.app.use(correlationIdMiddleware)

    // CORS
    // `exposedHeaders` is an EXPLICIT list, so a header a cross-origin browser client must be able
    // to read has to be named here. `X-Method-Overridden` is the receipt the DELETE method-override
    // stamps on a rewritten request (middleware/method-override.ts); without it a client cannot tell
    // "the server honoured my override" from "a hop stripped the header and a same-path POST twin
    // ran instead". Same-origin fetches could read it regardless; cross-origin ones cannot.
    this.app.use(cors({
      exposedHeaders: ['X-Correlation-ID', 'X-Method-Overridden', 'Retry-After', 'X-Request-ID', 'X-Stock-Prep-Board-Assistant', YIDA_SETTING_REASON_HEADER, 'X-Stock-Prep-Export-Row-Count', 'Content-Disposition'],
    }))

    // Once the stop has begun, a request that arrives on a connection kept open is answered 503
    // SERVER_STOPPING and its connection is closed; requests admitted before go on. After CORS, so a
    // cross-origin page can read the answer.
    this.app.use((request, response, next) => this.clientConnectionShutdown.fence(request, response, next))

    // MO-A2b / X.8 E1: once the multi-organization latch is down and this process is not in strict mode, every business
    // API path is answered 503 MULTI_ORG_LATCHED (health, session and platform-organization endpoints excepted).
    this.app.use(multiOrgFenceMiddleware(this.multiOrgFence))

    // API responses should always opt out of MIME sniffing, including early 4xx replies.
    this.app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      next()
    })

    // 请求上下文（requestId + trace bridge）
    // The client-supplied `x-request-id` is validated before it is logged or echoed; the id is
    // returned as `X-Request-ID` on every response so the web client can tell this server's error
    // pages from a gateway-rewritten one (middleware/request-id.ts, #6867).
    this.app.use((req, res, next) => {
      if (isYidaOwnerHttpObservationPath(req.path)) {
        setLogContext({ requestId: req.correlationId ?? crypto.randomUUID() })
        return next()
      }
      const requestId = applyRequestId(req, res, resolveRequestId(req.headers['x-request-id']))
      setLogContext({ requestId })
      next()
    })

    // Attendance import endpoints accept large `csvText` payloads for bulk runs.
    // Keep global JSON limits low, and only relax them for the import prefix.
    const attendanceImportJsonLimit = String(process.env.ATTENDANCE_IMPORT_JSON_LIMIT || '').trim() || '50mb'
    this.app.use('/api/attendance/import', (req: Request, res: Response, next: NextFunction) => {
      if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
      const hasAuth = Boolean(req.headers.authorization) || Boolean(req.headers.cookie)
      if (!hasAuth) {
        res.status(401).json({ success: false, error: 'Missing authentication' })
        return
      }
      next()
    })
    this.app.use('/api/attendance/import', express.json({ limit: attendanceImportJsonLimit }))

    // T1-2 inbound automation webhooks need the exact raw JSON bytes for HMAC verification and a
    // narrower body limit than the general API. Parse this prefix before the global JSON parser.
    this.app.use('/api/multitable/automation/webhooks', automationWebhookJsonParser)

    // `/refs` has a 64 KB contract. This exact-path parser MUST run before the global 10 MB parser;
    // mounting it only in the late attachment router is ineffective once `req.body` already exists.
    // Flag OFF remains a byte-for-byte no-op: no parser and therefore no attachment-specific refusal.
    if (isApprovalAttachmentsEnabled()) {
      this.app.post('/api/approval/attachments/refs', approvalAttachmentRefsJsonParser)
    }

    // E-learning V0.1 public media playback. Token-auth GET; factory null is a
    // no-op (no route, no DB query). Mount BEFORE the authenticated pilot, the
    // global JSON parsers, request metrics/logger, and global JWT. The store is
    // lazy: getBootedElearningMediaRangeStore is the exact successfully booted
    // range store, or null until boot succeeds.
    const elearningMediaPlaybackRouter = isElearningWatchSurfaceEnabled(process.env)
      ? createElearningMediaPlaybackRouter({
          db: poolManager.get(),
          getStore: getBootedElearningMediaRangeStore,
        })
      : null
    if (elearningMediaPlaybackRouter) {
      this.app.use(elearningMediaPlaybackRouter)
    }

    // Installation writes follow the same master switch as the business routes below: while
    // ELEARNING_ENABLED is off every method on this path answers 404 feature_disabled after
    // authentication and touches no table (routes/elearning-app-installation.ts).
    this.app.use(createElearningAppInstallationRouter({
      getDb: () => poolManager.get(),
      featureGate: requireElearningEnabled(),
    }))
    if (process.env.ELEARNING_ENABLED === 'true') {
      this.app.use('/api/elearning', authenticateElearningApp,
        requireElearningAppInstallation({ getDb: () => poolManager.get() }))
    }

    // E-learning V0.1 named-pilot HTTP surface. Flag OFF is a no-op (factory
    // returns null). Mount BEFORE the global 10 MB JSON parser so the router-local
    // 16 KiB limit stays effective. poolManager.get() is the DB handle only —
    // no startup query. Do not remount from start().
    const elearningPilotRuntime = (
      isElearningContentSurfaceEnabled(process.env)
      || isElearningCreditSurfaceEnabled(process.env)
      || isElearningAnalyticsSurfaceEnabled(process.env)
      || isElearningPracticeSurfaceEnabled(process.env)
    )
      ? createElearningPilotRuntime({ db: poolManager.get() })
      : null
    if (elearningPilotRuntime) {
      this.app.use(elearningPilotRuntime.router)
    }

    // Body parsing
    // Private owner responses, including parser/JWT refusals, must not be cached.
    this.app.use(YIDA_OWNER_HTTP_PREFIX, yidaOwnerNoStoreMiddleware, yidaOwnerJsonOnlyMiddleware,
      express.json({ limit: '2mb', strict: true }))
    // Enterprise profile responses too (routes/org-profile.ts).
    this.app.use(ORG_PROFILE_HTTP_PREFIXES, orgProfileNoStoreMiddleware)
    this.app.use(express.json({ limit: '10mb' }))
    this.app.use(express.urlencoded({ extended: true }))
    this.app.use('/api/auth/me/locale', accountLocaleBodyError)

    // 指标端点与请求指标（尽早注册）
    installMetrics(this.app)
    this.app.use(requestMetricsMiddleware)

    // Production safety guards
    if (process.env.NODE_ENV === 'production') {
      if (process.env.ALLOW_UNSAFE_ADMIN === 'true') {
        this.logger.error('FATAL: ALLOW_UNSAFE_ADMIN set to true in production')
        process.exit(1)
      }
      if (process.env.ENABLE_FALLBACK_TEST === 'true') {
        this.logger.warn('WARNING: ENABLE_FALLBACK_TEST should be false in production')
      }
    }

    // 请求日志。UNCHANGED BY THE METHOD-OVERRIDE WORK, ON PURPOSE — two other suites own this
    // middleware, its literal AND its shape, and both fail closed:
    //   - tests/unit/elearning-media-playback-runtime.test.ts locates the request logger by searching
    //     index.ts for the exact template below and orders the whole pipeline around it. Interpolating
    //     an override marker into it turned that search into -1 and made `test (18.x)/(20.x)` red.
    //   - tests/unit/attendance-w6-group-effective-policy-authorization.test.ts partitions every `this`
    //     use of this assembly scope against a FROZEN key census keyed by ancestor KIND. Wrapping the
    //     logger call in a branch, or adding a second `this.logger` call here, produces keys nobody
    //     enumerated, lands in its UNKNOWN bucket and reds it.
    // So the override CLAIM is logged where the decision is actually made and where it can also record
    // whether the claim was HONOURED — middleware/method-override.ts — instead of here.
    this.app.use((req, res, next) => {
      this.logger.info(`${req.method} ${req.path}`)
      next()
    })

    // 全局 JWT 保护 `/api/**`（白名单在中间件内判定）
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      if (isReadOnlyAuthorizationRequest(req.method, req.path)) return readOnlyAuthorizationJwtAuth(req, res, next)
      if (isWhitelisted(req.path)) return next()
      if (isPublicFormAuthBypass(req)) return optionalJwtAuthMiddleware(req, res, next)
      // OAPI-1/2a: let an `mst_` API token reach the per-route apiTokenAuth + requireScope guards on the
      // method-bound allowlist (read GETs ∪ the 4 OAPI-2a write routes), fail-closed. An `mst_` bearer on
      // any non-allowlisted (method, path) falls through to jwtAuthMiddleware → 401, so a token can never
      // reach a write/side-effecting route outside the allowlist (kept in lockstep with the mounted guards).
      if (isOapiAllowlistRequest(req.method, req.path, req.headers.authorization)) return next()
      // API paths default INTO the session gate. `isApiPath` is the shared policy predicate
      // (auth/api-path-policy.ts) that every layer asking this question uses, so the gate and the
      // downstream audit/allowlist/limiter surfaces cannot disagree about what counts as API traffic.
      if (isApiPath(req.path)) return jwtAuthMiddleware(req, res, next)
      return next()
    })

    // Post-auth enrichment: correlation ALS starts before auth so preflights
    // are covered; once auth runs, attach user/tenant for downstream logs.
    this.app.use(correlationContextEnrichmentMiddleware)

    this.app.use((req: Request, _res: Response, next: NextFunction) => {
      // Strict mode seeds the tenant context from the verified claim alone (MO-S1).
      const claim = isRequestStrict(req) ? actingOrgOf(req) : req.user?.tenantId
      const tenantId = typeof claim === 'string' && claim.trim().length > 0 ? claim.trim() : undefined
      if (!tenantId) {
        return next()
      }
      tenantContext.runAsync(tenantId, async () => {
        next()
      }).catch(next)
    })

    // Attendance production guards (audit + security). Must run after auth so req.user is available.
    this.app.use(attendanceAuditMiddleware())
    this.app.use(attendanceSecurityMiddleware())

    // DELETE method-override (POST + X-HTTP-Method-Override: DELETE -> DELETE).
    //
    // POSITION IS LOAD-BEARING, and it is pinned by tests/unit/method-override.test.ts:
    //   - AFTER the global JWT gate above, so an unauthenticated override is just an unauthenticated
    //     request (401, handler never runs). The middleware ALSO re-checks `req.user` itself, because
    //     the gate lets whitelisted paths and the OAPI `mst_` method-bound allowlist through WITHOUT
    //     setting `req.user`, and neither may be turned into a DELETE by a header.
    //   - AFTER `attendanceSecurityMiddleware()`, so the rewrite cannot be used to dodge a
    //     method-keyed guard. `pickLimiter` (middleware/attendance-production.ts) selects the import
    //     prepare/preview/upload/commit buckets on `req.method === 'POST'`; rewriting to DELETE before
    //     it ran would have made `POST /api/attendance/import/commit` + override consume NO limiter
    //     token while the 50 MB import JSON parser still ran. The attendance audit record likewise
    //     keeps the verb that actually arrived on the wire, and carries `meta.request.methodOverride`
    //     so a tunnelled delete is still findable as a delete.
    // WHO READS `req.method` IN THIS WINDOW — stated exactly, because "nothing does" was false:
    // `attendanceAuditMiddleware` and `attendanceSecurityMiddleware` BOTH do, deliberately (the
    // limiter is the whole reason for this mount position). Their reads are allow-listed line by
    // line in the spec, so a NEW verb-keyed read there is caught rather than silently permitted.
    // Nothing ELSE does: `correlationContextEnrichmentMiddleware` keys on user/tenant only and the
    // tenant ALS wrapper keys on `req.user.tenantId` (both asserted in the spec). Any future
    // method-keyed guard must be mounted ABOVE this line.
    this.app.use(methodOverrideMiddleware)

    // MO-S1 (I-06): strict mode only — a session request acts in one organization, which is active, or is refused.
    // Below the override on purpose: its exceptions are by method and path, and it must judge the verb the router
    // will dispatch, so a rewritten request can only lose an exception. No route sits between the gate and here.
    this.app.use(strictSessionOrgMiddleware())
    this.app.use(strictModeSurfaceGate)

    // 健康检查
    const healthHandler = (req: Request, res: Response) => {
      const endTimer = (res as unknown as Record<string, unknown>).__metricsTimer as ((opts: { route: string; method: string }) => (statusCode: number) => void) | undefined
      try {
        const stats = getPoolStats()
        // 尽量不破坏现有字段，同时补充插件摘要，便于快速可见
        let pluginsSummary: Record<string, unknown> | undefined = undefined
        try {
          // 与 /api/plugins 的 summary 保持一致结构
          pluginsSummary = (this.pluginLoader as unknown as Record<string, () => Record<string, unknown>>).getSummary?.()
        } catch { /* ignore plugin summary errors */ }
        res.json({
          status: 'ok',
          ok: true,
          success: true,
          timestamp: new Date().toISOString(),
          plugins: this.pluginLoader.getPlugins().size,
          pluginsSummary: pluginsSummary || undefined,
          dbPool: stats || undefined,
          build: getBuildInfo(),
        })
        endTimer?.({ route: '/health', method: 'GET' })(200)
      } catch (err) {
        endTimer?.({ route: '/health', method: 'GET' })(500)
        throw err
      }
    }
    this.app.get('/health', healthHandler)
    this.app.get('/api/health', healthHandler)
    // DELETE transport probe (authenticated by the global gate above; see routes/method-probe.ts).
    this.app.use(methodProbeRouter())

    // Keep session and organization checks ahead of commercial entitlements.
    // Covers both core and plugin routes, including the PLM federation aliases.
    this.app.use(commercialLicenseRouter())

    // 路由：认证（登录/注册/token管理）
    this.app.use('/api/auth', authRouter)
    // Security action verification; mounted only when SECURITY_ACTION_PROOF_ENABLED is exactly 'true'.
    // The error handler answers a failure raised before the route handler, on this prefix and under
    // the route's own contract, only for a request with a session context; any other is passed on.
    const securityActionRoutes = securityActionsRouter()
    if (securityActionRoutes) {
      this.app.use('/api/auth/security-actions', securityActionRoutes)
      this.app.use('/api/auth/security-actions', securityActionParseErrorHandler)
    }

    // 路由：审批填单草稿（P3-3，服务端存储）— registered BEFORE approvalsRouter() below: its list
    // endpoint is `GET /api/approvals/form-drafts` (a single literal path segment), which would
    // otherwise be SHADOWED by approvalsRouter's own generic `GET /api/approvals/:id` (Express
    // matches routers in `app.use()` registration order, and `:id` matches the literal
    // 'form-drafts' just as readily as a real approval id) — the same reasoning approvals.ts's own
    // 'directory' / 'record-link-options' sub-routes document for why THEY must precede `:id`
    // within that file. The `/api/approvals/form-drafts/:templateId` item routes have an extra path
    // segment and never collided, but ordering this whole router first is simpler than special-
    // casing just the list route, and cannot regress anything registered after it.
    this.app.use(approvalFormDraftsRouter())
    // 路由：审批（示例）
    this.app.use(approvalsRouter({
      injector: this.injector,
      afterSalesApprovalBridgeService: this.afterSalesApprovalBridgeService,
    }))
    // 路由：待办中心（todo-center-design-lock §3/§4）。任务来源随任务路由一起注册。
    pendingSourceRegistry.register(approvalPendingSource)
    pendingSourceRegistry.register(handlerPendingSource)
    this.app.use(todoRouter())
    const taskRoutes = tasksRouter()
    if (taskRoutes) {
      this.app.use(taskRoutes)
      pendingSourceRegistry.register(taskPendingSource)
    }
    // The tasks dispatched from a multitable record (GET /api/multitable/sheets/:sheetId/records/
    // :recordId/tasks), mounted only with the task routes. See routes/multitable-record-tasks.ts.
    const recordTaskRoutes = createMultitableRecordTaskRoutes()
    if (taskRoutes && recordTaskRoutes) this.app.use('/api/multitable', recordTaskRoutes)
    // 路由：审计日志（管理员）
    this.app.use(auditLogsRouter())
    // 路由：审批历史（从审计表衍生）
    this.app.use(approvalHistoryRouter({ injector: this.injector }))
    // 路由：审批 SLA / 耗时指标（Wave 2 WP5）
    this.app.use(approvalMetricsRouter())
    // 路由：审批评论（Lock-10 S2）
    this.app.use(approvalCommentsRouter())
    // 路由：角色/权限/表/文件/表权限（占位）
    this.app.use(rolesRouter())
    this.app.use(permissionsRouter())
    this.app.use('/api/attendance-admin/roster', attendanceRosterRouter())
    this.app.use(attendanceAdminRouter())
    this.app.use(filesRouter())
    this.app.use(spreadsheetsRouter(this.injector))
    this.app.use(spreadsheetPermissionsRouter())
    this.app.use(commentsRouter(this.injector))
    // 路由：看板（Kanban MVP API）
    this.app.use('/api/kanban', kanbanRouter())
    // 路由：快照（Snapshot MVP）
    this.app.use(snapshotsRouter())

    // 路由：变更管理 (Sprint 3)
    this.app.use('/api', changeManagementRouter)

    // 路由：工作流引擎 (V2 BPMN)
    this.app.use('/api/workflow', workflowRouter)
    // 路由：工作流设计器 (V2 Visual Designer)
    this.app.use('/api/workflow-designer', workflowDesignerRouter)
    const plmEnabled = isPlmEnabled(process.env.PRODUCT_MODE, process.env.ENABLE_PLM)
    if (plmEnabled) {
      this.app.use(plmWorkbenchRouter)
      this.app.use(plmEmbedRouter())
      this.app.use(plmEmbedDiscussionWriteRouter())
      this.app.use(plmEmbedDiscussionReadRouter())
    } else {
      this.app.use('/api/plm-workbench', disabledFeatureHandler('PLM workbench is disabled in this deployment'))
      this.app.use('/api/plm-embed', disabledFeatureHandler('PLM embed is disabled in this deployment'))
      this.app.use('/api/federation/plm', disabledFeatureHandler('PLM federation APIs are disabled in this deployment'))
      this.app.use('/api/federation/import/plm', disabledFeatureHandler('PLM import APIs are disabled in this deployment'))
    }

    // 路由：工作流 Echo/Mock API（用于前端并行开发）
    // 当后端引擎未完全就绪时，返回 echo 响应
    this.app.post('/api/workflow-mock/echo', (req, res) => {
      res.json({
        ok: true,
        echo: req.body,
        timestamp: new Date().toISOString(),
        message: 'Workflow mock endpoint - use for frontend development'
      })
    })
    this.app.get('/api/workflow-mock/status', (_req, res) => {
      res.json({
        ok: true,
        engine: 'mock',
        ready: false,
        message: 'Workflow engine is in development. Use /api/workflow for real endpoints.'
      })
    })

    // 路由：Univer Mock API（用于前端 POC，不依赖数据库；仅非生产环境启用）
    if (process.env.NODE_ENV !== 'production') {
      this.app.use('/api/univer-mock', univerMockRouter())
    }

    // Canonical multitable API used by the frontend and OpenAPI contracts.
    const recoveryArchiveRouterOptions = this.recoveryArchiveApplication.routerOptions
    this.app.use(
      '/api/multitable',
      recoveryArchiveRouterOptions
        ? univerMetaRouter(recoveryArchiveRouterOptions)
        : univerMetaRouter(),
    )
    // Chart / Dashboard CRUD (paths: /sheets/:sheetId/charts, /sheets/:sheetId/dashboards).
    // Mounted separately from univerMetaRouter because it lives in its own
    // module with a dedicated DashboardService.
    this.app.use('/api/multitable', dashboardRouter())
    // Automation test/logs/stats (paths: /sheets/:sheetId/automations/:ruleId/{test,logs,stats}).
    // Uses a lazy resolver because AutomationService is initialized later
    // in the startup sequence than route mounting happens.
    this.app.use('/api/multitable', createAutomationRoutes(() => this.automationService))
    this.app.use(YIDA_OWNER_HTTP_PREFIX, createIntegrationYidaOwnerRouter(this.yidaOwnerRuntime, this.yidaInitializationRuntime,
      this.yidaConnectionTestRuntime, createYidaSheetSourceHostDependencies(), this.yidaReconciliationRuntime,
      // Issue #7066: the saved-connection port (without it the /connections paths and the connectionId bodies stay off even
      // with the switch ON) and the setup-draft port.
      this.yidaSavedConnectionRuntime, this.yidaSetupDraftRuntime, createYidaTargetSettings({
        security: this.pluginRuntimeSecurityService,
        reauthorizeSourceBinding: createYidaSourceBindingReauthorizer(),
        database: { transaction: yidaOwnerTransaction },
        enabled: () => this.yidaOwnerRuntime.multiTargetEnabled(),
        resolveSavedConnection: this.yidaSavedConnectionResolver,
        verifyTargetConnection: (actor, input, options) => this.yidaInitializationRuntime.verifyTargetConnection(actor, input, options),
        hasVerifiedFormRead: (actor, input) => this.yidaConnectionTestRuntime.hasVerifiedFormRead(actor, input, true),
      })))
    this.app.use(YIDA_OWNER_HTTP_PREFIX, yidaOwnerParseErrorHandler)
    // AI routes — internal/not-in-OpenAPI, per-route guards; platform JWT
    // comes from the global /api/** middleware above:
    //   A1 readiness (GET /ai/readiness, admin-only) +
    //   A2 shortcut (POST /sheets/:sheetId/ai/shortcut/{preview,run}, record RBAC).
    // See routes/multitable-ai.ts header.
    // B-4: inject a real in-process queue so the async bulk-fill job's generate phase
    // runs the worker (runJob) out-of-band via `enqueue`. WITHOUT it, a large bulk-fill
    // creates a job + returns a jobId but the worker never executes in production.
    this.app.use('/api/multitable', createMultitableAiRoutes({ queue: new QueueServiceImpl() }))
    // B1-a1 button field run endpoint. See routes/multitable-button.ts header.
    this.app.use('/api/multitable', createMultitableButtonRoutes())
    // Record-level submit-for-approval (multitable x approval phase 2):
    //   POST/GET /sheets/:sheetId/records/:recordId/approvals. See routes/multitable-record-approvals.ts.
    this.app.use('/api/multitable', createMultitableRecordApprovalRoutes())
    this.app.use('/api/multitable', createMultitableBatchPushRoutes())
    // 「复制数据表（含数据）」S1 (design-lock ADR docs/development/multitable-copy-sheet-with-data-adr-20260926.md):
    //   POST /sheets/:sheetId/copy + /copy/dry-run — session auth only (CS-1). See routes/multitable-copy-sheet.ts.
    this.app.use('/api/multitable', createMultitableCopySheetRoutes())
    this.app.use(apiTokensRouter())
    // Keep the legacy dev alias while existing tools/worktrees still reference it.
    if (process.env.NODE_ENV !== 'production') {
      this.app.use(
        '/api/univer-meta',
        recoveryArchiveRouterOptions
          ? univerMetaRouter(recoveryArchiveRouterOptions)
          : univerMetaRouter(),
      )
    }

    // 路由：事件总线
    this.app.use(eventsRouter())

    // 路由：外部数据源管理 (V2)
    this.app.use(dataSourcesRouter())

    // 路由：联邦系统（PLM/Athena 等）
    this.app.use(federationRouter(this.injector))

    // 路由：内部调试端点 (dev/staging only)
    this.app.use('/internal', internalRouter)
    // 路由：降级测试端点 (dev only)
    // 使用静态导入，避免在某些运行环境中 transpile 为顶层 await 导致语法错误
    // 动态导入（无需使用 await，避免编译为顶层 await）
    try {
      import('./routes/fallback-test')
        .then(m => {
          if (m?.default) this.app.use('/internal/test', m.default)
        })
        .catch(() => { /* fallback-test route not available */ })
    } catch { /* dynamic import error */ }

    // 路由：缓存测试端点 (dev only)
    this.app.use('/api/cache-test', cacheTestRouter)

    // 路由：模拟错误 (用于观测 HTTP 成功率下降 & Burn Rate 测试，仅在非生产且允许不安全 admin 时暴露)
    if (process.env.ALLOW_UNSAFE_ADMIN === 'true') {
      this.app.get('/api/sim-error', (req, res) => {
        const endTimer = (res as unknown as Record<string, unknown>).__metricsTimer as ((opts: { route: string; method: string }) => (statusCode: number) => void) | undefined
        endTimer?.({ route: '/api/sim-error', method: 'GET' })(500)
        res.status(500).json({ ok: false, error: { code: 'SIMULATED_ERROR', message: 'Simulated failure' } })
      })
    }

    // 路由：视图管理 (V2 Unified)
    this.app.use('/api/views', viewsRouter())

    // 路由：管理员端点 (带 SafetyGuard 保护)
    this.app.use('/api/admin', initAdminRoutes({
      pluginLoader: this.pluginLoader,
      pluginStatus: this.pluginStatus,
      activatePlugin: this.activatePluginByName.bind(this),
      deactivatePlugin: this.deactivatePluginByName.bind(this),
      snapshotService: this.snapshotService,
      getYjsStatus: () => ({
        enabled: process.env.ENABLE_YJS_COLLAB === 'true',
        initialized: !!(this.yjsSyncMetricsSource && this.yjsBridgeMetricsSource && this.yjsSocketMetricsSource),
        sync: this.yjsSyncMetricsSource?.getMetrics() ?? null,
        bridge: this.yjsBridgeMetricsSource?.getMetrics() ?? null,
        socket: this.yjsSocketMetricsSource?.getMetrics() ?? null,
      }),
    }))
    this.app.use(employeeDirectoryRouter())
    this.app.use(adminUsersRouter())
    // MO-A3a: home organization of a user and the single_home switch (platform administrators).
    this.app.use('/api/admin', adminHomeOrgRouter())
    this.app.use(adminRoleMembersRouter())
    // Enterprise profile: the caller's own organizations (read) and the session organization (administrator edit).
    this.app.use(orgProfileRouter())
    // Transfer MVP T1 — mounted BEFORE the broader /api/admin/directory router so the more
    // specific path wins outright; same `ensurePlatformAdmin` RBAC gate.
    this.app.use('/api/admin/directory/org-transfers', adminDirectoryOrgTransfersRouter())
    const directoryOptions = { pluginStatus: this.pluginStatus }
    this.app.use('/api/admin/directory', adminDirectoryRouter(directoryOptions))
    // MO-A2b: organization lifecycle and registry close (platform administrators; ensurePlatformAdmin in each handler).
    this.app.use('/api/admin/orgs', adminOrgsRouter())
    // Approvals without an organization (platform administrators, read only).
    this.app.use('/api/admin/approvals', adminApprovalsRouter())
    // Canonical Org MVP B2 (local departments/accounts/memberships CRUD) — mounted alongside
    // adminDirectoryRouter under the same base path, sharing its `ensurePlatformAdmin` RBAC gate.
    this.app.use('/api/admin/directory/local', adminDirectoryLocalRouter())
    this.app.use('/api/admin/directory/department-bindings', adminDirectoryDepartmentBindingsRouter())
    this.app.use('/api/admin/directory/routing-policy', adminDirectoryRoutingPolicyRouter())
    this.app.use('/api/admin/directory/integration-capabilities', adminDirectoryCapabilitiesRouter())
    // Realtime admission diagnostics: reason codes and counters, administrator only. The public
    // health endpoint is not involved and keeps its status and fields.
    this.app.use('/api/admin/realtime', adminRealtimeDiagnosticsRouter())
    // Commercial offline license diagnostics: read-only entitlement and validity summary, administrator only.
    this.app.use('/api/admin/license', adminCommercialLicenseRouter())
    this.app.use('/api/admin/directory', adminNotificationVerificationsRouter())
    // User notification endpoints and preferences: the caller's own rows; answers 404 while the switch is off.
    this.app.use(meNotificationEndpointsRouter())
    this.app.use(meNotificationTestSendRouter())
    this.app.use(meNotificationPreferencesRouter())

    // Canary routing (behind ENABLE_CANARY_ROUTING feature flag)
    const canaryEnabled = process.env.ENABLE_CANARY_ROUTING === 'true'
    const canaryRouter = new CanaryRouter(canaryEnabled)
    this.app.use('/api/admin/canary', canaryRoutes(canaryRouter))

    if (canaryEnabled) {
      const canaryInterceptor = createCanaryInterceptor(canaryRouter)
      messageBus.setInterceptor(canaryInterceptor)
    }

    // V2 测试端点
    this.app.get('/api/v2/hello', (req, res) => {
      const endTimer = (res as unknown as Record<string, unknown>).__metricsTimer as ((opts: { route: string; method: string }) => (statusCode: number) => void) | undefined
      try {
        res.json({ ok: true, message: 'Hello from MetaSheet V2!', version: '2.0.0-alpha.1' })
        endTimer?.({ route: '/api/v2/hello', method: 'GET' })(200)
      } catch (err) {
        endTimer?.({ route: '/api/v2/hello', method: 'GET' })(500)
        throw err
      }
    })

    this.app.get('/api/v2/rpc-test', async (req, res) => {
      const endTimer = (res as unknown as Record<string, unknown>).__metricsTimer as ((opts: { route: string; method: string }) => (statusCode: number) => void) | undefined
      try {
        // 测试 RPC 功能
        const testTopic = 'test.rpc'
        const testPayload = { message: 'ping' }

        // 创建测试 RPC handler
        messageBus.createRpcHandler(testTopic, async (payload: { message: string }) => {
          return { ok: true, echo: payload, timestamp: Date.now() }
        })

        // 发送 RPC 请求
        const result = await messageBus.request(testTopic, testPayload, 1000)
        res.json({ ok: true, rpcTest: 'passed', result })
        endTimer?.({ route: '/api/v2/rpc-test', method: 'GET' })(200)
      } catch (error: unknown) {
        res.json({ ok: true, rpcTest: 'skipped', reason: error instanceof Error ? error.message : String(error) })
        endTimer?.({ route: '/api/v2/rpc-test', method: 'GET' })(200)
      }
    })

    // 插件信息
    this.app.get('/api/plugins', (req, res) => {
      const endTimer = (res as unknown as Record<string, unknown>).__metricsTimer as ((opts: { route: string; method: string }) => (statusCode: number) => void) | undefined
      try {
        const list = Array.from(this.pluginLoader.getPlugins().values()).map((loaded) => {
          const state = this.pluginStatus.get(loaded.manifest.name)
          return {
            name: loaded.manifest.name,
            version: loaded.manifest.version,
            displayName: loaded.manifest.displayName,
            status: state?.status ?? 'inactive',
            error: state?.error,
            lastAttempt: state?.lastAttempt,
            contributes: loaded.manifest.contributes ?? undefined,
          }
        })
        const summary = (this.pluginLoader as unknown as Record<string, () => Record<string, unknown>>).getSummary?.() || {}
        res.json({ list, summary })
        endTimer?.({ route: '/api/plugins', method: 'GET' })(200)
      } catch (e: unknown) {
        res.json({ list: [], summary: { error: e instanceof Error ? e.message : String(e) } })
        endTimer?.({ route: '/api/plugins', method: 'GET' })(500)
      }
    })

    this.app.use('/api/platform/apps', createPlatformAppsRouter({
      pluginLoader: this.pluginLoader,
      pluginStatus: this.pluginStatus,
      isCatalogFeatureEnabled: resolveElearningCatalogFeature,
    }))

    // Metrics (JSON minimal)
    this.app.get('/internal/metrics', async (_req, res) => {
      const endTimer = (res as unknown as Record<string, unknown>).__metricsTimer as ((opts: { route: string; method: string }) => (statusCode: number) => void) | undefined
      try {
        const { coreMetrics } = await import('./integration/metrics/metrics')
        res.json(coreMetrics.get())
        endTimer?.({ route: '/internal/metrics', method: 'GET' })(200)
      } catch (err) {
        endTimer?.({ route: '/internal/metrics', method: 'GET' })(500)
        throw err
      }
    })

    // Note: /metrics/prom endpoint is registered by installMetrics() in setupMiddleware()
  }

  private installGlobalErrorHandler(): void {
    // Global error handler — emits `correlationId` in the response body so API
    // clients can reference the request when filing bug reports. It must be
    // registered after all routes/plugin routes; Express only dispatches errors
    // to handlers that appear later in the middleware stack.
    this.app.use(correlationErrorHandler(this.logger))
  }

  /**
   * 初始化缓存 (Phase 1)
   *
   * Phase 1: Always use NullCache for observability
   * Phase 3: Will register RedisCache here based on feature flag
   */
  private initializeCache(): void {
    // Phase 1: NullCache is already default in CacheRegistry
    const enabled = process.env.FEATURE_CACHE === 'true'
    this.logger.info(`Cache: ${enabled ? 'observing' : 'disabled'} (impl: ${cacheRegistry.getStatus().implName})`)

    // Phase 3: Plugin will register RedisCache when FEATURE_CACHE_REDIS=true
  }

  private async handleAfterSalesApprovalDecisionCallback(
    approval: import('./services/AfterSalesApprovalBridgeService').AfterSalesApprovalSummary,
    decision: {
      action: 'approve' | 'reject'
      actorId: string
      actorName?: string
      comment?: string
    },
  ): Promise<void> {
    const api = this.pluginApis.get('after-sales')
    const handler = api?.handleRefundApprovalDecisionCallback
    if (typeof handler !== 'function') {
      this.logger.warn('after-sales approval callback skipped: plugin callback not registered')
      return
    }

    try {
      // Plugin callback receives the narrow AfterSalesApprovalSummary only (no formSnapshot /
      // formSchema / record-link ids). Normal HTTP action DTOs stay UnifiedApprovalDTO.
      await handler({
        approval,
        projectId: approval.subject?.projectId,
        ticketId: approval.subject?.ticketId,
        decision: approval.status === 'approved' ? 'approved' : 'rejected',
        actorId: decision.actorId,
        actorName: decision.actorName,
        comment: decision.comment,
      })
    } catch (error) {
      this.logger.error('after-sales approval callback failed', error as Error)
    }
  }

  private registerInternalPluginApis(): void {
    this.pluginApis.set('after-sales-approval-bridge', {
      submitRefundApproval: async (command: unknown) =>
        this.afterSalesApprovalBridgeService.submitRefundApproval(
          command as import('./services/AfterSalesApprovalBridgeService').AfterSalesRefundApprovalCommand,
        ),
      getRefundApproval: async (input: unknown) =>
        this.afterSalesApprovalBridgeService.getRefundApproval(
          input as import('./services/AfterSalesApprovalBridgeService').AfterSalesRefundApprovalQueryInput,
        ),
      submitRefundApprovalDecision: async (input: unknown) =>
        this.afterSalesApprovalBridgeService.submitRefundApprovalDecision(
          input as import('./services/AfterSalesApprovalBridgeService').AfterSalesRefundApprovalDecisionInput,
        ),
    })
  }

  private createPluginContext(loaded: LoadedPlugin): PluginContext {
    const coreApi = this.injector.get(ICoreAPI)
    const manifest = loaded.manifest
    const pluginName = manifest.name
    const pluginHttpApi = coreApi.http
      ? {
          ...coreApi.http,
          addRoute: (method: string, path: string, handler: RequestHandler) => {
            this.registerPluginRoute(pluginName, method, path, handler)
          },
          removeRoute: (path: string) => {
            this.removePluginRoutes(pluginName, path)
          },
        }
      : coreApi.http
    const pluginBaseCoreApi = {
      ...coreApi,
      http: pluginHttpApi,
    }
    const pluginCoreApi = coreApi.multitable
      ? {
          ...pluginBaseCoreApi,
          multitable: createPluginScopedMultitableApi(coreApi.multitable, manifest.name, {
            // P0-S S3: `overwriteMode` MUST stay in this destructure. It is the per-call
            // destructive-reconcile opt-in, and this hook is the shipped host path for every
            // plugin ensureObject — dropping it here would silently re-arm the fail-closed
            // default for callers that legitimately own the columns they re-derive.
            // S3: `systemKind` MUST stay in it too — the overview stamp the scope gate admitted; dropping
            // it here would provision the overview as an ordinary, writable, deletable sheet.
            ensureObjectInScope: async ({ pluginName, projectId, baseId, descriptor, overwriteMode, systemKind }) => {
              return poolManager.get().transaction(async ({ query }) => {
                const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                  const result = await query(sql, params)
                  return {
                    rows: Array.isArray((result as { rows?: unknown[] }).rows)
                      ? (result as { rows: unknown[] }).rows
                      : [],
                    rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                      ? (result as { rowCount: number }).rowCount
                      : undefined,
                  }
                }
                await assertPluginOwnsObject(txQuery, {
                  pluginName,
                  projectId,
                  objectId: descriptor.id,
                })
                const result = await ensureMultitableObject({
                  query: txQuery,
                  projectId,
                  baseId,
                  descriptor,
                  overwriteMode,
                  systemKind,
                })
                await claimPluginObjectScope(txQuery, {
                  pluginName,
                  projectId,
                  objectId: descriptor.id,
                  sheetId: result.sheet.id,
                })
                return result
              })
            },
            assertObjectScope: async ({ projectId, objectId, pluginName }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await poolManager.get().query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                    ? (result as { rowCount: number }).rowCount
                    : undefined,
                }
              }
              const ownsObject = await assertPluginOwnsObject(txQuery, {
                pluginName,
                projectId,
                objectId,
              })
              if (!ownsObject) {
                throw new MultitableObjectScopeError(pluginName, projectId, objectId, 'unclaimed')
              }
            },
            claimObjectScope: async ({ projectId, objectId, sheetId, pluginName }) => {
              await poolManager.get().transaction(async ({ query }) => {
                const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                  const result = await query(sql, params)
                  return {
                    rows: Array.isArray((result as { rows?: unknown[] }).rows)
                      ? (result as { rows: unknown[] }).rows
                      : [],
                    rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                      ? (result as { rowCount: number }).rowCount
                      : undefined,
                  }
                }
                await claimPluginObjectScope(txQuery, {
                  pluginName,
                  projectId,
                  objectId,
                  sheetId,
                })
              })
            },
            // G1 (R-35): the STRICT ownership assertion the project-sheet grant port runs. Unlike
            // `assertSheetScope` below it has NO `observe` tolerance: a grant is an authorization
            // write, and a sheet nobody has claimed must never admit one in any deployment mode.
            // `assertPluginOwnsSheet` already throws on a DIFFERENT owner; the unregistered case is
            // turned into the same refusal here.
            assertSheetOwnedByPlugin: async ({ sheetId, pluginName }) => {
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await poolManager.get().query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                    ? (result as { rowCount: number }).rowCount
                    : undefined,
                }
              }
              const ownsSheet = await assertPluginOwnsSheet(txQuery, { pluginName, sheetId })
              if (!ownsSheet) {
                throw new MultitableSheetScopeError(pluginName, sheetId, 'unregistered')
              }
            },
            // S3 fix round 2 (F3; register R-37): the host's stamp, read for the plugin-scope wrapper — the generic
            // record writes refuse a sheet this answers `true` for, and the overview port writes only one it
            // answers `true` for. The contract's column-tolerant, id-prefiltered lookup (one indexed statement for
            // a derived-shape id, none otherwise).
            isStockPreparationOverviewSheet: async ({ sheetId }) => {
              const overviewIds = await loadStockPreparationOverviewSheetIds(
                (sql, params) => poolManager.get().query(sql, params) as Promise<{ rows: unknown[]; rowCount?: number | null }>,
                [sheetId],
              )
              return overviewIds.has(sheetId)
            },
            assertSheetScope: async ({ sheetId, pluginName }) => {
              if (isAssignmentResultsStorageId(sheetId)) throw new Error('ASSIGNMENT_RESULTS_SHEET_SCOPE_FORBIDDEN')
              const txQuery: MultitableProvisioningQueryFn = async (sql, params) => {
                const result = await poolManager.get().query(sql, params)
                return {
                  rows: Array.isArray((result as { rows?: unknown[] }).rows)
                    ? (result as { rows: unknown[] }).rows
                    : [],
                  rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                    ? (result as { rowCount: number }).rowCount
                    : undefined,
                }
              }
              // Copy-sheet CS-14 / §6 (S8): a snapshot copied FROM a plugin-managed sheet has no
              // registry row (it is deliberately unmanaged), which under the default 'observe' mode
              // below would make it reachable by EVERY plugin. Strict mode first asks for the
              // organization, so the sheets of another one and missing ones get the same refusal.
              if (!isMultiOrgStrict()) await assertSheetNotCopiedFromPluginManaged(txQuery, { pluginName, sheetId })
              // P0-S S4 — sheet-scope enforcement mode. `assertPluginOwnsSheet` throws on a
              // DIFFERENT-owner sheet in every mode; for an UNREGISTERED sheet it returns
              // false (test-pinned legacy tolerance). Default 'observe' logs+continues (zero
              // functional change, adds visibility); 'enforce' rejects unregistered access
              // (flipped per-deployment after registry backfill).
              const ownsSheet = await assertPluginOwnsSheet(txQuery, {
                pluginName,
                sheetId,
              })
              if (isMultiOrgStrict()) {
                if (!ownsSheet && !await isOrdinarySheetOfSession(txQuery, sheetId)) {
                  throw new MultitableSheetScopeError(pluginName, sheetId, 'unregistered')
                }
                await assertSheetNotCopiedFromPluginManaged(txQuery, { pluginName, sheetId })
              }
              if (!ownsSheet) {
                const scopeMode = resolvePluginSheetScopeMode()
                this.logger.warn(
                  `plugin ${pluginName} accessed unregistered sheet ${sheetId} via plugin-scope (mode=${scopeMode})`,
                )
                if (scopeMode === 'enforce') {
                  throw new MultitableSheetScopeError(pluginName, sheetId, 'unregistered')
                }
              }
              // W8-4 (L1). Reporting `registered` keeps the tolerated-unregistered case OUT of the
              // request-scoped memo (`plugin-scope.ts`), so the warning above still fires once per
              // records call rather than once per scope — it is the signal P0-S S4 reads to decide
              // whether the registry backfill is complete enough to flip this mode to `enforce`.
              return { registered: ownsSheet }
            },
            runStockPreparationPersistUnitOfWork: async (
              { pluginName, ...rawInput },
              operation,
            ) => {
              const input = validateStockPreparationPersistUnitOfWorkInput(rawInput)
              return poolManager.get().transaction(async ({ query }) => {
                const txQuery: MultitableRecordsQueryFn = async (sql, params) => {
                  const result = await query(sql, params)
                  return {
                    rows: Array.isArray((result as { rows?: unknown[] }).rows)
                      ? (result as { rows: unknown[] }).rows
                      : [],
                    rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                      ? (result as { rowCount: number }).rowCount
                      : undefined,
                  }
                }

                for (const sheetId of input.sheetIds) {
                  const ownsSheet = await assertPluginOwnsSheet(txQuery, { pluginName, sheetId })
                  if (!ownsSheet) {
                    throw new MultitableSheetScopeError(pluginName, sheetId, 'unclaimed')
                  }
                }
                await acquireStockPreparationPersistUnitOfWorkLocks(txQuery, input)

                return operation({
                  queryRecords: ({ sheetId, filters, search, orderBy, limit, offset }) =>
                    queryMultitableRecords({
                      query: txQuery,
                      sheetId,
                      filters,
                      search,
                      orderBy,
                      limit,
                      offset,
                    }),
                  // PR #6501 round 6 (S2): the unit of work implements no fence — a `writeFence` on either
                  // write is refused (the transaction rolls back), never dropped.
                  createRecord: (recordInput) => {
                    refusePluginWriteFenceOnUnfencedSurface(recordInput, 'runStockPreparationPersistUnitOfWork.createRecord')
                    const { sheetId, data } = recordInput
                    return createMultitableRecord({ query: txQuery, sheetId, data })
                  },
                  patchRecord: (recordInput) => {
                    refusePluginWriteFenceOnUnfencedSurface(recordInput, 'runStockPreparationPersistUnitOfWork.patchRecord')
                    const { sheetId, recordId, changes, expectedVersion } = recordInput
                    return patchMultitableRecord({
                      query: txQuery,
                      sheetId,
                      recordId,
                      changes,
                      expectedVersion,
                    })
                  },
                })
              })
            },
          }),
        }
      : pluginBaseCoreApi
    const storage: PluginStorage = createHostPluginStorage({
      pluginName,
      query: (sql, params) => poolManager.get().query(sql, params),
    })
    const pluginApis = this.pluginApis
    const eventBus = this.eventBus
    const automationRegistry = {
      upsertRules: async (input: import('./types/plugin').PluginAutomationRegistryService extends { upsertRules: infer T } ? T extends (input: infer I) => Promise<unknown> ? I : never : never) => {
        return poolManager.get().transaction(async ({ query }) => {
          const txQuery: AutomationRegistryQueryFn = async (sql, params) => {
            const result = await query(sql, params)
            return {
              rows: Array.isArray((result as { rows?: unknown[] }).rows)
                ? (result as { rows: unknown[] }).rows
                : [],
              rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                ? (result as { rowCount: number }).rowCount
                : undefined,
            }
          }
          return upsertAutomationRules(txQuery, input)
        })
      },
      listRules: async (input: import('./types/plugin').PluginAutomationRegistryService extends { listRules: infer T } ? T extends (input: infer I) => Promise<unknown> ? I : never : never) => {
        const txQuery: AutomationRegistryQueryFn = async (sql, params) => {
          const result = await poolManager.get().query(sql, params)
          return {
            rows: Array.isArray((result as { rows?: unknown[] }).rows)
              ? (result as { rows: unknown[] }).rows
              : [],
            rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
              ? (result as { rowCount: number }).rowCount
              : undefined,
          }
        }
        return listAutomationRules(txQuery, input)
      },
    }
    const rbacProvisioning = {
      applyRoleMatrix: async (input: import('./types/plugin').PluginRbacProvisioningService extends { applyRoleMatrix: infer T } ? T extends (input: infer I) => Promise<unknown> ? I : never : never) => {
        return poolManager.get().transaction(async ({ query }) => {
          const txQuery: RbacProvisioningQueryFn = async (sql, params) => {
            const result = await query(sql, params)
            return {
              rows: Array.isArray((result as { rows?: unknown[] }).rows)
                ? (result as { rows: unknown[] }).rows
                : [],
              rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
                ? (result as { rowCount: number }).rowCount
                : undefined,
            }
          }
          return applyRoleMatrix(txQuery, input)
        })
      },
    }
    const platformAppInstances = {
      upsertInstance: async (input: import('./types/plugin').PluginPlatformAppInstanceRegistryService extends { upsertInstance: infer T } ? T extends (input: infer I) => Promise<unknown> ? I : never : never) => {
        const tenantId =
          (typeof input.tenantId === 'string' && input.tenantId.trim().length > 0 ? input.tenantId.trim() : '')
          || (typeof input.workspaceId === 'string' && input.workspaceId.trim().length > 0 ? input.workspaceId.trim() : '')
          || tenantContext.getTenantId()
          || ''
        const txQuery: PlatformAppInstanceRegistryQueryFn = async (sql, params) => {
          const shardedPoolManager = tenantContext.getPoolManager()
          const result = tenantId && shardedPoolManager
            ? await shardedPoolManager.queryForTenant(tenantId, sql, params)
            : await poolManager.get().query(sql, params)
          return {
            rows: Array.isArray((result as { rows?: unknown[] }).rows)
              ? (result as { rows: unknown[] }).rows
              : [],
            rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
              ? (result as { rowCount: number }).rowCount
              : undefined,
          }
        }
        return upsertPlatformAppInstance(txQuery, input)
      },
      getInstance: async (input: import('./types/plugin').PluginPlatformAppInstanceRegistryService extends { getInstance: infer T } ? T extends (input: infer I) => Promise<unknown> ? I : never : never) => {
        const tenantId =
          (typeof input.workspaceId === 'string' && input.workspaceId.trim().length > 0 ? input.workspaceId.trim() : '')
          || tenantContext.getTenantId()
          || ''
        const txQuery: PlatformAppInstanceRegistryQueryFn = async (sql, params) => {
          const shardedPoolManager = tenantContext.getPoolManager()
          const result = tenantId && shardedPoolManager
            ? await shardedPoolManager.queryForTenant(tenantId, sql, params)
            : await poolManager.get().query(sql, params)
          return {
            rows: Array.isArray((result as { rows?: unknown[] }).rows)
              ? (result as { rows: unknown[] }).rows
              : [],
            rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
              ? (result as { rowCount: number }).rowCount
              : undefined,
          }
        }
        return getPlatformAppInstance(txQuery, input)
      },
      listInstances: async (input: import('./types/plugin').PluginPlatformAppInstanceRegistryService extends { listInstances: infer T } ? T extends (input: infer I) => Promise<unknown> ? I : never : never) => {
        const tenantId =
          (typeof input.workspaceId === 'string' && input.workspaceId.trim().length > 0 ? input.workspaceId.trim() : '')
          || tenantContext.getTenantId()
          || ''
        const txQuery: PlatformAppInstanceRegistryQueryFn = async (sql, params) => {
          const shardedPoolManager = tenantContext.getPoolManager()
          const result = tenantId && shardedPoolManager
            ? await shardedPoolManager.queryForTenant(tenantId, sql, params)
            : await poolManager.get().query(sql, params)
          return {
            rows: Array.isArray((result as { rows?: unknown[] }).rows)
              ? (result as { rows: unknown[] }).rows
              : [],
            rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
              ? (result as { rowCount: number }).rowCount
              : undefined,
          }
        }
        return listPlatformAppInstances(txQuery, input)
      },
    }
    const communication: PluginCommunication = {
      call: async <R = unknown>(plugin: string, method: string, ...args: unknown[]): Promise<R> => {
        const api = pluginApis.get(plugin)
        const fn = api?.[method]
        if (!fn) {
          throw new Error(`Plugin method not found: ${plugin}.${method}`)
        }
        return fn(...args) as Promise<R>
      },
      register: (name: string, api: Record<string, PluginApiMethod>) => {
        this.registerPluginCommunicationNamespace(pluginName, name, api)
      },
      unregister: (name: string) => {
        return this.unregisterPluginCommunicationNamespace(pluginName, name)
      },
      on: (event: string, handler: (data: unknown) => void) => {
        eventBus.on(event, handler)
      },
      emit: (event: string, data?: unknown) => {
        eventBus.emit(event, data)
      },
    }

    // Least-privilege host→plugin capability: only the integration plugin receives the read-only
    // data-source facade (the `data-source:sql-readonly` bridge source), mirroring how the scoped
    // multitable api is provided. The facade is read-only by construction and principal-gated; an
    // unknown plugin gets the unchanged api. (A drifted allowlist key fails LOUD in the adapter's
    // context.api.dataSources guard, not silently.)
    const integrationDirectory = manifest.name === 'plugin-integration-core'
      ? createIntegrationTenantDirectoryContext(pluginCoreApi.database)
      : undefined
    const selectedDispatch = integrationDirectory
      ? createIntegrationSelectedDispatchContext(manifest.name, integrationDirectory.database)
      : undefined
    const pluginApiSurface = selectedDispatch
      ? {
          ...pluginCoreApi,
          database: selectedDispatch.database,
          dataSources: createDataSourcePluginFacade(getDataSourceManager),
          dataSourceWrites: createDataSourceWritePluginFacade(getDataSourceManager)
        }
      : pluginCoreApi

    return {
      metadata: {
        name: manifest.name,
        version: manifest.version,
        displayName: manifest.displayName,
        description: manifest.description,
        author: typeof manifest.author === 'string' ? manifest.author : manifest.author?.name,
        path: loaded.path,
      },
      api: pluginApiSurface,
      core: pluginApiSurface,
      services: {
        notification: notificationService,
        attendanceScheduler: {
          registerJob: (job: { name?: string; run(): Promise<unknown> }) => this.registerPluginAttendanceSchedulerJob(pluginName, job),
        },
        // T3-2: let a plugin bind the working-day calendar provider the approval SLA path consults.
        // Registration is tracked per-plugin so a plugin reload/deactivate unbinds it (fail-open again).
        workdayCalendar: {
          register: (provider: WorkdayCalendarPort) => this.registerPluginWorkdayCalendarProvider(pluginName, provider),
        },
        // S7-1 (OD-S7-5=d): the host binding for the dynamic approval-assignee resolver port. Unlike
        // workdayCalendar (plugin-provided), core-backend is the PROVIDER here; plugin-attendance
        // consumes it and fail-closes when it is absent. At S7-1 it reports every dynamic kind
        // unimplemented, so a dynamic-kind step can never round-trip inert — see buildApprovalAssigneeResolverPort.
        // S7-2 precursor (owner P3 on #4415): least-privilege — ONLY plugin-attendance receives the
        // port (same posture as the plugin-integration-core dataSources facade above). Before the
        // resolver reads real directory data, "narrow port" must be a capability boundary, not a type
        // description; every other plugin gets undefined and the consumer's fail-closed path.
        approvalAssigneeResolver:
          manifest.name === 'plugin-attendance' ? this.buildApprovalAssigneeResolverPort() : undefined,
        fileOrganization: manifest.name === 'plugin-attendance'
          ? {
              isFileOfOrg: async (trx: { query(sql: string, params?: unknown[]): Promise<unknown[]> }, fileId: string, orgOfRequest: () => Promise<string>) =>
                !isMultiOrgStrict() || isFileOfOrg(async (sql, params) => ({ rows: await trx.query(sql, params) }), fileId, await orgOfRequest()),
            }
          : undefined,
        getAttendanceApprovalInboxAccess: manifest.name === 'plugin-attendance'
          ? async (userId: string, tab: 'mine' | 'pending' | 'processed') => {
              if (await isRbacAdmin(userId)) return { fullAdmin: true }
              if (tab !== 'mine' && await userHasPermission(userId, 'attendance:admin')) return { fullAdmin: true }
              const permission = tab === 'mine' ? 'attendance:read' : 'attendance:approve'
              return await userHasPermission(userId, permission) ? { fullAdmin: false } : null
            }
          : undefined,
        // Approval change-request lock v5.9, product entry v2 phase A + A2 (P-1 Q1′ = (i)): the
        // cancel-round entry port. Least-privilege like approvalAssigneeResolver — ONLY
        // plugin-attendance receives it; every other plugin gets undefined, and without it the
        // consumer registers none of its cancel-round routes.
        // Phase C (增补 P-11): the port's post-action todo count refresh is bound to the SAME publisher
        // the approval-side action routes call, on this server's injector.
        approvalCancelRoundEntry:
          manifest.name === 'plugin-attendance'
            ? buildApprovalCancelRoundEntryPort({
                publishCounts: (users, reason, instanceId) =>
                  publishApprovalCountsForUsers({ injector: this.injector }, users, reason, { instanceId }),
              })
            : undefined,
        // E-learning L2: core owns eligibility and delivery-ledger insertion.
        // The persisted job worker gets only this narrow port; other plugins
        // cannot submit reminder intents through the host service surface.
        elearningReminderProducer:
          manifest.name === 'plugin-elearning'
            ? {
                produce: async (
                  input: import('./services/elearning-assignment-reminder').ProduceElearningAssignmentReminderInput,
                ) => {
                  if (!isElearningAssignmentSurfaceEnabled()) {
                    throw new ElearningAssignmentReminderError('unavailable')
                  }
                  return produceElearningAssignmentReminder(poolManager.get(), input)
                },
              }
            : undefined,
        // L3 timed-attempt jobs are only a materialization path. Core repeats
        // the same feature gate and owns the database-clock settlement logic.
        elearningExamExpirySettlement:
          manifest.name === 'plugin-elearning'
            ? {
                settle: async (
                  input: import('./services/elearning-exam').SettleExpiredElearningExamAttemptInput,
                ) => {
                  if (!isElearningExamSurfaceEnabled()) {
                    throw new ElearningExamError('unavailable')
                  }
                  return settleExpiredElearningExamAttempt(poolManager.get(), input)
                },
              }
            : undefined,
        // Tenants and candidates are resolved by core, never by plugin input.
        elearningOnboarding:
          manifest.name === 'plugin-elearning' && isElearningOnboardingEnabled()
            ? {
                runDue: async () => {
                  if (!isElearningOnboardingEnabled()) return
                  const db = poolManager.get()
                  await runDueElearningOnboarding({ query: db.query.bind(db), transaction: userAccessTransaction })
                },
              }
            : undefined,
        // L5 analytics jobs are materialization requests only. Core repeats
        // the exact flag gate and owns the current-directory projection.
        elearningStatsDailyProjection:
          manifest.name === 'plugin-elearning'
            ? {
                enqueueDue: async () => {
                  if (!isElearningAnalyticsSurfaceEnabled()) {
                    throw new ElearningStatsDailyJobProducerError('unavailable')
                  }
                  await reconcileElearningStatsMultitable(poolManager.get()).catch(() => {
                    this.logger.warn('elearning_stats_multitable_reconcile_failed')
                  })
                  return enqueueElearningStatsDailyJobs(poolManager.get())
                },
                project: async (
                  input: import('./services/elearning-stats-daily-projection').ProjectElearningDepartmentStatsDailyInput,
                ) => {
                  if (!isElearningAnalyticsSurfaceEnabled()) {
                    throw new ElearningStatsDailyProjectionError('unavailable')
                  }
                  const result = await projectElearningDepartmentStatsDaily(poolManager.get(), input)
                  await projectElearningStatsToMultitable(poolManager.get(), input).catch(() => {
                    this.logger.warn('elearning_stats_multitable_projection_failed')
                  })
                  return result
                },
              }
            : undefined,
        // L5 aggregate exports are at-least-once job effects. Core owns the
        // request ledger, suppression-safe CSV bytes and idempotent storage.
        elearningAnalyticsExport:
          manifest.name === 'plugin-elearning'
            ? {
                materialize: async (
                  input: import('./services/elearning-analytics-export').MaterializeElearningAnalyticsExportInput,
                ) => {
                  if (!isElearningAnalyticsSurfaceEnabled()) {
                    throw new ElearningAnalyticsExportError('disabled')
                  }
                  return materializeElearningAnalyticsExport(poolManager.get(), input)
                },
                cleanup: async (
                  input: import('./services/elearning-analytics-export').MaterializeElearningAnalyticsExportInput,
                ) => {
                  if (!isElearningAnalyticsSurfaceEnabled()) {
                    throw new ElearningAnalyticsExportError('disabled')
                  }
                  return cleanupElearningAnalyticsExport(poolManager.get(), input)
                },
              }
            : undefined,
        // L2 send-time guard: only plugin-elearning can ask core to recheck a
        // persisted delivery against current assignment/course completion.
        elearningNotificationEligibility:
          manifest.name === 'plugin-elearning'
            ? {
                check: async (
                  input: import('./services/elearning-assignment-reminder').CheckElearningAssignmentReminderEligibilityInput
                    | { orgId: string; deliveryId: string; recipientUserId: string },
                ) => {
                  if ('deliveryId' in input) {
                    if (!isElearningNotificationDispatchEnabled()) return false
                    return checkElearningEventNotificationEligibility(poolManager.get(), input, { signalSuspension: true })
                  }
                  if (!isElearningAssignmentSurfaceEnabled()) {
                    throw new ElearningAssignmentReminderError('unavailable')
                  }
                  return checkElearningAssignmentReminderEligibility(poolManager.get(), input)
                },
              }
            : undefined,
        elearningNotificationDispatch:
          manifest.name === 'plugin-elearning' && isElearningNotificationDispatchEnabled()
            ? {
                dispatch: async (input: import('./services/elearning-notification-dispatch').ElearningNotificationDispatchInput) => {
                  if (!isElearningNotificationDispatchEnabled()) {
                    return { outcome: 'retryable' as const, code: 'NOTIFICATION_DISABLED' }
                  }
                  return dispatchElearningNotification(poolManager.get(), input)
                },
              }
            : undefined,
        elearningNotificationSource:
          manifest.name === 'plugin-elearning' && isElearningNotificationDispatchEnabled()
            ? {
                collect: () => {
                  if (!isElearningNotificationDispatchEnabled()) return Promise.resolve({ inserted: 0 })
                  return collectElearningNotificationEvents(poolManager.get(), {
                    since: process.env.ELEARNING_NOTIFICATIONS_SINCE ?? '',
                    assignments: isElearningAssignmentSurfaceEnabled(),
                    enrollments: process.env.ELEARNING_ENROLLMENT_ENABLED === 'true',
                    results: isElearningExamSurfaceEnabled(),
                  })
                },
              }
            : undefined,
        // ACP-1B: core owns the canonical anchor ledger. The attendance plugin only receives
        // this narrow sync port; it cannot query or write the ledger generically.
        attendanceMultitableCleaningAuthority:
          manifest.name === 'plugin-attendance'
            ? {
                cleanupProposal: (trx: import('./attendance/w4c3c-record-operation-boundary').AttendanceRecordPluginTrxV1,
                  input: Parameters<typeof cleanupAttendanceCleaningProposal>[1],
                  seed: Parameters<typeof cleanupAttendanceCleaningProposal>[2], reason: string) => {
                  if (trx.__w4CanonicalTrx !== true) throw new Error('ATTENDANCE_CLEANING_UNAVAILABLE')
                  return cleanupAttendanceCleaningProposal(async (statement, params) => ({ rows: await trx.query(statement, params) }), input, seed, reason)
                },
                readCompletedInTransaction: (trx: import('./attendance/w4c3c-record-operation-boundary').AttendanceRecordPluginTrxV1,
                  input: Parameters<typeof readAttendanceCleaningCompletedOperations>[1]) => {
                  if (trx.__w4CanonicalTrx !== true) throw new Error('ATTENDANCE_CLEANING_UNAVAILABLE')
                  return readAttendanceCleaningCompletedOperations(async (statement, params) => ({ rows: await trx.query(statement, params) }), input)
                },
                readCompleted: (input: Parameters<typeof readAttendanceCleaningCompletedOperations>[1]) =>
                  poolManager.get().transaction(async ({ query }) => readAttendanceCleaningCompletedOperations(
                    async (statement, params) => {
                      const result = await query(statement, params)
                      return { rows: Array.isArray((result as { rows?: unknown[] }).rows) ? (result as { rows: unknown[] }).rows : [] }
                    }, input,
                  )),
                assertActor: (input: Parameters<typeof assertAttendanceCleaningActor>[1]) =>
                  poolManager.get().transaction(async ({ query }) => {
                    await assertAttendanceCleaningActor(async (statement, params) => {
                      const result = await query(statement, params)
                      return { rows: Array.isArray((result as { rows?: unknown[] }).rows) ? (result as { rows: unknown[] }).rows : [] }
                    }, input)
                  }),
                readSeed: (input: Parameters<typeof readAttendanceCleaningSourceSeed>[1]) =>
                  poolManager.get().transaction(async ({ query }) => readAttendanceCleaningSourceSeed(
                    async (statement, params) => {
                      const result = await query(statement, params)
                      return { rows: Array.isArray((result as { rows?: unknown[] }).rows) ? (result as { rows: unknown[] }).rows : [] }
                    }, input,
                  )),
                lockSource: (trx: import('./attendance/w4c3c-record-operation-boundary').AttendanceRecordPluginTrxV1,
                  input: Parameters<typeof lockAttendanceCleaningSource>[1],
                  seed: Parameters<typeof lockAttendanceCleaningSource>[2]) => {
                  if (trx.__w4CanonicalTrx !== true) throw new Error('ATTENDANCE_CLEANING_UNAVAILABLE')
                  return lockAttendanceCleaningSource(async (statement, params) => ({ rows: await trx.query(statement, params) }), input, seed)
                },
                refresh: async (input: {
                  projectionRecordId: string
                  canonicalRecordId: string
                  sourceFingerprint: string
                }) => poolManager.get().transaction(async ({ query }) => {
                  await refreshAttendanceReportProjectionAnchor(async (statement, params) => {
                    const result = await query(statement, params)
                    return {
                      rows: Array.isArray((result as { rows?: unknown[] }).rows)
                        ? (result as { rows: unknown[] }).rows
                        : [],
                      rowCount: typeof (result as { rowCount?: unknown }).rowCount === 'number'
                        ? (result as { rowCount: number }).rowCount
                        : undefined,
                    }
                  }, input)
                }),
                withhold: async (projectionRecordIds: readonly string[]) => poolManager.get().transaction(async ({ query }) => {
                  await withholdAttendanceReportProjectionAnchors(async (statement, params) => {
                    const result = await query(statement, params)
                    return {
                      rows: Array.isArray((result as { rows?: unknown[] }).rows)
                        ? (result as { rows: unknown[] }).rows
                        : [],
                      rowCount: typeof (result as { rowCount?: unknown }).rowCount === 'number'
                        ? (result as { rowCount: number }).rowCount
                        : undefined,
                    }
                  }, projectionRecordIds)
                }),
              }
            : undefined,
        // W4C-2 (#4556 lock §12.2 last sentence; #4607 P3-4): host-provided strict W4
        // segment-calculation port. Least-privilege like approvalAssigneeResolver —
        // only plugin-attendance receives it; every other plugin gets undefined and the
        // consumer's fail-closed path. `validateIanaTimezone` is the ONE strict IANA
        // validator (`w4c1-strict-time`); the plugin never re-implements it, so
        // default-rule/shift timezone writes and the calculator share a single source.
        attendanceW4SegmentCalculation:
          manifest.name === 'plugin-attendance'
            ? {
                validateIanaTimezone: (zone: unknown) => validateAttendanceIanaTimezoneV1(zone),
                resolveLocalWallTime: resolveAttendanceLocalWallTimeV1,
                validateFrozenTimezoneContext:isSupportedFrozenAttendanceContextV1,
                validateFrozenTimezoneAttribution:isSupportedFrozenAttributionSnapshotV1,
                registerTimezoneSourceGuard: (
                  guard: ((trx: Pick<import('./attendance/w4c2-live-scheduled-boundary').AttendancePluginShapedTrxV1,'query'>,
                    input:{orgId:string;userIds:string[]|null}) => Promise<() => Promise<void>>) | null,
                ) => {
                  registerAttendanceCalculationGroupTimezoneSourceGuard(guard && (async (query,input) => {
                    const trx = {query:async (text:string,values?:unknown[]) => (await query(text,values)).rows}
                    return guard(trx,input)
                  }))
                  registerAttendanceRequestTimezoneSourceGuardV1(guard && (async (client,input) => {
                    const trx = {query:async (text:string,values?:unknown[]) => (await client.query(text,values)).rows}
                    return guard(trx,input)
                  }))
                },
                acquireTimezoneRuntimeLocks: (
                  trx: import('./attendance/w4c2-live-scheduled-boundary').AttendancePluginShapedTrxV1,
                  input: Parameters<typeof acquireAttendanceTimezoneRuntimeLocksV1>[1],
                ) => acquireAttendanceTimezoneRuntimeLocksV1({
                  query: async (text, values) => ({ rows: await trx.query(text, values) }),
                }, input),
                // W4C-2 (lock 4.4): the ONE pure frozen in/out merge-policy
                // decision. The plugin's canonical live adapter consumes this
                // instead of the removed second mutable post-upsert pass — the
                // plugin never copies the branch logic, one source, no drift.
                applyMergePolicyPure: (input: unknown) =>
                  applyAttendanceInOutMergePolicyPureV1(
                    input as Parameters<typeof applyAttendanceInOutMergePolicyPureV1>[0],
                  ),
                // W4C-2: canonical live/scheduled write boundary (lock 8.1).
                // The factory captures a dedicated-connection provider over the
                // core pool; the plugin injects its legacy adapters once at
                // activate and cuts P01-P04 over to the returned boundary.
                createLiveScheduledBoundary: (config: {
                  legacyAdapters: import('./attendance/w4c2-live-scheduled-boundary').AttendanceW4LiveScheduledLegacyAdaptersV1
                }) =>
                  createAttendanceLiveScheduledBoundaryV1({
                    legacyAdapters: config.legacyAdapters,
                    acquireConnection: async () => {
                      const client = await poolManager.get().getInternalPool().connect()
                      return { client, release: (error?: Error) => client.release(error) }
                    },
                  }),
                createRequestOperationBoundary: (config: {
                  adapters: import('./attendance/w4c3b-request-operation-boundary').AttendanceRequestOperationAdaptersV1
                  onTransactionAttemptStart?: () => void
                }) =>
                  createAttendanceRequestOperationBoundaryV1({
                    adapters: config.adapters,
                    // AOI-0 shadow v2: present only in shadow mode; the boundary refuses a non-function.
                    onTransactionAttemptStart: config.onTransactionAttemptStart,
                    acquireConnection: async () => {
                      const client = await poolManager.get().getInternalPool().connect()
                      return { client, release: (error?: Error) => client.release(error) }
                    },
                  }),
                // Approval-change-request lock §3 C-1 — bind the boundary the plugin just built as
                // the cancel-round 完整业务取消 provider. One line, because the object registered is
                // the same boundary the plugin already uses for its HTTP routes: 判据 II's C-1 call
                // and every HTTP cancellation run the IDENTICAL W4 protocol, differing only in who
                // owns the connection and the transaction.
                registerCancelRoundExecutionBoundary: (boundary) =>
                  registerAttendanceCancellationExecutionProvider(boundary),
                // Codex 审阅第 3 条修复 (2026-09-19) — the sibling POST-COMMIT delivery. One line
                // for the same reason the line above is one line: what is bound is the plugin's
                // own single `attendance.request.cancelled` send site, the one its HTTP cancel
                // route already calls, so the redemption path announces the cancellation with the
                // identical gate and the identical payload instead of not announcing it at all.
                registerCancelRoundCancelledEventDelivery: (deliver) =>
                  registerCancelRoundCancelledEventDelivery(deliver),
                // W4C-3c: manual_edit / recompute / ops_retirement boundary.
                createRecordOperationBoundary: (config: {
                  adapters: import('./attendance/w4c3c-record-operation-boundary').AttendanceRecordOperationAdaptersV1
                }) =>
                  createAttendanceRecordOperationBoundaryV1({
                    adapters: config.adapters,
                    acquireConnection: async () => {
                      const client = await poolManager.get().getInternalPool().connect()
                      return { client, release: (error?: Error) => client.release(error) }
                    },
                  }),
                appendOperatorRetirementCalculation: (input) =>
                  appendOperatorRetirementCalculationV1(input),
                appendRecomputeCalculation: (input) =>
                  appendRecomputeCalculationV1(input),
                appendManualOverrideCalculation: (input) =>
                  appendManualOverrideCalculationV1(input),
                activeCurrent: Object.freeze({
                  relation: ATTENDANCE_ACTIVE_CURRENT_RELATION_V1,
                  visibilityPredicate: ATTENDANCE_ACTIVE_CURRENT_VISIBILITY_PREDICATE_V1,
                  loadForDecisionTrace: loadActiveCurrentAttendanceRecordForDecisionTraceV1,
                  listForAnomalyListing: listActiveCurrentAttendanceRecordsForAnomalyListingV1,
                  loadForMakeupAnomalyFacts: loadActiveCurrentAttendanceRecordForMakeupAnomalyFactsV1,
                  listOpenForWorkDateResolver: listActiveCurrentOpenRecordsForWorkDateResolverV1,
                }),
                appendApprovedLeaveCancellationCalculation: (input) =>
                  appendApprovedLeaveCancellationCalculationV1(input),
                // Timezone source guards also receive query-only, same-transaction
                // adapters. Do not claim the wider canonical transaction identity.
                resolveTimezoneSegmentReferencePosture: async (
                  trx: Pick<import('./attendance/w4c2-live-scheduled-boundary').AttendancePluginShapedTrxV1, 'query'>,
                  orgId: string,
                ) => {
                  const client: AttendanceW4TransactionClientV1 = {
                    query: async (text, values) => ({ rows: await trx.query(text, [...(values ?? [])]) }),
                  }
                  let orgKey: ReturnType<typeof parseCanonicalAttendanceRolloutOrgKeyV1>
                  try {
                    orgKey = parseCanonicalAttendanceRolloutOrgKeyV1(orgId)
                  } catch (error) {
                    if (
                      error instanceof AttendanceW4IdentityError &&
                      error.code === 'W4C0_ROLLOUT_ORG_KEY_INVALID'
                    ) {
                      return { referenceSegments: false }
                    }
                    throw error
                  }
                  await acquireAttendanceCalculationRolloutLock(client, orgKey, 'shared')
                  const posture = await resolveSegmentCalculationPosture(client, orgKey)
                  return { referenceSegments: posture.referenceSegments }
                },
                resolveOrgSegmentCalculationPosture: async (
                  trx: import('./types/plugin').DatabaseTransaction,
                  orgId: string,
                ) => {
                  const shapedTrx = trx as import('./types/plugin').DatabaseTransaction & {
                    readonly __w4CanonicalTrx?: true
                  }
                  const rawClient = trx?.__rawClient as AttendanceW4TransactionClientV1 | undefined
                    ?? (shapedTrx?.__w4CanonicalTrx === true && typeof shapedTrx.query === 'function'
                      ? {
                          query: async (sqlText: string, params?: readonly unknown[]) => ({
                            rows: await shapedTrx.query(sqlText, [...(params ?? [])]),
                          }),
                        }
                      : undefined)
                  if (!rawClient || typeof rawClient.query !== 'function') {
                    throw new Error('W4C3B_TRANSACTION_CLIENT_REQUIRED')
                  }
                  let orgKey: ReturnType<typeof parseCanonicalAttendanceRolloutOrgKeyV1>
                  try {
                    orgKey = parseCanonicalAttendanceRolloutOrgKeyV1(orgId)
                  } catch (error) {
                    if (
                      error instanceof AttendanceW4IdentityError &&
                      error.code === 'W4C0_ROLLOUT_ORG_KEY_INVALID'
                    ) {
                      return { effectiveState: 'legacy', referenceSegments: false }
                    }
                    throw error
                  }
                  await acquireAttendanceCalculationRolloutLock(rawClient, orgKey, 'shared')
                  const posture = await resolveSegmentCalculationPosture(rawClient, orgKey)
                  return {
                    effectiveState: posture.effectiveState,
                    referenceSegments: posture.referenceSegments,
                  }
                },
                // Lock-11 §10 W-4: least-privilege wrapper over the ONE shared org-derivation
                // primitive (services/approval-instance-org-derivation.ts). Result-shaped —
                // never lets an `ApprovalOrgUnresolvedError` instance cross the plugin boundary
                // (feedback_attack_your_own_criterion: the plugin must never `instanceof` a
                // host error class). `trxQuery` is supplied by the caller already bound to its
                // own open transaction client; this wrapper only adapts the return shape
                // ({rows: [...]} the derivation module expects) around the plugin's bare-rows
                // `trx.query`.
                deriveApprovalInstanceOrgIdForAttendanceSubjectV1: async (input: {
                  trxQuery: (sql: string, params?: unknown[]) => Promise<unknown[]>
                  subjectUserId: string
                  requestNamedOrgId: string | null
                }) => {
                  const queryFn = async (sql: string, params?: unknown[]) => ({
                    rows: await input.trxQuery(sql, params),
                  })
                  try {
                    const orgId = await deriveApprovalInstanceOrgIdWithSelector(
                      queryFn,
                      input.subjectUserId,
                      input.requestNamedOrgId,
                    )
                    return { ok: true as const, orgId }
                  } catch (error) {
                    if (error instanceof ApprovalOrgUnresolvedError) {
                      return { ok: false as const, reason: error.reason }
                    }
                    throw error
                  }
                },
                // W4C-2 gate3 P2-1 closure (#4612 self-report ⑥, second
                // round) — lock §8.2 step 7 second clause. Pure; no DB
                // access; wraps the module's own private
                // `attributionFromResolution` so the plugin can only ever
                // ask "what fingerprint would THIS resolution+context
                // produce", never reach the raw builder/fingerprint
                // primitives for arbitrary data.
                computeOuterSourceDefinitionFingerprintV1: (input: unknown) =>
                  computeAttendanceOuterSourceDefinitionFingerprintV1(
                    input as Parameters<typeof computeAttendanceOuterSourceDefinitionFingerprintV1>[0],
                  ),
                // W7-1b (#4556) — the ONE arm-selection seam, reachable from the
                // CJS plugin. Every frozen-context producer routes through here;
                // two copies of the selection rule is the drift ruling 3 forbids.
                //
                // The plugin injects its own deps because three of them live in
                // plugin-owned modules the host cannot import (the FSER pure
                // derivation, the canonical producer-key builder) and because the
                // legacy builder takes a PLUGIN-shaped client while the W7
                // resolvers take a CORE-shaped one — see the seam's own header.
                // W7-1b — the ARM-SELECTION rule without issuance. The mirror's
                // W7 disjunct and OD-W7-10's `currentProducer` both need to ask
                // "group or legacy" WITHOUT minting a context as a side effect.
                resolveAttendanceW7GroupArmSelectionV1: async (trx: unknown, orgId: string) => {
                  try {
                    return await resolveAttendanceW7GroupArmSelectionV1(
                      trx as Parameters<typeof resolveAttendanceW7GroupArmSelectionV1>[0],
                      orgId,
                    )
                  } catch (error) {
                    // EXACTLY the precedent `resolveOrgSegmentCalculationPosture`
                    // above already sets, and for the same reason. W7-1b makes
                    // this read UNCONDITIONAL on the punch route, so an org whose
                    // id is not a canonical rollout org key would newly throw on
                    // every punch — a regression the pre-1b tree never had,
                    // because the mirror only ran under the W4 env.
                    //
                    // Fail-closed and provably total: the posture table's primary
                    // key IS the canonical org key, so an org whose id cannot be
                    // canonicalised CANNOT have a posture row, and "does not
                    // select the group arm" is the only answer consistent with the
                    // data. The catch is narrowed to that ONE code — W7-1a's three
                    // corruption throws (`W7_CONTEXT_SOURCE_STATE_AMBIGUOUS` /
                    // `_STATE_INVALID` / `_SCOPE_INVALID`) must still propagate,
                    // which is the whole reason the read is not short-circuited.
                    if (
                      error instanceof AttendanceW4IdentityError &&
                      error.code === 'W4C0_ROLLOUT_ORG_KEY_INVALID'
                    ) {
                      return { effectiveState: 'off' as const, selectsGroupArm: false }
                    }
                    throw error
                  }
                },
                issueAttendanceFrozenContextV1: async (
                  trx: unknown,
                  deps: unknown,
                  input: unknown,
                ) => {
                  const issuanceDeps = deps as AttendanceW7IssuanceDepsV1
                  const issuanceInput = input as AttendanceW7IssuanceInputV1
                  try {
                    return await issueAttendanceFrozenContextV1(
                      trx as Parameters<typeof issueAttendanceFrozenContextV1>[0],
                      issuanceDeps,
                      issuanceInput,
                    )
                  } catch (error) {
                    // P2-3 FIX — the SAME discipline as the two sibling reads
                    // above, for the same reason, and it was missing here.
                    //
                    // W7-1b puts this seam on the request-creation, batch-import
                    // and recompute paths, all of which accept an org id from an
                    // unvalidated request string. Without this catch, an org id
                    // that is not a canonical rollout org key made the POSTURE
                    // RESOLVER throw and the whole producer 5xx — a regression
                    // the pre-1b tree never had, because the legacy builder
                    // never canonicalised anything.
                    //
                    // FAIL-CLOSED AND PROVABLY TOTAL, not a soft default: the
                    // posture table's PRIMARY KEY *is* the canonical org key, so
                    // an org whose id cannot be canonicalised CANNOT have a
                    // posture row, cannot be group-postured, and the LEGACY arm
                    // is the only answer consistent with the data. That is also
                    // exactly what the pre-1b tree did for such an org.
                    //
                    // Narrowed to that ONE code: W7-1a's three corruption throws
                    // (`W7_CONTEXT_SOURCE_STATE_AMBIGUOUS` / `_STATE_INVALID` /
                    // `_SCOPE_INVALID`) must still propagate — making a corrupt
                    // posture row indistinguishable from an unconfigured org is
                    // the exact blindness the unconditional read exists to
                    // prevent.
                    if (
                      error instanceof AttendanceW4IdentityError &&
                      error.code === 'W4C0_ROLLOUT_ORG_KEY_INVALID'
                    ) {
                      const context = await issuanceDeps.buildLegacyFrozenContext({
                        orgId: issuanceInput.orgId,
                        userId: issuanceInput.userId,
                        workDate: issuanceInput.workDate,
                        timezone: issuanceInput.timezone,
                        isWorkday: issuanceInput.isWorkday,
                        holidayKind: issuanceInput.holidayKind,
                        shiftId: issuanceInput.shiftId,
                      })
                      return { arm: 'legacy' as const, context: context ?? null, reason: null }
                    }
                    throw error
                  }
                },
                buildRequestCreationAttributionSnapshotV1: (input: unknown) =>
                  buildAttendanceRequestCreationAttributionSnapshotV1(
                    input as Parameters<typeof buildAttendanceRequestCreationAttributionSnapshotV1>[0],
                  ),
                // W4C-2: one outbox drain pass (lock 7.1a delivery side).
                drainResultEventOutbox: async (options: {
                  emit: (delivery: {
                    eventKind: string
                    payload: unknown
                    payloadSchemaVersion: number
                  }) => void | Promise<void>
                  batchLimit?: number
                }) => {
                  const client = await poolManager.get().getInternalPool().connect()
                  const cleanup = pgClientCleanup({
                    query: sql => client.query(sql, []),
                    release: client.release.bind(client),
                  })
                  try {
                    return await dispatchAttendanceResultEventOutboxV1(client, {
                      emit: options.emit,
                      batchLimit: options.batchLimit,
                    }, cleanup.rollback)
                  } finally {
                    cleanup.release()
                  }
                },
                // W4C-2 P1-1 fix (#4612 verdict second gate round; amendment section 1.7 "No
                // stuck absorbing state — recovery sweep, fully specified"). ONE sweep tick:
                // all-terminal candidates finalize in core; nonterminal candidates call back
                // into the plugin to rebuild current scheduling context and resume the exact
                // scanned run id.
                sweepScheduledRuns: async (options: {
                  limit?: number
                  recoverCandidate(candidate: {
                    orgId: string
                    initiator: 'cron' | 'admin_run'
                    workDate: string
                    runId: string
                  }): Promise<void>
                }) =>
                  sweepAttendanceScheduledRunsOnceV1(poolManager.get().getInternalPool(), {
                    limit: options.limit,
                    recoverCandidate: options.recoverCandidate,
                    // #4770: values-free tick-summary observability (counts/backlog only —
                    // `Logger` never receives an org id / user id / work date / run id here).
                    // #4774 P2-1: this line is the ONLY thing that makes the tick line actually
                    // emit in production — covered by leg 4 in
                    // attendance-w4c2-sweep-call-through.db.test.ts (deleting it turns that leg
                    // red while every other test in both new files stays green).
                    logger: this.logger,
                  }),
                // W4C-2 P1-1 fix (#4612 verdict second gate round; amendment section 1.1.2, the
                // `abandoned` transition). `adminActorId` is the route's OWN authenticated actor
                // id (already RBAC-gated by `withPermission('attendance:admin', ...)` at the
                // call site) — never a request-body-supplied identity — matching the SAME
                // P1-4 discipline `admin_run`'s scheduled-run initiator already follows.
                abandonScheduledRun: async (input: {
                  orgId: string
                  runId: string
                  adminActorId: string
                  reasonCode: string
                }) =>
                  abandonScheduledRunOnceV1(
                    poolManager.get().getInternalPool(),
                    input as unknown as AttendanceScheduledRunAdminAbandonInputV1,
                  ),
                // W4C-3a: values-free V1 legacy-plan processor. Plugin supplies
                // only jobId; core owns SERIALIZABLE assembly and fixed effects.
                processLegacyImportPlan: async (input: { jobId: string }) => {
                  const jobId =
                    typeof input === 'object' &&
                    input !== null &&
                    typeof input.jobId === 'string'
                      ? input.jobId
                      : ''
                  const processor = createAttendanceLegacyPlanProcessorV1({
                    acquireConnection: async () => {
                      const client = await poolManager
                        .get()
                        .getInternalPool()
                        .connect()
                      return { client: createAttendanceLegacyPlanCommitConnectionV1(client), release: (error?: Error) => client.release(error) }
                    },
                  })
                  return processor.processLegacyImportPlanV1(jobId)
                },
                reserveLegacyImportPlan: async (input) => {
                  const host = createAttendanceLegacyPlanReservationHostV1({
                    acquireConnection: async () => {
                      const client = await poolManager
                        .get()
                        .getInternalPool()
                        .connect()
                      return { client: createAttendanceLegacyPlanCommitConnectionV1(client), release: (error?: Error) => client.release(error) }
                    },
                  })
                  return host.reserveLegacyImportPlanV1(input)
                },
                // W4C-3a P06: least-privilege sync commit. Plugin supplies the
                // prepareOnly plan; core owns the independent SERIALIZABLE
                // source/effect transaction (no V1 job/plan/terminal DML).
                commitSyncImportPlan: async (input) => {
                  const host = createAttendanceSyncImportHostV1({
                    acquireConnection: async () => {
                      const client = await poolManager
                        .get()
                        .getInternalPool()
                        .connect()
                      return { client, release: (error?: Error) => client.release(error) }
                    },
                  })
                  return host.commitSyncImportPlanV1(input)
                },
                buildImportAttributionFreeze:
                  buildAttendanceImportAttributionFreezeV1,
                buildImportPolicySourceProof:
                  buildAttendanceImportPolicySourceProofV1,
                buildLegacyImportReservationLockWitness: (input: {
                  orgId: string
                  idempotencyKey: string
                }) => {
                  let orgKey: ReturnType<
                    typeof parseCanonicalAttendanceRolloutOrgKeyV1
                  >
                  try {
                    orgKey = parseCanonicalAttendanceRolloutOrgKeyV1(
                      input?.orgId,
                    )
                  } catch (error) {
                    if (
                      error instanceof AttendanceW4IdentityError &&
                      error.code === 'W4C0_ROLLOUT_ORG_KEY_INVALID'
                    ) {
                      return null
                    }
                    throw error
                  }
                  const legacyKey =
                    parseCanonicalAttendanceLegacyIdempotencyKeyV1({
                      orgId: orgKey,
                      idempotencyKey: input?.idempotencyKey,
                    })
                  return {
                    rolloutKey:
                      buildAttendanceCalculationRolloutAdvisoryKey(
                        orgKey,
                      ).toString(),
                    legacyIdempotencyKey:
                      buildAttendanceLegacyIdempotencyAdvisoryKey(
                        legacyKey,
                      ).toString(),
                    helperWaitMs: W4_ADVISORY_HELPER_WAIT_MS,
                    transactionLockTimeoutMs:
                      W4_TRANSACTION_LOCK_TIMEOUT_MS,
                  }
                },
                // W4C-3b P12 (lock §4.2 / §7.2 / §12.5 / OD-W4C-33):
                // least-privilege immutable request snapshot plumbing.
                // Plugin supplies the existing request transaction client;
                // core owns closed payload fingerprint, append, and terminal
                // binding. No calculation/outbox/cancellation (P13/P14).
                appendRequestCalculationSnapshotOnCreate: (
                  input: Parameters<typeof appendAttendanceRequestCreateSnapshotV1>[0],
                ) => appendAttendanceRequestCreateSnapshotV1(input),
                appendRequestCalculationSnapshotOnEdit: (
                  input: Parameters<typeof appendAttendanceRequestEditSnapshotV1>[0],
                ) => appendAttendanceRequestEditSnapshotV1(input),
                lockRequestSnapshotBeforeTerminalDecision: (
                  input: Parameters<
                    typeof lockAttendanceRequestSnapshotBeforeTerminalDecisionV1
                  >[0],
                ) => lockAttendanceRequestSnapshotBeforeTerminalDecisionV1(input),
                bindRequestSnapshotOnTerminalDecision: (
                  input: Parameters<typeof bindAttendanceRequestTerminalSnapshotV1>[0],
                ) => bindAttendanceRequestTerminalSnapshotV1(input),
                buildRequestCalculationPayloadFromRequestRow:
                  buildAttendanceRequestCalculationPayloadFromRequestRowV1,
                computeRequestPayloadFingerprint:
                  computeAttendanceRequestPayloadFingerprintV1,
                buildUnsupportedRequestAttributionSnapshot:
                  buildUnsupportedRequestAttributionSnapshotV1,
                requestSnapshotTerminalBindingMetaKey:
                  W4C3B_REQUEST_SNAPSHOT_TERMINAL_BINDING_META_KEY,
              }
            : undefined,
        // W4C-3a P11/P23: separate least-privilege rollback port. The CJS
        // plugin can submit only authenticated request identity + batch id;
        // core owns target discovery, authorization, ids, locks and DML.
        attendanceImportRollback:
          manifest.name === 'plugin-attendance'
            ? createAttendanceImportRollbackBoundaryV1({
                acquireConnection: async () => {
                  const client = await poolManager.get().getInternalPool().connect()
                  return { client, release: (error?: Error) => client.release(error) }
                },
              })
            : undefined,
        automationRegistry,
        rbacProvisioning,
        platformAppInstances,
        keepOrgMembers: manifest.name === 'plugin-after-sales'
          ? (projectId: string, tenantId: string, userIds: readonly string[]) =>
              keepMembersOfAfterSalesProject((sql, params) => poolManager.get().query(sql, params), projectId, tenantId, userIds)
          : undefined,
        // 列映射副驾: the governed AI boundary for plugin-integration-core ONLY. The plugin's
        // schema-mapping copilot calls `governedAi.suggest({ dataClass: 'business', ... })`; the
        // boundary enforces local-only routing for business data. Absent for every other plugin.
        governedAi: manifest.name === 'plugin-integration-core' ? new GovernedAiService() : undefined,
        // 按项目导出物料 Excel: the xlsx buffer builder for plugin-integration-core ONLY. The plugin's
        // new prep-lines/export route calls `stockPreparationXlsxExport.buildWorkbookBuffer(...)`;
        // absent for every other plugin.
        stockPreparationXlsxExport: manifest.name === 'plugin-integration-core'
          ? { buildWorkbookBuffer: buildStockPreparationExportWorkbookBuffer, datesFor: stockPreparationExportDates }
          : undefined,
        stockPreparationProjectWriterActivity: manifest.name === 'plugin-integration-core'
          ? createStockPreparationProjectWriterActivity(() => poolManager.getStockPreparationActivityPool().getInternalPool())
          : undefined,
        stockPreparationProjectDeleteAuthority: manifest.name === 'plugin-integration-core'
          ? authorizeStockPreparationProjectDeleteWithin
          : undefined,
        // 一线看得见自己工厂的项目: the tenant PRINCIPAL DIRECTORY for plugin-integration-core ONLY.
        // The plugin's first tenant-scoped VALUE-BEARING read (the operator project directory, which
        // carries the caller's own project numbers and names) must not accept `req.user.tenantId` as
        // proof of tenancy — hydrateAuthenticatedUser copies the `x-tenant-id` HEADER onto that field
        // when the verified token carried no claim. This narrow port lets the plugin ask the host to
        // vouch for the (user, tenant) pairing instead, submitting two identity strings and receiving
        // one boolean; the host keeps the table, the SQL and the pool. Absent for every other plugin,
        // and REQUIRED (not fail-open) by the one read that uses it.
        tenantPrincipalDirectory: integrationDirectory?.tenantPrincipalDirectory,
        stockPreparationSelectedDispatchHost: selectedDispatch?.port,
        // Whose sheets a job uses, for plugin-integration-core ONLY: the records API knows that the plugin owns a sheet, not
        // for which organization.
        multitableSheetOrgAuthority: integrationDirectory
          ? createPluginSheetOrgAuthority((sql, params) => poolManager.get().query(sql, params) as ReturnType<QueryFn>, integrationDirectory.query)
          : undefined,
        // 备料按部门列写权限: the per-column WRITE-scope port for plugin-integration-core ONLY. The
        // plugin declares "this ROLE may NOT WRITE this column" and the host writes the ONE table the
        // grid's write gate actually reads (`field_permissions`). WRITE-only by construction — it
        // cannot restrict READ, because 采购 and 仓库 must keep seeing the production band and each
        // other's responses (see the service file's load-bearing property).
        //
        // THIS CAPABILITY CAN DELETE A PERMISSION ROW. Additive by default — with no `reconcile`
        // region the call only upserts and emits no DELETE at all. With one, the same transaction
        // also retires this PACK's own still-denying rows inside the declared (columns × roles)
        // rectangle, bounded five ways: the target sheet only; this pack's provenance marker, PLUS
        // the pack-less legacy marker ONLY when the caller proves (from the install ledger) that
        // this pack is the sheet's only pack — a row an operator authored and a sibling pack's row
        // are outside the predicate either way; `read_only = true` only; inside the declared region
        // only; and never a row the same call just wrote. The statement's row set is then CHECKED
        // against the same classification the rehearsal ran, and a mismatch aborts the transaction.
        // It exists because upsert-only silently locks a column for EVERY declared role the moment a
        // revision moves that column's owner. Removals are returned, never silent. Broad removal
        // remains an operator action on PUT /sheets/:sheetId/field-permissions. The one thing it
        // cannot see: an operator edit made BEFORE that route started stamping `operator:<actorId>`
        // left the pack's marker on the row, so such a row is indistinguishable from installer
        // output. Absent for every other plugin.
        stockPreparationFieldPermissions: manifest.name === 'plugin-integration-core'
          ? new StockPreparationFieldPermissionsService()
          : undefined,
        // 备料「成员与权限」(S5b, register R-39): the narrow members port for plugin-integration-core
        // ONLY — create / update server-generated `stock-prep_c_…` roles (never `_admin`, never a
        // built-in, never outside the namespace), `stock-prep:*` codes only and within the grantor's own,
        // project-sheet scope through the plugin's G1 call and within what the grantor can write, every
        // change audited. Platform admin or the `stock-prep` delegated admin only; behind the default-OFF
        // STOCK_PREP_MEMBERS_PAGE_ENABLED. Absent for every other plugin.
        stockPreparationMembers: manifest.name === 'plugin-integration-core'
          ? createStockPrepMembersHostPort()
          : undefined,
        // 通知下一步: the DingTalk notification seam for plugin-integration-core ONLY. The plugin's
        // handoff advance route calls `stockPreparationHandoffNotifier.sendToDestinations({ destinationIds,
        // title, body })`; this wraps the EXISTING group-destination machinery
        // (multitable/dingtalk-group-destination-service.ts) rather than giving the plugin a DingTalk
        // client or a new dependency of its own. GROUP-ONLY: the group robot webhook is the only send
        // path here that works without an automation-rule record context, and there is no per-person
        // 待办 to ride. Absent for every other plugin; absent entirely, the handoff still moves the turn
        // and reports `not_configured`.
        stockPreparationHandoffNotifier: manifest.name === 'plugin-integration-core'
          ? { sendToDestinations: sendStockPreparationHandoffNotification }
          : undefined,
        // Secret-bearing SQL Server projection for the sealed snapshot runtime. Keep this as a
        // separate, plugin-scoped capability; the ordinary dataSources facade never carries
        // credentials, and every other plugin receives no capability at all.
        dataSourceSealedSnapshotConnections:
          manifest.name === 'plugin-integration-core'
            ? createDataSourceSealedSnapshotConnectionFacade(getDataSourceManager)
            : undefined,
        // Registration only: actual user identity reaches this runtime through
        // the host JWT router, never plugin communication or caller claims.
        yidaOwnerRuntime: manifest.name === 'plugin-integration-core'
          ? this.yidaOwnerRuntime.createPluginCapability()
          : undefined,
        yidaInitializationRuntime: manifest.name === 'plugin-integration-core'
          ? this.yidaInitializationRuntime.createPluginCapability()
          : undefined,
        yidaConnectionTestRuntime: manifest.name === 'plugin-integration-core'
          ? this.yidaConnectionTestRuntime.createPluginCapability()
          : undefined,
        yidaReconciliationRuntime: manifest.name === 'plugin-integration-core'
          ? this.yidaReconciliationRuntime.createPluginCapability()
          : undefined,
        // R-69 1b-ii: the IntegrationRunPort registration (plugin → host, like workdayCalendar), for
        // plugin-integration-core ONLY. Owner-tracked inside core/integration-run-port.ts (no server field);
        // unbound again in cleanupPluginRuntimeRegistrations. The core run_integration_job action fails closed
        // (`port_inactive`) while nothing is bound. Dry-run only; R-69 is OPEN.
        integrationRun: manifest.name === 'plugin-integration-core'
          ? {
              register: (port: IntegrationRunPort) => {
                const unbind = registerIntegrationRunPort(pluginName, port)
                this.logger.info(`IntegrationRunPort bound by plugin: ${pluginName}`)
                return unbind
              },
            }
          : undefined,
        // iPaaS S1-b: the ConnectionCallPort registration, same direction and scope as integrationRun. Dormant:
        // nothing in core calls the bound port yet.
        connectionCall: manifest.name === 'plugin-integration-core'
          ? {
              register: (port: ConnectionCallPort) => {
                const unbind = registerConnectionCallPort(pluginName, port)
                this.logger.info(`ConnectionCallPort bound by plugin: ${pluginName}`)
                return unbind
              },
            }
          : undefined,
        // R-69 1c: the integration.run_finished PUBLISH port (plugin → host), for plugin-integration-core ONLY.
        // Closed key-set validation, the switch and the sink live in core/integration-run-events.ts (no server
        // field); origin 'plugin' may never publish a `triggeredBy: 'automation'` summary (the action layer owns
        // those). Never throws: the plugin's run result is never changed by its summary.
        integrationRunEvents: manifest.name === 'plugin-integration-core'
          ? { publish: (summary: unknown, route: unknown) => publishIntegrationRunFinished(summary, route, 'plugin') }
          : undefined,
        multitableSheetReadAuthority: manifest.name === 'plugin-integration-core'
          ? createPluginSheetReadAuthority((sql, params) => poolManager.get().query(sql, params) as ReturnType<QueryFn>)
          : undefined,
        security: this.pluginRuntimeSecurityService,
      } as unknown as import('./types/plugin').PluginServices,
      storage,
      config: resolvePluginRuntimeConfig(manifest.name),
      communication,
      logger: new Logger(`Plugin:${manifest.name}`),
    }
  }

  private setPluginRuntimeState(name: string, status: PluginRuntimeState['status'], error?: string): PluginRuntimeState {
    const lastAttempt = new Date().toISOString()
    const state: PluginRuntimeState = { status, lastAttempt }
    if (error) state.error = error
    this.pluginStatus.set(name, state)
    return state
  }

  private ensurePluginInstance(loaded: LoadedPlugin): PluginLifecycle | null {
    let pluginInstance: PluginLifecycle | null = loaded.plugin
    if (typeof pluginInstance === 'function') {
      const proto = (pluginInstance as { prototype?: { activate?: unknown; deactivate?: unknown } }).prototype
      if (proto && (typeof proto.activate === 'function' || typeof proto.deactivate === 'function')) {
        pluginInstance = new (pluginInstance as new () => PluginLifecycle)()
        loaded.plugin = pluginInstance
      }
    }
    return pluginInstance
  }

  private async activatePluginInstance(name: string, loaded: LoadedPlugin): Promise<PluginRuntimeState> {
    const pluginInstance = this.ensurePluginInstance(loaded)
    if (!pluginInstance || typeof pluginInstance.activate !== 'function') {
      return this.setPluginRuntimeState(name, 'inactive')
    }

    if (name === 'plugin-integration-core') {
      const yidaDrain = this.yidaOwnerRuntime.deactivate()
      const initializationDrain = this.yidaInitializationRuntime.deactivate()
      const connectionTestDrain = this.yidaConnectionTestRuntime.deactivate()
      const reconciliationDrain = this.yidaReconciliationRuntime.deactivate()
      const drains = await Promise.allSettled([yidaDrain, initializationDrain, connectionTestDrain, reconciliationDrain])
      if (drains.some(result => result.status === 'rejected')) throw new Error('INTEGRATION_RUNTIME_DRAIN_UNAVAILABLE')
    }
    this.cleanupPluginRuntimeRegistrations(name)
    try {
      const context = this.createPluginContext(loaded)
      await pluginInstance.activate(context)
      // plugin-elearning's activate() returns before registering any route, service or timer while
      // its master switch is off (plugins/plugin-elearning/index.cjs, same exact-'true' rule as
      // isElearningEnabled). Call that what it is -- loaded, inactive -- instead of 'active'.
      if (name === 'plugin-elearning' && !isElearningEnabled(process.env)) {
        return this.setPluginRuntimeState(name, 'inactive')
      }
      return this.setPluginRuntimeState(name, 'active')
    } catch (error) {
      if (name === 'plugin-integration-core') {
        const yidaDrain = this.yidaOwnerRuntime.deactivate()
        const initializationDrain = this.yidaInitializationRuntime.deactivate()
        const connectionTestDrain = this.yidaConnectionTestRuntime.deactivate()
        const reconciliationDrain = this.yidaReconciliationRuntime.deactivate()
        const drains = await Promise.allSettled([yidaDrain, initializationDrain, connectionTestDrain, reconciliationDrain])
        if (drains.some(result => result.status === 'rejected')) throw new Error('INTEGRATION_RUNTIME_DRAIN_UNAVAILABLE')
      }
      const message = error instanceof Error ? error.message : String(error)
      this.logger.error(`Plugin activation failed: ${name}`, error as Error)
      this.cleanupPluginRuntimeRegistrations(name)
      return this.setPluginRuntimeState(name, 'failed', message)
    }
  }

  private async activatePluginByName(name: string): Promise<PluginRuntimeState> {
    this.disabledPlugins.delete(name)
    const loaded = this.pluginLoader.get(name)
    if (!loaded) {
      return this.setPluginRuntimeState(name, 'failed', 'Plugin not loaded')
    }
    return this.activatePluginInstance(name, loaded)
  }

  private async deactivatePluginByName(name: string): Promise<PluginRuntimeState> {
    if (name === 'plugin-integration-core') {
      const yidaDrain = this.yidaOwnerRuntime.deactivate()
      const initializationDrain = this.yidaInitializationRuntime.deactivate()
      const connectionTestDrain = this.yidaConnectionTestRuntime.deactivate()
      const reconciliationDrain = this.yidaReconciliationRuntime.deactivate()
      const drains = await Promise.allSettled([yidaDrain, initializationDrain, connectionTestDrain, reconciliationDrain])
      if (drains.some(result => result.status === 'rejected')) throw new Error('INTEGRATION_RUNTIME_DRAIN_UNAVAILABLE')
    }
    const loaded = this.pluginLoader.get(name)
    if (!loaded) {
      this.disabledPlugins.add(name)
      return this.setPluginRuntimeState(name, 'inactive')
    }

    const pluginInstance = this.ensurePluginInstance(loaded)
    let deactivationError: string | undefined
    if (pluginInstance && typeof pluginInstance.deactivate === 'function') {
      try {
        await pluginInstance.deactivate()
      } catch (error) {
        deactivationError = error instanceof Error ? error.message : String(error)
        this.logger.error(`Plugin deactivation failed: ${name}`, error as Error)
      }
    }

    this.cleanupPluginRuntimeRegistrations(name)
    this.disabledPlugins.add(name)
    if (deactivationError) {
      return this.setPluginRuntimeState(name, 'failed', deactivationError)
    }
    return this.setPluginRuntimeState(name, 'inactive')
  }

  private async refreshDisabledPluginsFromRegistry(): Promise<void> {
    try {
      const pool = poolManager.get()
      const result = await pool.query<{ name: string }>(
        `SELECT name FROM plugin_registry WHERE status = $1`,
        ['disabled']
      )
      this.disabledPlugins = new Set(result.rows.map(row => row.name))
    } catch (error) {
      // Skip activation in the enclosing plugin block, even before startup rolls back.
      if (this.recordStartupDatabaseLoss('disabled plugin registry', error)) throw error
      if (isDatabaseSchemaError(error)) {
        return
      }
      this.logger.warn('Failed to load plugin registry status; continuing without registry overrides', error as Error)
    }
  }

  private async activateLoadedPlugins(): Promise<void> {
    const plugins = this.pluginLoader.getPlugins()
    for (const [name, loaded] of plugins) {
      if (this.disabledPlugins.has(name)) {
        this.setPluginRuntimeState(name, 'inactive')
        continue
      }
      await this.activatePluginInstance(name, loaded)
    }
  }

  /**
   * 获取服务器地址
   */
  getAddress() {
    return this.httpServer.address()
  }

  /** Register signal handlers only for real runtime, not test runners (the normal and the fenced start share it). */
  private registerProcessSignals(): void {
    if (this.manageProcessSignals && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      process.on('SIGTERM', () => this.stopForSignal('SIGTERM'))
      process.on('SIGINT', () => this.stopForSignal('SIGINT'))
    }
  }

  private stopForSignal(signal: 'SIGTERM' | 'SIGINT'): void {
    void this.stop(signal).then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }

  /**
   * 停止服务器
   */
  stop(signal = 'SIGTERM'): Promise<void> {
    this.stopPromise ??= this.stopOnce(signal).finally(() => this.clientConnectionShutdown.finish())
    return this.stopPromise
  }

  private closeHttpServerForShutdown(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      try {
        if (!this.httpServer.listening) {
          resolve()
          return
        }
        this.httpServer.close((error?: Error) => {
          if (error) {
            reject(new Error('HTTP_SERVER_DRAIN_FAILED'))
            return
          }
          this.logger.info('HTTP server closed')
          resolve()
        })
      } catch {
        reject(new Error('HTTP_SERVER_DRAIN_FAILED'))
      }
    })
  }

  /** Internal operator composition only; no route, timer or caller-supplied storage path. */
  async retireExpiredRecoveryAttachmentStage(objectId: string): Promise<void> {
    if (this.stopPromise) throw new Error('RECOVERY_ARCHIVE_ATTACHMENT_CLEANUP_REFUSED')
    await this.recoveryArchiveApplication.retireExpiredAttachmentStage(objectId)
  }

  private async waitForShutdownBarrier(
    tasks: Array<Promise<unknown>>,
    failureCode: string,
    timeoutMessage: string,
  ): Promise<void> {
    let timeout: NodeJS.Timeout | null = null
    const settled = Promise.allSettled(tasks).then((results) => {
      if (results.some((result) => result.status === 'rejected')) {
        throw new Error(failureCode)
      }
    })
    try {
      await Promise.race([
        settled,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            this.logger.warn(timeoutMessage)
            reject(new Error(failureCode))
          }, 10_000)
        }),
      ])
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  }

  private observeShutdownTask<T>(task: Promise<T>): Promise<T> {
    // Some producer drains can reject before the recovery worker finishes and before the shared
    // allSettled barrier is installed. Observe immediately without changing the original promise,
    // so the later barrier still sees and propagates the rejection as a values-free failure code.
    void task.catch(() => undefined)
    return task
  }

  /**
   * R-69 1b-ii (design baseline v2.3 §10.2.3 step 9 / T12): the run_integration_job continuations that outlive
   * their step — a port call still running after a `timeout_unsettled` early return, its heartbeat and its
   * eventual fenced Tx B — are drained on the FINAL shutdown barrier (SHUTDOWN_TIMEOUT; on timeout stop()
   * rejects, the pool is left open and stopForSignal exits 1 — #6747's verified fact), never on the earlier
   * producer barrier and never as a background task outside stopOnce. Resolves at once (and creates no timer)
   * when there is no automation service or it predates this drain (test doubles).
   */
  private drainIntegrationJobsForShutdown(): Promise<void> {
    const service = this.automationService as { drainIntegrationJobs?: () => Promise<void> } | undefined
    if (!service || typeof service.drainIntegrationJobs !== 'function') return Promise.resolve()
    return service.drainIntegrationJobs()
  }

  /**
   * The client connections still open at the stop (lifecycle/client-connection-shutdown.ts). Called
   * right after the listener closed, in the same synchronous step; the server is read at this time
   * because tests replace it. Without a precondition the transports are closed at once.
   */
  private closeClientConnectionsForShutdown(yjsDocumentsStopping?: Promise<unknown>): ClientConnectionStop {
    return this.clientConnectionShutdown.begin({
      httpServer: this.httpServer,
      closeTransports: () => this.closeRealtimeTransportsForShutdown(),
      precondition: yjsDocumentsStopping,
    })
  }

  /** Both realtime servers: every transport gets its standard close. A failure is logged without values. */
  private closeRealtimeTransportsForShutdown(): number {
    let closed = 0
    try {
      closed += this.injector.get(ICollabService).closeTransportsForShutdown()
    } catch {
      this.logger.warn('Collaboration transport close at shutdown failed')
    }
    try {
      closed += this.metricsStreamService?.closeTransportsForShutdown() ?? 0
    } catch {
      this.logger.warn('Metrics stream transport close at shutdown failed')
    }
    return closed
  }

  private async stopOnce(signal: string): Promise<void> {
    this.multiOrgFence.stop()
    // Latch/abort synchronously, then await below before DB teardown. PluginLoader
    // unloadAll does not await its hooks and is not an adequate draining barrier.
    // The realtime record documents stop in the first stretch, next to the other drains and not
    // behind them: nothing more is taken in from this statement on, and the documents that can be
    // given up are given up while the pools are open. It has a limit of its own, shorter than the
    // barrier below that waits for it.
    const yjsDocumentsStopping = this.stopYjsDocuments?.()
    const yjsDocumentsStop = this.observeShutdownTask(
      (yjsDocumentsStopping ?? Promise.resolve('done' as const)).then((outcome) => {
        if (outcome !== 'done') this.logger.warn(`Realtime record documents did not stop in order (${outcome}); what was not given up is taken over by the next process`)
      }),
    )
    this.stopYjsDocuments = undefined
    const yidaOwnerDrain = this.observeShutdownTask(this.yidaOwnerRuntime.stop())
    const yidaInitializationDrain = this.observeShutdownTask(this.yidaInitializationRuntime.stop())
    const yidaConnectionTestDrain = this.observeShutdownTask(this.yidaConnectionTestRuntime.stop())
    const yidaReconciliationDrain = this.observeShutdownTask(this.yidaReconciliationRuntime.stop())
    this.logger.info(`Received ${signal}, shutting down gracefully...`)

    // Close every approval-completion producer admission synchronously. Their drains run while the
    // completion listeners remain attached, so a terminal event emitted by already-admitted work is not lost.
    const approvalProducerDrains: Array<Promise<unknown>> = []
    approvalProducerDrains.push(this.observeShutdownTask(this.closeHttpServerForShutdown()))
    if (this.stopHandoffFlowRecovery) {
      approvalProducerDrains.push(this.observeShutdownTask(this.stopHandoffFlowRecovery()))
      this.stopHandoffFlowRecovery = undefined
    }
    // Right after the listener closed: fence new requests, then end the remaining client connections
    // once the documents have drained, within the connection cap. Clear timers on every exit.
    const clientConnections = this.closeClientConnectionsForShutdown(yjsDocumentsStopping)
    approvalProducerDrains.push(this.observeShutdownTask(stopApprovalSlaScheduler()))
    if (this.automationService) {
      approvalProducerDrains.push(this.observeShutdownTask(this.automationService.stopProducerAdmissions()))
    }
    if (this.approvalProjectionSweepScheduler) {
      approvalProducerDrains.push(this.observeShutdownTask(this.approvalProjectionSweepScheduler.stop()))
    }
    if (this.durableDeliveryLoop) {
      approvalProducerDrains.push(this.observeShutdownTask(this.durableDeliveryLoop.stop()))
    }
    if (this.stopApprovalPersonalNoticeWorker) {
      approvalProducerDrains.push(this.observeShutdownTask(this.stopApprovalPersonalNoticeWorker()))
      this.stopApprovalPersonalNoticeWorker = undefined
    }
    if (this.stopDingTalkTodoMirrorWorker) {
      approvalProducerDrains.push(this.observeShutdownTask(this.stopDingTalkTodoMirrorWorker()))
      this.stopDingTalkTodoMirrorWorker = undefined
    }
    if (this.dingtalkInteractiveCardStreamWorker) {
      approvalProducerDrains.push(
        this.observeShutdownTask(
          this.dingtalkInteractiveCardStreamWorker.shutdown().then((status) => {
            if (status.state === 'failed') throw new Error('DINGTALK_CARD_STREAM_DRAIN_FAILED')
          }),
        ),
      )
    }

    try {
      await this.stopElearningMediaWorkers?.()
    } catch {
      this.logger.warn('elearning_media_workers_stop_failed')
    }
    this.stopElearningMediaWorkers = undefined

    let recoveryArchiveWorkerDrained = false
    let recoveryArchiveWorkerStopFailed = false
    try {
      // This must finish before the pool-close task is even created: an in-flight chunk may still
      // be completing its transaction while the worker loop drains.
      await this.recoveryArchiveApplication.stopWorker()
      recoveryArchiveWorkerDrained = true
    } catch {
      recoveryArchiveWorkerStopFailed = true
      this.logger.warn('Recovery archive restore worker stop failed')
    }

    let approvalCompletionBarrierFailed = false
    try {
      await this.waitForShutdownBarrier(
        approvalProducerDrains,
        'APPROVAL_COMPLETION_SHUTDOWN_BARRIER_FAILED',
        'Approval completion producer drain timeout',
      )
      if (this.automationService) {
        await this.waitForShutdownBarrier(
          [this.automationService.drainTransitiveCompletionProducers()],
          'APPROVAL_COMPLETION_SHUTDOWN_BARRIER_FAILED',
          'Approval completion transitive producer drain timeout',
        )
      }

      // No producer can add another completion callback after this point. Detach only IDs owned by
      // these consumers, then drain callbacks that were admitted before the synchronous detach.
      this.automationService?.detachCompletionConsumers()
      this.approvalProjectionService?.unsubscribe(eventBus)
      this.recordApprovalCompletionSubscription?.detach()
      this.dingtalkTodoMirrorSubscription?.detach()
      const approvalSinkDrains: Array<Promise<unknown>> = []
      if (this.automationService) approvalSinkDrains.push(this.automationService.drainCompletionConsumers())
      if (this.approvalProjectionService) approvalSinkDrains.push(this.approvalProjectionService.drainCompletionHandlers())
      if (this.recordApprovalCompletionSubscription) approvalSinkDrains.push(this.recordApprovalCompletionSubscription.drain())
      if (this.dingtalkTodoMirrorSubscription) approvalSinkDrains.push(this.dingtalkTodoMirrorSubscription.drain())
      await this.waitForShutdownBarrier(
        approvalSinkDrains,
        'APPROVAL_COMPLETION_SHUTDOWN_BARRIER_FAILED',
        'Approval completion sink drain timeout',
      )
      this.automationServiceReady = false
      setAutomationServiceInstance(null)
    } catch {
      approvalCompletionBarrierFailed = true
      this.logger.warn('APPROVAL_COMPLETION_SHUTDOWN_BARRIER_FAILED')
    }

    const shutdownTasks: Promise<void>[] = [yjsDocumentsStop, yidaOwnerDrain, yidaInitializationDrain, yidaConnectionTestDrain, yidaReconciliationDrain]
    // R-69 1b-ii: integration-job continuations (port call, heartbeat, Tx B) ride the FINAL barrier (T12).
    shutdownTasks.push(this.observeShutdownTask(this.drainIntegrationJobsForShutdown()))

    // 0. Stop background tasks
    shutdownTasks.push(Promise.resolve().then(() => {
      try {
        this.stopOperationAuditRetention?.()
      } catch (err) {
        this.logger.warn(`Operation audit retention stop error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }))
    shutdownTasks.push(Promise.resolve().then(() => {
      try {
        this.stopAuditPartitionEnsure?.()
      } catch (err) {
        this.logger.warn(`Audit log partition ensure stop error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }))
    shutdownTasks.push(Promise.resolve().then(() => {
      try {
        this.stopMetaRevisionRetention?.()
        this.stopMultitableAttachmentCleanup?.()
      } catch (err) {
        this.logger.warn(`Multitable attachment cleanup stop error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }))
    shutdownTasks.push(Promise.resolve().then(() => {
      try {
        this.stopFilesOrphanBlobRetention?.()
      } catch (err) {
        this.logger.warn(`Files orphan blob retention stop error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }))
    shutdownTasks.push(Promise.resolve().then(() => {
      try {
        this.stopMultitableAttachmentBlobPurge?.()
      } catch (err) {
        this.logger.warn(`Multitable attachment blob purge sweep stop error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }))
    // This task must settle before pool.end(). The bounded shutdown barrier below clears its timeout on
    // success and rejects on a real timeout, leaving the pool open instead of reporting a false completion.
    shutdownTasks.push(Promise.resolve().then(async () => {
      try {
        await this.stopNotificationRetention?.()
        this.stopNotificationRetention = undefined
      } catch (err) {
        this.logger.warn(`Notification retention stop error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }))
    shutdownTasks.push(Promise.resolve().then(async () => {
      try {
        // stop awaits any in-flight GC/purge/reconcile tick before the pool closes.
        await this.stopApprovalAttachmentWorkers?.()
        this.stopApprovalAttachmentWorkers = undefined
      } catch (err) {
        this.logger.warn(`Approval attachment workers stop error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }))
    shutdownTasks.push(Promise.resolve().then(() => {
      try {
        if (this.yjsCleanupTimer) {
          clearInterval(this.yjsCleanupTimer)
          this.yjsCleanupTimer = undefined
        }
      } catch (err) {
        this.logger.warn(`Yjs cleanup timer stop error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }))

    // 0a. Stop realtime protection timers and its listener.
    if (this.realtimeProtection) {
      const realtimeProtection = this.realtimeProtection
      this.realtimeProtection = undefined
      realtimeProtection.connections.dispose()
      shutdownTasks.push(realtimeProtection.protection.stop().catch((err) => {
        this.logger.warn(`Realtime protection stop error: ${err instanceof Error ? err.message : String(err)}`)
      }))
    }

    // 0b. Shut down MetricsStreamService
    if (this.metricsStreamService) {
      shutdownTasks.push(
        this.metricsStreamService.shutdown().catch((err) => {
          this.logger.warn(`MetricsStreamService shutdown error: ${err instanceof Error ? err.message : String(err)}`)
        }) as Promise<void>,
      )
    }


    // 3. Unload plugins gracefully
    shutdownTasks.push((async () => {
      try {
        await this.pluginLoader.unloadAll()
        this.logger.info('Plugins unloaded')
      } catch (err) {
        this.logger.warn(`Plugin unload error: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    // 4. Shutdown observability SDK if enabled
    if (this.observabilityShutdown) {
      shutdownTasks.push((async () => {
        try {
          await this.observabilityShutdown?.()
          this.logger.info('Observability shutdown complete')
        } catch (err) {
          this.logger.warn(`Observability shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })())
    }

    if (this.stopHandoffNoticeRecovery) shutdownTasks.push(this.stopHandoffNoticeRecovery())

    shutdownTasks.push((async () => {
      try {
        await stopDirectorySyncScheduler()
        this.logger.info('Directory sync scheduler stopped')
      } catch (err) {
        this.logger.warn(`Directory sync scheduler shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    shutdownTasks.push((async () => {
      try {
        stopAttendanceScheduler()
      } catch (err) {
        this.logger.warn(`Attendance scheduler shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    // Task scheduler: waits for its tick in flight at most 8 s, inside the 10 s barrier below, so
    // the pool is still open while that tick finishes.
    shutdownTasks.push((async () => {
      try {
        await stopTaskScheduler()
      } catch (err) {
        this.logger.warn(`Task scheduler shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    // BPMN workflow engine's `node-cron` minute poller (see `routes/workflow.ts` /
    // `BPMNWorkflowEngine.shutdown()`; env-gated OFF by default via
    // `ENABLE_BPMN_TIMER_POLLER`, see `bpmnTimerPollerConfig.ts`): previously only stopped
    // on a real OS SIGTERM, never reached from a direct `.stop()` call (the common path in
    // tests) — leaving it to keep querying the DB pool this same `stop()` closes just
    // above. `BPMNWorkflowEngine.shutdown()` itself awaits any in-flight poller tick,
    // which is the actual race-closing guarantee this needs.
    shutdownTasks.push((async () => {
      try {
        await shutdownWorkflowEngine()
      } catch (err) {
        this.logger.warn(`Workflow engine shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    // Symmetric to the above (P3-a, #4783 review): `routes/workflow-designer.ts`
    // constructs its OWN independent `BPMNWorkflowEngine` instance (lazily, on first
    // designer-route call), which the shutdown call above does not reach. Same
    // env-gated poller, same in-flight-tick drain guarantee via
    // `BPMNWorkflowEngine.shutdown()`, and equally safe to call when never initialized.
    shutdownTasks.push((async () => {
      try {
        await shutdownWorkflowDesignerEngine()
      } catch (err) {
        this.logger.warn(`Workflow designer engine shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    shutdownTasks.push((async () => {
      try {
        stopWebhookRetryScheduler()
      } catch (err) {
        this.logger.warn(`Webhook retry scheduler shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    shutdownTasks.push((async () => {
      try {
        stopLedgerRetentionScheduler()
      } catch (err) {
        this.logger.warn(`Ledger retention scheduler shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    shutdownTasks.push((async () => {
      try {
        stopDingTalkGroupDeliveryRetentionScheduler()
      } catch (err) {
        this.logger.warn(`DingTalk group-delivery retention scheduler shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    shutdownTasks.push((async () => {
      try {
        stopDingTalkCardPersonDeliveryRetentionScheduler()
      } catch (err) {
        this.logger.warn(`DingTalk approval-card/person delivery retention scheduler shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    shutdownTasks.push((async () => {
      try {
        stopUserRecycleSweeper()
      } catch (err) {
        this.logger.warn(`User recycle sweeper shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    // 4. Destroy API Gateway resources (only if one was constructed during start()).
    shutdownTasks.push((async () => {
      try {
        if (this.apiGateway) {
          this.apiGateway.destroy()
          this.logger.info('API Gateway resources released')
        }
      } catch (err) {
        this.logger.warn(`API Gateway cleanup error: ${err instanceof Error ? err.message : String(err)}`)
      }
    })())

    await this.waitForShutdownBarrier(
      shutdownTasks,
      'SHUTDOWN_TIMEOUT',
      'Shutdown timeout; database pool left open',
    ).catch((error: unknown) => {
      clientConnections.finish()
      throw error
    })
    // Every later exit, thrown or not, comes after this point.
    clientConnections.finish()

    if (recoveryArchiveWorkerStopFailed) {
      throw new Error('RECOVERY_ARCHIVE_RESTORE_WORKER_STOP_FAILED')
    }
    if (approvalCompletionBarrierFailed) {
      throw new Error('APPROVAL_COMPLETION_SHUTDOWN_BARRIER_FAILED')
    }
    if (!recoveryArchiveWorkerDrained) {
      throw new Error('RECOVERY_ARCHIVE_RESTORE_WORKER_STOP_FAILED')
    }

    // Custody outlives accepted HTTP work as well as worker chunks. Never revoke on a failed drain.
    try {
      this.recoveryArchiveApplication.releaseCustody()
    } catch {
      throw new Error('RECOVERY_ARCHIVE_CUSTODY_RELEASE_FAILED')
    }

    try {
      const { pool } = await import('./db/pg')
      if (pool) {
        await pool.end()
        this.logger.info('Database pool closed')
      }
    } catch (err) {
      this.logger.warn(`Database pool close error: ${err instanceof Error ? err.message : String(err)}`)
    }

    this.logger.info('Shutdown complete')
  }

  /**
   * 启动服务器
   */
  async start(): Promise<void> {
    try {
      await this.startOnce()
    } catch (error) {
      try {
        await this.stop('STARTUP_FAILED')
      } catch {
        this.logger.warn('STARTUP_ROLLBACK_FAILED')
      }
      throw error
    }
  }

  private recordStartupDatabaseLoss(step: string, error: unknown): boolean {
    if (!isDatabaseConnectionLossError(error) || !secretManager.get('DATABASE_URL')) return false
    this.startupDatabaseLossStep ??= step
    return true
  }

  private async startOnce(): Promise<void> {
    this.assertStartupNotCancelled()
    // IoC: Load configuration
    if (!this.portLocked) {
      try {
        const configService = this.injector.get(IConfigService)
        const configPort = await configService.get<number>('app.port')
        if (typeof configPort === 'number') {
          this.port = configPort
          this.logger.info(`Port configured via ConfigService: ${this.port}`)
        }
      } catch (e) {
        this.logger.warn(`Failed to load config from IoC container, using default/env port: ${this.port}`, e as Error)
      }
    }

    // MO-A2b / X.8 E1: read the multi-organization latch before anything that takes work starts. A process that is
    // not in strict mode and finds it down serves only health, session and platform-organization endpoints: no
    // realtime server, no plugin and no background consumer below is started, and it issues no statement but the
    // latch read (closed list: tests/unit/multi-org-fence-consumers.guard.test.ts, which also pins every statement
    // above this line; behaviour: tests/integration/multi-org-latch-fallback.db.test.ts records every statement of a
    // fenced replica).
    if (await this.multiOrgFence.checkAtStartup()) {
      this.logger.error(`MULTI_ORG_LATCHED: the multi-organization latch is ${this.multiOrgFence.latchState()} and this process is not in strict mode; business endpoints answer 503 and no consumer is started`)
      this.installGlobalErrorHandler()
      await this.listenHttp()
      this.registerProcessSignals()
      // Fenced because the latch could not be read: keep reading; the first successful read decides (onRecovered).
      if (this.multiOrgFence.isProvisional()) this.multiOrgFence.start()
      return
    }
    if (this.multiOrgFence.isStrict() && !isRealtimeRevalidationEnabled()) {
      throw new Error(`Strict multi-organization mode requires ${REALTIME_REVALIDATION_FLAG}=true`)
    }
    if (this.multiOrgFence.isStrict() && !isDingTalkIntegrationScopedCredentialsEnabled()) {
      throw new Error(`Strict multi-organization mode requires ${DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED}=true`)
    }
    if (this.multiOrgFence.isStrict() && isMetricsStreamEnabled()) {
      throw new Error('ENABLE_METRICS_STREAM must be off in strict multi-organization mode')
    }
    // Not fenced: re-read the latch from now on (also while starting); finding it down stops and exits this process.
    this.multiOrgFence.start()

    // The BPMN runtime (ENABLE_BPMN_RUNTIME, default off; its timer poller needs ENABLE_BPMN_TIMER_POLLER): initialized
    // here, after the latch check, and no longer when routes/workflow.ts loads.
    if (!this.multiOrgFence.isStrict()) startWorkflowEngine()

    // 初始化可观测性（可选）
    const observabilityConfig = loadObservabilityConfig()
    try {
      const obsResult = await initObservability(observabilityConfig, this.logger)
      this.observabilityEnabled = obsResult.started
      this.observabilityShutdown = obsResult.shutdown
    } catch (err) {
      this.logger.error('OpenTelemetry initialization failed', err as Error)
      if (observabilityConfig.strict) {
        throw err
      }
    }

    // 初始化EventBusService (允许降级跳过以保证度量端可用)
    if (this.disableEventBus) {
      this.logger.warn('Skipping EventBusService initialization (DISABLE_EVENT_BUS set to true)')
    } else {
      this.logger.info('Initializing EventBusService...')
      const coreAPI = this.createCoreAPI()
      try {
        await initializeEventBusService(coreAPI)
      } catch (e) {
        this.recordStartupDatabaseLoss('event bus', e)
        // 降级容错：记录错误但继续启动，使 Redis / metrics 在缺表或总线故障时仍可观测
        this.logger.error('EventBusService initialization failed; continuing in degraded mode', e as Error)
      }
    }

    // Initialize APIGateway + attempt Redis-backed circuit breaker store.
    // The gateway itself is a long-lived container for request-routing
    // primitives (rate limiters / circuit breakers).  Even when no code
    // path currently calls `registerEndpoint` on the running server, we
    // still need a live instance so future callers can reuse it AND so
    // `initRedisCircuitBreakerStore()` runs at boot (instead of being
    // dead library code — the follow-up captured in PR #1080's review).
    try {
      this.apiGateway = new APIGateway(this.app, {
        // Keep the gateway passive for now — main routing still lives in
        // the Express router chain above.  We disable CORS/metrics/logging
        // middleware on this instance to avoid double-registration under
        // `/api`; those concerns are already owned by MetaSheetServer.
        enableCors: false,
        enableLogging: false,
        enableMetrics: false,
        enableCircuitBreaker: true,
        initOutcomeCounter: promMetrics.apigwCbInitTotal,
        circuitBreakerStoreUsedCounter: promMetrics.apigwCbStoreUsedTotal,
      })
      const activated = await this.apiGateway.initRedisCircuitBreakerStore()
      this.logger.info(
        `APIGateway initialized (redis circuit breaker store: ${activated ? 'attached' : 'memory fallback'})`,
      )
    } catch (e) {
      this.logger.error(
        'APIGateway initialization failed; continuing in degraded mode',
        e as Error,
      )
    }

    // Initialize AutomationService — PUBLISH-LAST (owner P1, head 1d3854c7a). The field, the readiness
    // bit, and the module singleton are set ONLY after the FULL init chain (constructor + init() +
    // loadAndRegisterAllScheduled()) has succeeded. Previously `this.automationService` was assigned right
    // after construction and never cleared on failure, so an init()/load throw left a half-initialized
    // service that `Boolean(this.automationService)` happily accepted — bypassing the durable fail-closed
    // assert. Now a mid-chain failure rolls the instance back (best-effort shutdown: unsubscribe bus
    // handlers, destroy scheduler timers) and publishes NOTHING: flag-OFF this is the legacy
    // degrade-and-continue, flag-ON the durable boot below fail-closes on automationServiceReady=false.
    let pendingAutomationService: AutomationService | undefined
    try {
      const pool = poolManager.get()
      const { db: kyselyDb } = await import('./db/db')
      const { resolveAutomationSchedulerLeaderOptions } = await import(
        './multitable/automation-service'
      )
      // Opt-in: respects ENABLE_SCHEDULER_LEADER_LOCK. Returns null (legacy
      // behaviour) when the flag is off or Redis is unavailable, so this
      // call is safe in every deployment.
      const schedulerLeaderOptions = await resolveAutomationSchedulerLeaderOptions()
      pendingAutomationService = new AutomationService(
        eventBus,
        kyselyDb,
        pool.query.bind(pool),
        undefined,
        schedulerLeaderOptions,
        { leaderStateGauge: promMetrics.automationSchedulerLeaderGauge },
        notificationService,
      )
      pendingAutomationService.init()
      // Redis setup is separate and scheduler.ready absorbs election failures.
      try {
        await pendingAutomationService.loadAndRegisterAllScheduled()
      } catch (error) {
        this.recordStartupDatabaseLoss('scheduled automation rules', error)
        throw error
      }
      // Full chain succeeded — publish atomically (nothing downstream can ever observe a partial init).
      this.automationService = pendingAutomationService
      this.automationServiceReady = true
      setAutomationServiceInstance(pendingAutomationService)
      // R-69 1c: bind the integration.run_finished sink (module-level registry in core/integration-run-events.ts,
      // no server field). Until this line a publish answers SINK_INACTIVE and nothing fires. Dry-run only, default
      // OFF (INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED), R-69 OPEN.
      const runFinishedService = pendingAutomationService
      registerIntegrationRunFinishedSink('automation-service', (event, route) => runFinishedService.handleIntegrationRunFinished(event, route))
      this.logger.info('AutomationService initialized')
    } catch (e) {
      // Roll back the half-built instance. It was never published (no field, no singleton, routes see
      // undefined), so this only reaps whatever the partial init managed to start.
      try {
        await pendingAutomationService?.shutdown()
      } catch {
        // best-effort rollback — the instance is unpublished either way
      }
      this.automationService = undefined
      this.automationServiceReady = false
      this.logger.error('AutomationService initialization failed; continuing in degraded mode', e as Error)
    }

    // T3-6: approval read-model projection. Subscribe the terminal projection trigger to the approval
    // completion bus (the create-hook path lives inside ApprovalProductService.createApproval), then
    // start the leader-gated §6b reconcile sweep that self-heals any best-effort lost write.
    try {
      const { getApprovalRecordProjectionService } = await import(
        './multitable/approval-record-projection-service'
      )
      const {
        startApprovalProjectionSweepScheduler,
        resolveApprovalProjectionSweepLeaderOptions,
        resolveApprovalProjectionSweepIntervalMs,
      } = await import('./services/ApprovalProjectionSweepScheduler')
      const projectionService = getApprovalRecordProjectionService()
      projectionService.subscribe(eventBus)
      this.approvalProjectionService = projectionService
      const projectionSweepLeaderOptions = await resolveApprovalProjectionSweepLeaderOptions()
      this.approvalProjectionSweepScheduler = startApprovalProjectionSweepScheduler({
        leaderOptions: projectionSweepLeaderOptions,
        intervalMs: resolveApprovalProjectionSweepIntervalMs(),
      })
      this.logger.info('Approval record projection initialized')
    } catch (e) {
      const scheduler = this.approvalProjectionSweepScheduler
      this.approvalProjectionSweepScheduler = null
      await scheduler?.stop().catch(() => undefined)
      this.approvalProjectionService?.unsubscribe(eventBus)
      await this.approvalProjectionService?.drainCompletionHandlers().catch(() => undefined)
      this.approvalProjectionService = null
      this.logger.error('Approval record projection initialization failed; continuing in degraded mode', e as Error)
    }

    // Multitable x approval phase 2: the RECORD-LEVEL submit-for-approval completion sink. TWO LEGS, ONE
    // idempotent handler, exactly like the bridge/projection consumers above: this eventBus subscription
    // (live when AUTOMATION_DURABLE_DELIVERY_ENABLED is OFF, because `emitApprovalCompletionEvent` returns
    // early when it is ON) and the durable consumer_key `multitable-record-approval` wired in the
    // durable-delivery block below (manifest v2). The sink's UPDATE is guarded on `status = 'pending'`, so
    // a double delivery through both legs cannot double-notify.
    try {
      const { createRecordApprovalCompletionSink, createPoolTransactionRunner, subscribeRecordApprovalCompletionBus } = await import(
        './multitable/record-approval-submission-service'
      )
      const recordApprovalPool = poolManager.get()
      this.recordApprovalCompletionSink = createRecordApprovalCompletionSink(
        recordApprovalPool.query.bind(recordApprovalPool),
        // ATOMIC completion: the terminal UPDATE and the requester's notification INSERT share one
        // transaction. Without it a notification INSERT that fails after the UPDATE committed is lost for
        // good — the durable retry re-runs the guarded UPDATE, matches zero rows and ACKs.
        { runInTransaction: createPoolTransactionRunner(recordApprovalPool) },
      )
      this.recordApprovalCompletionSubscription = subscribeRecordApprovalCompletionBus(
        eventBus,
        this.recordApprovalCompletionSink,
        (eventType, error) => this.logger.warn(
          `Record approval completion handler error for ${eventType}: ${error instanceof Error ? error.name : 'unknown'}`,
        ),
      )
      this.logger.info('Record approval completion sink initialized')
    } catch (e) {
      this.recordApprovalCompletionSubscription = null
      this.recordApprovalCompletionSink = null
      this.logger.error('Record approval completion sink initialization failed; continuing in degraded mode', e as Error)
    }

    // DingTalk approval-todo ONE-WAY mirror (plan B). TWO LEGS, ONE SINK, exactly like the record-approval
    // consumer above: this eventBus subscription (live when AUTOMATION_DURABLE_DELIVERY_ENABLED is OFF)
    // and the durable consumer_key `dingtalk-todo-mirror` (manifest v3) wired in the block below. The sink
    // carries its OWN gate — with DINGTALK_TODO_MIRROR_ENABLED not exactly 'true' every handler returns
    // before touching the database, so both legs are inert and no ledger row is ever written.
    //
    // The delivery WORKER is a different matter: it is the only thing that can talk to DingTalk, so it is
    // started ONLY when the flag is ON (and never under vitest, like the other interval workers here).
    try {
      const { createDingTalkTodoMirrorSink, subscribeDingTalkTodoMirrorBus } = await import(
        './services/dingtalk-todo-mirror-service'
      )
      const todoMirrorPool = poolManager.get()
      this.dingtalkTodoMirrorSink = createDingTalkTodoMirrorSink(todoMirrorPool.query.bind(todoMirrorPool))
      this.dingtalkTodoMirrorSubscription = subscribeDingTalkTodoMirrorBus(
        eventBus,
        this.dingtalkTodoMirrorSink,
        (eventType, error) => this.logger.warn(
          `DingTalk todo mirror handler error for ${eventType}: ${error instanceof Error ? error.name : 'unknown'}`,
        ),
      )
      const { isDingTalkTodoMirrorEnabled } = await import('./integrations/dingtalk/todo-mirror-flag')
      if (isDingTalkTodoMirrorEnabled() && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
        const { DingTalkTodoMirrorWorker } = await import('./services/dingtalk-todo-mirror-worker')
        const todoMirrorWorker = new DingTalkTodoMirrorWorker({
          query: todoMirrorPool.query.bind(todoMirrorPool) as never,
        })
        const intervalMs = Math.max(5_000, Number(process.env.DINGTALK_TODO_MIRROR_INTERVAL_MS) || 30_000)
        const timer = setInterval(() => {
          todoMirrorWorker.runBatch().catch((err) => {
            this.logger.warn(`DingTalk todo mirror worker tick error: ${err instanceof Error ? err.message : String(err)}`)
          })
        }, intervalMs)
        timer.unref?.()
        this.stopDingTalkTodoMirrorWorker = async () => {
          clearInterval(timer)
          await todoMirrorWorker.stopAndDrain()
        }
        this.logger.info('DingTalk todo mirror worker started (DINGTALK_TODO_MIRROR_ENABLED)')
      }
      this.logger.info('DingTalk todo mirror sink initialized')
    } catch (e) {
      // Degrade-and-continue is the RIGHT posture here and not a copy-paste: the mirror is an OUTBOUND
      // convenience with its own ledger — a missing mirror loses no platform state, and the durable
      // consumer keeps ACKing through the registry entry below.
      this.logger.error('DingTalk todo mirror initialization failed; continuing in degraded mode', e as Error)
    }

    // Bind external data-source manager to DB and load persisted sources (A0)
    try {
      const { db: kyselyDbDataSources } = await import('./db/db')
      // initializeDataSourceManager comes from the STATIC data-sources import above, never a dynamic one:
      // under tsx a dynamic import loads a second module instance, so the DB would bind to a manager
      // the routes and plugin facades never use (guard: tests/unit/data-source-manager-single-instance.test.ts).
      await initializeDataSourceManager(kyselyDbDataSources)
      this.logger.info('DataSourceManager persistence initialized')
    } catch (e) {
      this.recordStartupDatabaseLoss('data sources', e)
      this.logger.error('DataSourceManager initialization failed; continuing in degraded mode', e as Error)
    }

    // #6164 step 1: read-only trial decrypt of every encrypted store (counts only). Not awaited; never throws.
    void import('./security/encrypted-store-probe')
      .then(({ runEncryptedStoreProbeAtStartup }) => runEncryptedStoreProbeAtStartup({ resolvePool: () => poolManager.get() }))
      .catch(() => {
        try {
          this.logger.warn('Encrypted store probe could not be loaded; startup continues without it')
        } catch {
          // a throwing logger must not turn into an unhandled rejection
        }
      })

    if (stockPrepProjectSheetsEnabledForManualRows()) {
      const noticePool = poolManager.get()
      this.stopHandoffNoticeRecovery = startHandoffNoticeRecovery(noticePool.query.bind(noticePool), err =>
        this.logger.warn('Stock-preparation handoff delivery recovery failed', { code: (err as {code?:string})?.code }))
      const { startHandoffFlowRecovery } = await import('./multitable/stock-preparation-handoff-flow')
      const { createStockPreparationHandoffFlowDependencies } = await import('./routes/stock-preparation-row-handoffs')
      this.stopHandoffFlowRecovery = startHandoffFlowRecovery(createStockPreparationHandoffFlowDependencies(), err =>
        this.logger.warn('Stock-preparation handoff flow recovery failed', { code: (err as {code?:string})?.code }))
    }

    // COMPOSITION ROOT of batch runs: first-stage limit approved by the owner on December 9.
    configureUserAccessBatchCapacity(3000)
    try {
      await startDirectorySyncScheduler()
      this.logger.info('Directory sync scheduler initialized')
    } catch (e) {
      this.recordStartupDatabaseLoss('directory sync schedules', e)
      this.logger.error('Directory sync scheduler initialization failed; continuing in degraded mode', e as Error)
    }

    try {
      const leaderOptions = await resolveApprovalSlaSchedulerLeaderOptions()
      const breachNotifier = new ApprovalBreachNotifier({
        channels: createApprovalBreachChannelsFromEnv(),
      })
      startApprovalSlaScheduler({
        leaderOptions,
        runtime: { leaderStateGauge: promMetrics.approvalSlaSchedulerLeaderGauge },
        onBreach: async (ids) => {
          try {
            await breachNotifier.notifyBreaches(ids)
          } catch (notifyError) {
            this.logger.warn(
              `ApprovalBreachNotifier dispatch failed: ${notifyError instanceof Error ? notifyError.message : String(notifyError)}`,
            )
          }
        },
        reachableOrganizations: () => breachNotifier.organizationsWithChannel(),
        // T1-1 node-level SLA: dispatch per-node overdue reminders to the node's active assignees.
        onNodeReminder: async ({ instanceId, assigneeIds }) => {
          try {
            await breachNotifier.notifyNodeReminder(instanceId, assigneeIds)
          } catch (notifyError) {
            this.logger.warn(
              `ApprovalBreachNotifier node-reminder dispatch failed: ${notifyError instanceof Error ? notifyError.message : String(notifyError)}`,
            )
          }
        },
        // T1-1 slice-2: apply due transfer/jump timeout effects (system actor, single-shot inside the
        // service transaction). Throws propagate to the scheduler's per-row catch → retried next tick.
        onNodeEffect: async ({ instanceId, effect, ...access }) =>
          new ApprovalProductService().applyNodeTimeoutEffect(instanceId, effect, access),
      })
      this.logger.info('Approval SLA scheduler initialized')
    } catch (e) {
      this.logger.error('Approval SLA scheduler initialization failed; continuing in degraded mode', e as Error)
    }

    // ④ C4 — attendance comp-time expiry scheduler. Opt-in (ATTENDANCE_SCHEDULER_ENABLED=true, default
    // OFF); returns null and no-ops when disabled. The expiry claim is idempotent + concurrency-safe on
    // its own, so the optional Redis leader lock only sheds load. ⑤/C5 source producers are SECONDARY jobs
    // on the same scheduler, each opt-in (default OFF → null → expiry only).
    try {
      const attendanceLeaderOptions = await resolveAttendanceSchedulerLeaderOptions()
      const attendanceSchedulerJobs = resolveAttendanceNotificationJobs()
      const scheduler = startAttendanceScheduler({
        leaderOptions: attendanceLeaderOptions,
        intervalMs: resolveAttendanceSchedulerIntervalMs(),
        jobs: attendanceSchedulerJobs,
      })
      this.logger.info(scheduler ? 'Attendance scheduler initialized' : 'Attendance scheduler disabled (ATTENDANCE_SCHEDULER_ENABLED!=true)')
    } catch (e) {
      this.logger.error('Attendance scheduler initialization failed; continuing in degraded mode', e as Error)
    }

    // Task scheduler (M4 PR-3b design §6.6): the reminder and daily digest scans under a per-tick
    // leader lock, then the delivery loop. Default OFF: it starts only when TASKS_ENABLED and
    // TASKS_SCHEDULER_ENABLED are both the exact string true and the database pool exists;
    // otherwise startTaskScheduler returns null and nothing runs.
    try {
      const taskScheduler = startTaskScheduler()
      this.logger.info(taskScheduler ? 'Task scheduler initialized' : 'Task scheduler not started')
    } catch (e) {
      this.logger.error('Task scheduler initialization failed; continuing in degraded mode', e as Error)
    }

    // Webhook outbound pipeline. Two independent halves wired here:
    //   (1) the event bridge — subscribes the multitable record/comment topics on the
    //       module-singleton integration eventBus (the SAME bus the record-write path
    //       emits on; independent of core/EventBusService.initialize() above) and
    //       forwards them to WebhookService.deliverEvent. Webhooks are DB-row-driven,
    //       not env-gated, so this is wired unconditionally; the bridge keeps its own
    //       initialized idempotency guard, so a duplicate call is a no-op.
    //   (2) the retry tick — a periodic scan that re-attempts `pending` deliveries past
    //       their next_retry_at, mirroring the SLA scheduler's leader-elected interval.
    //       Enabled by default (opt out via WEBHOOK_RETRY_SCHEDULER_DISABLED=1).
    try {
      initWebhookEventBridge()
      this.logger.info('Webhook event bridge initialized')
    } catch (e) {
      this.logger.error('Webhook event bridge initialization failed; continuing in degraded mode', e as Error)
    }

    // Webhook retry scheduler — started BEFORE the durable dispatch loop ON PURPOSE (owner P2, head
    // 1d3854c7a): flag-ON it is a load-bearing durable runtime dependency (the durable webhook leg persists
    // a `pending` row and fire-and-forgets the send; crash recovery — incl. the first-attempt stray-grace
    // leg — IS this scheduler), and the activation sequence must validate EVERY dependency before the loop
    // starts, so a fail-closed abort can never leave a live loop handle ticking the pool. Flag-OFF the order
    // swap is behavior-neutral: the two blocks are independent (the scheduler is webhook_deliveries
    // row-driven and never reads the loop), only the log-line order changes.
    try {
      const webhookRetryLeaderOptions = await resolveWebhookRetrySchedulerLeaderOptions()
      const webhookRetryScheduler = startWebhookRetryScheduler({
        leaderOptions: webhookRetryLeaderOptions,
        intervalMs: resolveWebhookRetrySchedulerIntervalMs(),
      })
      this.logger.info(
        webhookRetryScheduler
          ? 'Webhook retry scheduler initialized'
          : 'Webhook retry scheduler disabled (WEBHOOK_RETRY_SCHEDULER_DISABLED=1)',
      )
      // Owner P1 (head 5afe30f26): with durable delivery ON the retry scheduler is LOAD-BEARING (see the
      // ordering note above). Disabled (env) ⇒ throw here; init failure ⇒ the catch below. Both abort
      // startup flag-ON; flag-OFF keeps the legacy degrade-and-continue.
      const { assertDurableRuntimeDependency } = await import('./multitable/automation-durable-activation')
      assertDurableRuntimeDependency('webhook retry scheduler (durable webhook crash recovery)', webhookRetryScheduler != null)
    } catch (e) {
      const { durableBootFailureDisposition } = await import('./multitable/automation-durable-activation')
      if (durableBootFailureDisposition() === 'fail-closed') {
        // Roll back anything this block managed to start — an aborted startup must leave no ticking DB timer.
        try {
          stopWebhookRetryScheduler()
        } catch {
          // best-effort rollback; the abort below is the authoritative outcome
        }
        this.logger.error('Webhook retry scheduler unavailable with AUTOMATION_DURABLE_DELIVERY_ENABLED=true — aborting startup (fail-closed: the durable webhook leg depends on it for crash recovery)', e as Error)
        throw e
      }
      this.logger.error('Webhook retry scheduler initialization failed; continuing in degraded mode', e as Error)
    }

    // P2 durable-delivery S5: start the transactional-outbox dispatch loop. Gated by
    // AUTOMATION_DURABLE_DELIVERY_ENABLED — bootDurableDelivery returns null when the flag is OFF, so this
    // block registers no loop, opens no poll, and reads no rows (byte-identical startup). When ON, it builds
    // the six REAL consumer adapters (delegating to the SAME service methods the legacy bus subscribers call —
    // handleApprovalCompletionEvent / ...Trigger / projection reconcile / handleEvent / webhook deliverEvent),
    // asserts manifest completeness before any claim, and drains meta_automation_outbox_consumer. The legacy
    // bus subscriptions above stay wired — with the flag ON they serve only UN-routed event types (routed
    // families' producers enqueue same-txn and SUPPRESS their legacy emit, the P1#2 REPLACE contract), and
    // with the flag OFF they are the delivery path exactly as before. stop() is registered in this.stop().
    //
    // ACTIVATION IS A ROLLBACK-ABLE SEQUENCE (owner P2, head 1d3854c7a): every durable dependency is
    // validated BEFORE the loop starts — the retry scheduler in the block above, AutomationService readiness
    // and manifest completeness below — and the loop start is the LAST fallible step, so a fail-closed abort
    // structurally cannot leave a live loop. The catch still stops+nulls any started handle (defense in
    // depth) and tears down the retry scheduler on abort.
    try {
      const { bootDurableDelivery, assertDurableRuntimeDependency } = await import('./multitable/automation-durable-activation')
      const { buildDurableConsumerHandlers } = await import('./multitable/automation-durable-consumer-handlers')
      const { getApprovalRecordProjectionService } = await import('./multitable/approval-record-projection-service')
      const { WebhookService } = await import('./multitable/webhook-service')
      const { db: kyselyDbDurable } = await import('./db/db')
      // Owner P1 (head 5afe30f26): an earlier degraded AutomationService init must not silently SKIP durable
      // boot — with the flag ON, skipping is the same outage as a boot crash (no dispatcher, outbox stranded)
      // but with no exception to catch. The assert throws flag-ON (→ the disposition catch below aborts
      // startup) and no-ops flag-OFF (the `if` skip below keeps the legacy degrade behavior).
      // Owner P1 (head 1d3854c7a): the assert consumes the explicit READINESS bit, not the object's mere
      // existence — publish-last (above) guarantees the bit is true only after constructor+init()+load ALL
      // succeeded, so a half-initialized service can no longer slip past `Boolean(this.automationService)`.
      assertDurableRuntimeDependency(
        'AutomationService (durable consumer handlers delegate; requires the FULL init chain: constructor + init() + loadAndRegisterAllScheduled())',
        this.automationServiceReady && Boolean(this.automationService),
      )
      if (this.automationServiceReady && this.automationService) {
        const {
          createRecordApprovalCompletionSink: createRecordApprovalSink,
          createPoolTransactionRunner: createRecordApprovalTxnRunner,
        } = await import('./multitable/record-approval-submission-service')
        const { createDingTalkTodoMirrorSink: createDingTalkTodoMirrorSinkForDurable } = await import(
          './services/dingtalk-todo-mirror-service'
        )
        // Reuse the SAME sink object the eventBus leg subscribed (built above); fall back to a fresh one
        // only if that init degraded — the durable leg must never be missing its handler (the manifest v2
        // completeness assertion would abort boot, which is the intended fail-closed outcome).
        const durablePool = poolManager.get()
        const recordApprovalSink = this.recordApprovalCompletionSink
          ?? createRecordApprovalSink(durablePool.query.bind(durablePool), {
            runInTransaction: createRecordApprovalTxnRunner(durablePool),
          })
        const handlers = buildDurableConsumerHandlers({
          automationService: this.automationService,
          projectionService: getApprovalRecordProjectionService(),
          webhookService: new WebhookService(kyselyDbDurable),
          recordApprovalService: recordApprovalSink,
          // Manifest v3 consumer. Reuse the SAME sink the eventBus leg subscribed; fall back to a fresh
          // one only if that init degraded — the durable leg must never be missing its handler (the
          // completeness assertion would abort boot, which is the intended fail-closed outcome).
          todoMirrorService: this.dingtalkTodoMirrorSink
            ?? createDingTalkTodoMirrorSinkForDurable(durablePool.query.bind(durablePool)),
        })
        this.durableDeliveryLoop = bootDurableDelivery(poolManager.get(), handlers, {
          onUnknownConsumerKeys: (keys) => this.logger.warn(`Durable delivery: unknown consumer keys parked pending: ${keys.join(', ')}`),
          onTickError: (err) => this.logger.error('Durable delivery dispatch tick error', err instanceof Error ? err : new Error(String(err))),
          onHeartbeatError: (info) => this.logger.warn(`Durable delivery heartbeat renew DB error for ${info.consumerKey} (outbox ${info.outboxId}); row left for reclaim`),
          onClaimTimePoison: (info) => this.logger.warn(`Durable delivery dead-lettered ${info.consumerKey} (outbox ${info.outboxId}) ${
            info.reason ? `: ${info.reason}` : `after ${info.attempts} attempts`}`),
        }, {
          // Clock alignment (sink audit 2026-07-17): the OUTBOX consumer lease must outlive the SINK leases
          // (EVENT_DELIVERY_LEASE_MS / BRIDGE_COMPLETION_LEASE_MS, both 60s) — with the 30s default, a crash
          // redelivers while the dead worker's sink lease is still live, burning retries on 'busy'. 90s means
          // the first post-crash redelivery already finds the sink lease expired and reclaims. The busy→
          // retryable mapping in the sinks is the structural guard; this alignment just avoids wasted spins.
          leaseMs: 90_000,
        })
        if (this.durableDeliveryLoop) this.logger.info('Durable delivery dispatch loop started (AUTOMATION_DURABLE_DELIVERY_ENABLED)')
      }
    } catch (e) {
      // Owner closure item 4 — startup fail-closed. With the flag ON the producer families suppress their
      // legacy emits, so continuing without a dispatch loop is not "degraded": it silently strands every
      // outbox row (total delivery outage). The disposition helper (unit-tested) decides per flag.
      //
      // ROLLBACK FIRST (owner P2, head 1d3854c7a): if a loop handle was started before the throw, stop it
      // and null the field NOW — the prior shape left the S1 rejection with a live loop whose next tick hit
      // "Cannot use a pool after calling end on the pool" in the green Node20 CI log. With the reordered
      // sequence above nothing fallible remains after the loop starts, so this is defense in depth.
      if (this.durableDeliveryLoop) {
        const startedLoop = this.durableDeliveryLoop
        this.durableDeliveryLoop = null
        await startedLoop.stop().catch((stopErr: unknown) => {
          this.logger.warn(`Durable delivery dispatch loop rollback stop error: ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`)
        })
      }
      const { durableBootFailureDisposition } = await import('./multitable/automation-durable-activation')
      if (durableBootFailureDisposition() === 'fail-closed') {
        // The retry scheduler (started in the block above) must not outlive the aborted startup either.
        try {
          stopWebhookRetryScheduler()
        } catch {
          // best-effort rollback; the abort below is the authoritative outcome
        }
        this.logger.error('Durable delivery boot FAILED with AUTOMATION_DURABLE_DELIVERY_ENABLED=true — aborting startup (fail-closed: legacy emits are suppressed, a loop-less process would strand all outbox rows)', e as Error)
        throw e
      }
      this.logger.error('Durable delivery dispatch loop initialization failed (flag OFF — nothing suppressed, legacy path delivers); continuing', e as Error)
    }

    // B3-07 approval attachment pipeline (#4195 §7/§9) — flag-gated boot: route mount + GC sweep +
    // purge drain + bucket reconciler. APPROVAL_ATTACHMENTS_ENABLED OFF ⇒ bootApprovalAttachmentRuntime
    // returns null: nothing mounts, nothing ticks, byte-identical startup (D5/G1). Flag ON ⇒ the boot
    // resolves storage per the ratified O3 decision (production requires the built-in S3-compatible
    // provider's complete bucket+region configuration; otherwise uploads/downloads fail closed 503;
    // dev/test probe a local-FS root) and a FAILED probe/boot ABORTS startup — the same doctrine as
    // durableBootFailureDisposition (flag ON means a storage-less boot is an outage, not a degrade).
    try {
      const { bootApprovalAttachmentRuntime } = await import('./services/approval-attachment-runtime')
      const attachmentRuntime = await bootApprovalAttachmentRuntime({ db: poolManager.get(), logger: this.logger })
      if (attachmentRuntime) {
        this.app.use(attachmentRuntime.router)
        if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
          this.stopApprovalAttachmentWorkers = attachmentRuntime.startWorkers()
        }
        this.logger.info('Approval attachment pipeline initialized (APPROVAL_ATTACHMENTS_ENABLED)')
      }
    } catch (e) {
      // Only reachable flag-ON (flag-OFF returns null before anything fallible) ⇒ always fail-closed.
      this.logger.error('Approval attachment runtime boot FAILED with APPROVAL_ATTACHMENTS_ENABLED=true — aborting startup (fail-closed: an unusable blob store must not boot a live upload surface)', e as Error)
      throw e
    }

    // E-learning V0.1 M1 media ingest — flag-gated boot. ELEARNING_ENABLED and
    // ELEARNING_MEDIA_ENABLED must both be exact 'true' or nothing mounts. Production
    // requires complete S3 bucket+region (never local disk); missing quotas/storage
    // fail closed 503 on the upload path. A failed local/S3 probe aborts startup.
    // Mount the route during early boot; defer startWorkers until listen + signals
    // succeed so a later start failure cannot leave a live interval behind.
    let startElearningMediaWorkers: (() => () => Promise<void>) | undefined
    try {
      const { bootElearningMediaRuntime } = await import('./services/elearning-media-runtime')
      const mediaRuntime = await bootElearningMediaRuntime({ db: poolManager.get(), logger: this.logger })
      if (mediaRuntime) {
        this.app.use(mediaRuntime.router)
        startElearningMediaWorkers = mediaRuntime.startWorkers
        this.logger.info('elearning_media_pipeline_initialized')
      }
    } catch (e) {
      if (this.stopElearningMediaWorkers) {
        const stopWorkers = this.stopElearningMediaWorkers
        this.stopElearningMediaWorkers = undefined
        await Promise.resolve(stopWorkers()).catch(() => {
          this.logger.warn('elearning_media_workers_rollback_stop_failed')
        })
      }
      this.logger.error('elearning_media_boot_failed')
      throw e
    }

    // AI usage ledger retention sweep (ladder #9): a periodic bounded DELETE of
    // multitable_ai_usage_ledger rows past the retention window (default 90d,
    // env-overridable, floored at 7d so it can never cross a quota window). The
    // M2 ledger inserts a row per attempt, so without this the table grows
    // unbounded under a rate-limit storm. Mirrors the webhook retry scheduler's
    // leader-elected interval; enabled by default (opt out via
    // MULTITABLE_AI_LEDGER_RETENTION_DISABLED=1).
    try {
      const ledgerRetentionLeaderOptions = await resolveLedgerRetentionSchedulerLeaderOptions()
      const ledgerRetentionScheduler = startLedgerRetentionScheduler({
        leaderOptions: ledgerRetentionLeaderOptions,
        intervalMs: resolveLedgerRetentionSchedulerIntervalMs(),
      })
      this.logger.info(
        ledgerRetentionScheduler
          ? 'AI usage ledger retention scheduler initialized'
          : 'AI usage ledger retention scheduler disabled (MULTITABLE_AI_LEDGER_RETENTION_DISABLED=1)',
      )
    } catch (e) {
      this.logger.error('AI usage ledger retention scheduler initialization failed; continuing in degraded mode', e as Error)
    }

    // DingTalk group-delivery retention sweep (R1, DT-HARDEN-08 follow-up): a
    // periodic bounded DELETE of dingtalk_group_deliveries rows past the
    // retention window (default 90d, env-overridable, floored at 7d). The
    // table is write-once — every group-robot send attempt (automation rule
    // firings AND manual test-sends) inserts a row with full message content
    // and raw response bodies, so without this it grows unbounded. Reuses the
    // generic LedgerRetentionScheduler (same pattern as the AI usage ledger
    // sweep above); enabled by default (opt out via
    // DINGTALK_GROUP_DELIVERY_RETENTION_DISABLED=1).
    try {
      const dingtalkDeliveryRetentionLeaderOptions = await resolveDingTalkGroupDeliveryRetentionSchedulerLeaderOptions()
      const dingtalkDeliveryRetentionScheduler = startDingTalkGroupDeliveryRetentionScheduler({
        leaderOptions: dingtalkDeliveryRetentionLeaderOptions,
        intervalMs: resolveDingTalkGroupDeliveryRetentionSchedulerIntervalMs(),
      })
      this.logger.info(
        dingtalkDeliveryRetentionScheduler
          ? 'DingTalk group-delivery retention scheduler initialized'
          : 'DingTalk group-delivery retention scheduler disabled (DINGTALK_GROUP_DELIVERY_RETENTION_DISABLED=1)',
      )
    } catch (e) {
      this.logger.error('DingTalk group-delivery retention scheduler initialization failed; continuing in degraded mode', e as Error)
    }

    // DingTalk approval-card + person delivery retention sweep (DT-HARDEN-08 follow-up): a
    // periodic sweep of dingtalk_person_deliveries (bounded batch DELETE, message content +
    // response bodies) and dingtalk_approval_card_deliveries (stale sent → expired only, never
    // deleted — see dingtalk-card-person-delivery-retention.ts for why). Reuses the generic
    // LedgerRetentionScheduler, same as the group-delivery sweep above. UNLIKE the group sweep,
    // this one is DISABLED BY DEFAULT: it stays a no-op until an operator sets a positive
    // DINGTALK_DELIVERY_RETENTION_DAYS (opt out any time with DINGTALK_DELIVERY_RETENTION_DISABLED=1).
    // The scheduler still starts unconditionally (a harmless no-op timer) so this boot path never
    // depends on whether that env var is set.
    try {
      const dingtalkCardPersonDeliveryRetentionLeaderOptions = await resolveDingTalkCardPersonDeliveryRetentionSchedulerLeaderOptions()
      const dingtalkCardPersonDeliveryRetentionScheduler = startDingTalkCardPersonDeliveryRetentionScheduler({
        leaderOptions: dingtalkCardPersonDeliveryRetentionLeaderOptions,
        intervalMs: resolveDingTalkCardPersonDeliveryRetentionSchedulerIntervalMs(),
      })
      this.logger.info(
        dingtalkCardPersonDeliveryRetentionScheduler
          ? 'DingTalk approval-card/person delivery retention scheduler initialized (no-op until DINGTALK_DELIVERY_RETENTION_DAYS is set)'
          : 'DingTalk approval-card/person delivery retention scheduler disabled (DINGTALK_DELIVERY_RETENTION_DISABLED=1)',
      )
    } catch (e) {
      this.logger.error('DingTalk approval-card/person delivery retention scheduler initialization failed; continuing in degraded mode', e as Error)
    }

    // User recycle bin. Automatic purge stays OFF unless USER_RECYCLE_SWEEPER_ENABLED
    // is the exact string true. Anonymizing identity is irreversible, and this sweeper
    // does not elect a leader, so the default matches the flag manifest: do not start.
    // USER_RECYCLE_SWEEPER_DISABLED=1 is an extra kill switch. The admin UI must say
    // that expiry does not clear identity while the sweeper is off. The users row is kept.
    try {
      const userRecycleSweeper = startUserRecycleSweeper()
      this.logger.info(
        userRecycleSweeper
          ? 'User recycle sweeper initialized'
          : 'User recycle sweeper disabled (set USER_RECYCLE_SWEEPER_ENABLED=true to enable; USER_RECYCLE_SWEEPER_DISABLED=1 forces off)',
      )
    } catch (e) {
      this.logger.error('User recycle sweeper initialization failed; continuing in degraded mode', e as Error)
    }

    // B-4 BJ-5 follow-up: reconcile ORPHANED AI bulk-fill jobs at boot. A hard
    // restart drops the in-process worker + plan registry, so a job left
    // `queued`/`running` can never progress yet keeps blocking a fresh start for
    // its (actor, sheet, field) scope (the BJ-7 active-job index) until expires_at
    // GC. Flip the stale ones to `errored`. The UPDATE is idempotent and
    // age-guarded, so it is safe to run on every instance (no leader election).
    try {
      const bulkPool = poolManager.get()
      const reconciled = await reconcileOrphanedBulkJobs(bulkPool.query.bind(bulkPool) as AiUsageQueryFn)
      this.logger.info(`AI bulk-fill orphaned-job reconcile: ${reconciled} job(s) marked errored`)
    } catch (e) {
      this.recordStartupDatabaseLoss('orphaned AI jobs', e)
      this.logger.error('AI bulk-fill orphaned-job reconcile failed; continuing in degraded mode', e as Error)
    }

    // 加载插件并启动 HTTP 服务
    if (process.env.SKIP_PLUGINS === 'true') {
      this.logger.warn('Skipping plugin load (SKIP_PLUGINS=true)')
    } else {
      this.logger.info('Loading plugins...')
      try {
        await this.pluginLoader.loadPlugins()
        await this.refreshDisabledPluginsFromRegistry()
        await this.activateLoadedPlugins()
        this.logger.info('Plugins loaded successfully')
      } catch (e) {
        this.logger.error('Plugin loading failed; continuing startup without full plugin set', e as Error)
      }
    }

    // Initialize WebSocket Service
    try {
      const collabService = this.injector.get(ICollabService)
      collabService.setTokenVerifier(async (token: string) => {
        const user = await authService.verifyToken(token, { ...this.strictTokenOptions()[0], throwOnReadFailure: true })
        return user?.id?.toString() ?? null
      })
      collabService.setSheetRoomAuthChecker(async ({ sheetId, userId, authenticatedTenantId }) => {
        try {
          const pool = poolManager.get()
          const { capabilities } = await resolveSheetCapabilitiesForUser(
            pool.query.bind(pool),
            sheetId,
            userId,
            authenticatedTenantId,
          )
          if (!capabilities.canRead) return false
          // SHEET LIVENESS (soft delete). resolveSheetCapabilitiesForUser does not report it, so a
          // soft-deleted sheet's room stayed joinable. Same `false` as a caller who may not read the
          // sheet, so the answer is not a liveness oracle. The three sibling checkers below and the Yjs
          // subscribe checker do the same (closed world: tests/unit/
          // multitable-sheet-liveness-closure-all-routes.guard.test.ts, "collab auth checkers").
          const liveness = await loadSheetLiveness(pool.query.bind(pool), sheetId)
          if (liveness !== 'live') return false
          return true
        } catch {
          return false
        }
      })
      collabService.setCommentRoomAuthChecker(async ({ spreadsheetId, rowId, userId, authenticatedTenantId }) => {
        try {
          const pool = poolManager.get()
          const query = pool.query.bind(pool)
          const { capabilities, isAdminRole } = await resolveSheetCapabilitiesForUser(
            query,
            spreadsheetId,
            userId,
            authenticatedTenantId,
          )
          if (!capabilities.canRead) return false
          // Liveness before the admin short-circuit: a deleted sheet's comment rooms are closed to all.
          const liveness = await loadSheetLiveness(query, spreadsheetId)
          if (liveness !== 'live') return false
          if (isAdminRole) return true
          if (rowId) {
            return !(await isRecordReadDeniedForUser(query, spreadsheetId, rowId, userId))
          }
          // Sheet-wide comment rooms receive unfilterable full-comment broadcasts.
          // Under row-level deny, non-admin users must subscribe to row rooms only.
          return !(await loadRowLevelReadDenyEnabled(query, spreadsheetId))
        } catch {
          return false
        }
      })
      const commentService = this.injector.get(ICommentService)
      commentService.setCommentTargetReadChecker(async ({ spreadsheetId, rowId, userId, actingOrgId }) => {
        try {
          const pool = poolManager.get()
          const query = pool.query.bind(pool)
          const { capabilities, isAdminRole } = await resolveSheetCapabilitiesForUser(
            query,
            spreadsheetId,
            userId,
            undefined,
            { actingOrgId },
          )
          if (!capabilities.canRead) return false
          // No mention notification about a comment on a soft-deleted sheet.
          const liveness = await loadSheetLiveness(query, spreadsheetId)
          if (liveness !== 'live') return false
          if (isAdminRole) return true
          return !(await isRecordReadDeniedForUser(query, spreadsheetId, rowId, userId))
        } catch {
          return false
        }
      })
      // Lock-10 (S2) OD-S1-15 / G-S1-9 — the approval-comment notify seam. Wired here, in the
      // SAME block as the multitable comment seam above, so production always has a real checker
      // before any request can reach the approval-comment routes. The module-level default
      // (`approval-comment-service.ts`) is FAIL-CLOSED (`async () => false`) — this is the ONE
      // place that opens it, by delegating to the SAME S1 predicate the routes themselves gate on
      // (a mentioned user can be notified iff they could read the instance).
      setApprovalCommentNotifyChecker(async ({ instanceId, userId, actingOrgId }) =>
        canReadApprovalInstance(poolManager.get(), userId, instanceId, { actingOrgId }))
      setApprovalCommentMentionDelivery((userId, event, payload, organizationId) =>
        collabService.sendTo(userId, event, payload, organizationId))
      // Realtime protection. The first read of the local switches and of the installation
      // generations completes before any connection is accepted; while the result is the baseline
      // row the collaboration service runs its pre-existing paths.
      const { createProductionRealtimeProtection } = await import('./realtime-authz/production')
      this.realtimeProtection = createProductionRealtimeProtection()
      collabService.setRealtimeProtection(this.realtimeProtection.protection, this.realtimeProtection.connections)
      await this.realtimeProtection.protection.start()
      collabService.initialize(this.httpServer)
    } catch (e) {
      this.logger.error('Failed to initialize WebSocket service', e as Error)
    }

    // Initialize Yjs collaborative editing service (behind ENABLE_YJS_COLLAB feature flag)
    const yjsEnabled = process.env.ENABLE_YJS_COLLAB === 'true'
    if (!yjsEnabled) {
      this.logger.info('Yjs collaborative editing disabled (ENABLE_YJS_COLLAB != true)')
    }
    if (yjsEnabled) try {
      const { PostgresYjsDocumentStore } = await import('./collab/yjs-document-store')
      const { YjsSyncService } = await import('./collab/yjs-sync-service')
      const { YjsWebSocketAdapter } = await import('./collab/yjs-websocket-adapter')
      const { YjsRecordBridge, YjsRecordGoneError } = await import('./collab/yjs-record-bridge')
      const { createYjsInvalidator, createUnsuccessfulWriteHandler } = await import('./collab/yjs-invalidation')
      const { canReadEveryYjsFieldForUser } = await import('./collab/yjs-field-read-access')
      const { isRealtimeEditingOfferedForRecord } = await import('./collab/yjs-sheet-offer')
      const { YJS_CATCH_UP_ENABLED, createYjsCatchUp } = await import('./collab/yjs-catch-up')
      const { setMergeableWriteProbe } = await import('./multitable/mergeable-write-probe')
      const { fieldPermissionsOfWriters } = await import('./collab/yjs-contribution-writers')
      const { RecordWriteService } = await import('./multitable/record-write-service')
      const { loadSheetMemberUserIdSet, loadFieldPermissionScopeMap } = await import('./multitable/permission-service')
      const { createYjsInvalidationPostCommitHook } = await import('./multitable/post-commit-hooks')
      const collabIO = this.injector.get(ICollabService).getIO()
      // The pool, its time limits and the heartbeat timing have no defaults: with any of them missing
      // or inconsistent, realtime documents are not started.
      const { guardStorePool, readYjsStoreConfig, yjsStoreClientLimitProblems, yjsStorePoolOptions } = await import('./collab/yjs-store-config')
      const yjsStoreConfig = readYjsStoreConfig(process.env)
      // When the database cannot be reached, a statement of the store ends only at the limits on
      // the side of the client. Without them realtime documents are not started either.
      const yjsClientLimitProblems = yjsStoreClientLimitProblems(poolManager.get().getInternalPool().options)
      if (yjsStoreConfig.ok === false) {
        this.logger.error(`Yjs collaborative editing is NOT started, its store settings are incomplete: ${String(yjsStoreConfig.problems)}`)
      } else if (yjsClientLimitProblems.length > 0) {
        this.logger.error(`Yjs collaborative editing is NOT started, a statement of its store could wait without end: ${String(yjsClientLimitProblems)}`)
      } else if (collabIO) {
        // The stored state of every record document is written through this store, under the
        // control row of the record. A document that has no loadable stored state is built from the
        // committed record inside the store's open (see yjs-sync-service.ts for the seeding rule).
        // The store and the heartbeat have connections of their own, apart from the application
        // pool: every statement of the store runs under the session limits of its pool, and the
        // heartbeat never waits behind another statement.
        const { Kysely: YjsKysely, PostgresDialect: YjsPostgresDialect } = await import('kysely')
        const yjsPoolOptions = yjsStorePoolOptions(poolManager.get().getInternalPool().options, yjsStoreConfig.config)
        const yjsStoreDb = new YjsKysely<unknown>({ dialect: new YjsPostgresDialect({ pool: guardStorePool(poolManager.createPool('yjs-store', yjsPoolOptions.store).getInternalPool(), 'store') }) })
        const yjsHeartbeatDb = new YjsKysely<unknown>({ dialect: new YjsPostgresDialect({ pool: guardStorePool(poolManager.createPool('yjs-heartbeat', yjsPoolOptions.heartbeat).getInternalPool(), 'heartbeat') }) })
        const yjsDocumentStore = new PostgresYjsDocumentStore(yjsStoreDb, {
          heartbeatDb: yjsHeartbeatDb,
          holderExpirySeconds: yjsStoreConfig.config.holderExpiryMs / 1000,
          sessionLimits: { statementTimeoutMs: yjsStoreConfig.config.statementTimeoutMs, lockTimeoutMs: yjsStoreConfig.config.lockTimeoutMs },
        })
        const yjsSyncService = new YjsSyncService(yjsDocumentStore, { heartbeatIntervalMs: yjsStoreConfig.config.heartbeatIntervalMs })
        const yjsWsAdapter = new YjsWebSocketAdapter(yjsSyncService)

        // JWT token verifier: verify token, extract trusted userId
        yjsWsAdapter.setTokenVerifier(async (token: string) => {
          try {
            const user = await authService.verifyToken(token, ...this.strictTokenOptions())
            return user?.id?.toString() ?? null
          } catch {
            return null
          }
        })

        // Auth gate: uses the same sheet + record-level capability resolution as REST
        const sheetCaps = await import('./multitable/sheet-capabilities')
        const { resolveSheetCapabilitiesForUser, canWriteRecord } = sheetCaps
        const { isRecordReadDeniedForUser } = await import('./multitable/permission-service')
        yjsWsAdapter.setAuthChecker(async (userId, recordId, authenticatedTenantId) => {
          try {
            const pool = poolManager.get()
            const recResult = await pool.query(
              'SELECT id, sheet_id, created_by, yjs_incarnation FROM meta_records WHERE id = $1',
              [recordId],
            )
            if (recResult.rows.length === 0) return null
            const sheetId = String((recResult.rows[0] as any).sheet_id)
            const createdBy = typeof (recResult.rows[0] as any).created_by === 'string'
              ? (recResult.rows[0] as any).created_by : null

            // A foreign record answers exactly like a missing one, including for administrators.
            if (authenticatedTenantId && !await isSheetInsideFence(pool.query.bind(pool), sheetId, { authenticatedTenantId })) return null
            const { capabilities, sheetScope, isAdminRole } = await resolveSheetCapabilitiesForUser(
              pool.query.bind(pool),
              sheetId,
              userId,
              authenticatedTenantId,
            )
            // Soft delete: a deleted sheet's records are not subscribable (the flush below already
            // refuses writes). Same answer as a caller without read, so not a liveness oracle.
            const liveness = await loadSheetLiveness(pool.query.bind(pool), sheetId)
            if (liveness !== 'live') return { canRead: false, canWrite: false }
            // T36-1 review P1: sheet-level canRead is not enough — the doc seeder loads the
            // record's FULL data, so a row-level-denied record (projection non-participant row,
            // or any row-deny-flagged sheet) must not be subscribable at all. DENY-WINS.
            if (!isAdminRole && capabilities.canRead
              && (await isRecordReadDeniedForUser(pool.query.bind(pool), sheetId, recordId, userId))) {
              return { canRead: false, canWrite: false }
            }
            const canReadAllFields = capabilities.canRead
              ? await canReadEveryYjsFieldForUser(pool.query.bind(pool), sheetId, userId, capabilities)
              : false
            const canWrite = canWriteRecord(capabilities, sheetScope, isAdminRole, userId, createdBy)
            return { canRead: capabilities.canRead, canWrite, canReadAllFields, recordIncarnation: recResult.rows[0].yjs_incarnation }
          } catch {
            // The facts could not be read: neither a yes nor a no. A subscription is still answered
            // as before; a write is not refused on it and not let through on it.
            return 'unknown'
          }
        })

        // Realtime editing is not offered on the sheets the system keeps for itself. Asked when a
        // subscription is made, after the read access of the subscriber.
        yjsWsAdapter.setOfferChecker((recordId) => {
          const offerPool = poolManager.get()
          return isRealtimeEditingOfferedForRecord(offerPool.query.bind(offerPool), recordId)
        })

        // Bridge: Y.Text changes → RecordWriteService.patchRecords()
        const pool = poolManager.get()
        // W1-1 (design-lock 2026-07-05 §2 LOCK-F, F1): the actor-based recompute sibling lives in
        // univer-meta.ts (its two req-consumers — the taint resolver + relation-aggregation — are
        // chokepoint-guarded to that file), imported here just for this wiring.
        const { recalculateFormulaFieldsForActor } = await import('./routes/univer-meta')
        const recordWriteService = new RecordWriteService(pool, eventBus, {
          normalizeLinkIds: (v) => (Array.isArray(v) ? v.map(String) : []),
          normalizeAttachmentIds: (v) => (Array.isArray(v) ? v.map(String) : []),
          normalizeJson: (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}),
          parseLinkFieldConfig: () => null,
          buildId: (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 10)}`,
          ensureRecordWriteAllowed: sheetCaps.ensureRecordWriteAllowed,
          filterRecordDataByFieldIds: (data, ids) => {
            if (!data || typeof data !== 'object') return {}
            return Object.fromEntries(Object.entries(data as Record<string, unknown>).filter(([k]) => ids.has(k)))
          },
          extractLookupRollupData: () => ({}),
          mergeComputedRecords: (base, extra) => ((!base || base.length === 0) && extra.length === 0 ? undefined : [...(base ?? []), ...extra]),
          filterRecordFieldSummaryMap: (map) => map,
          serializeLinkSummaryMap: () => ({}),
          serializeAttachmentSummaryMap: () => ({}),
          // W1-1 (design-lock §2 LOCK-F, F4): lookup/rollup fan-out stays a DELIBERATE stub — they
          // are computed-on-read (no persistent stale value), so a collab edit only misses the
          // cross-record ECHO, never a stale materialized value. Named residual; a separate gated
          // slice if demand names it (GF9 pins this stays stubbed).
          applyLookupRollup: async () => {},
          computeDependentLookupRollupRecords: async () => [],
          // W1-1 (design-lock §2 LOCK-F, F1/F3): formula recalc is NO LONGER stubbed. The bridge has
          // no Express `req`, so it calls the actor-based sibling of the REST recompute — same
          // taint discipline, byte-for-byte (the SAME function body runs under a synthetic
          // writer-taint context keyed on the real flushing actor id instead of a request; no
          // system/full-access bypass).
          recalculateFormulaFields: (q, sid, f, ids, changed, hydrated, actorId) =>
            recalculateFormulaFieldsForActor(actorId ?? null, q, sid, f, ids, changed, hydrated),
          loadLinkValuesByRecord: async () => new Map(),
          buildLinkSummaries: async () => new Map(),
          buildAttachmentSummaries: async () => new Map(),
          ensureAttachmentIdsExist: async () => null,
          // Native person (人员): enforce the member boundary on the Yjs collab write path too —
          // a real resolver (pure query) so a collaboratively-edited person cell can't store a
          // non-member userId. (Unlike link validation, which is stubbed on this bridge path.)
          loadSheetMemberUserIds: (q, sid) => loadSheetMemberUserIdSet(q, sid),
        })

        const yjsBridge = new YjsRecordBridge(
          yjsSyncService,
          recordWriteService,
          async (recordId, patch, actorId, _allActorIds, contributions) => {
            // Build RecordPatchInput from recordId + patch fields + real actor
            try {
              const recResult = await pool.query(
                'SELECT sheet_id FROM meta_records WHERE id = $1',
                [recordId],
              )
              // The record is gone: a different answer from a read that failed, and both end the document.
              if (recResult.rows.length === 0) throw new YjsRecordGoneError()
              const sheetId = String((recResult.rows[0] as any).sheet_id)

              // SHEET LIVENESS (soft delete). The subscribe-time auth check runs ONCE, so a session
              // already open when the sheet is deleted underneath it would keep flushing writes into a
              // "deleted" sheet — and those writes fire its automations. This closure runs on EVERY
              // debounced flush, so it is the point that actually stops an open session.
              //
              // THROWN, not null-returned: null is the answer "nothing to write", which would make the
              // refusal metric-invisible and leave the content of this write in the document. This follows the FieldWritePermissionDeniedError
              // precedent below — rethrown past the generic catch so it reaches flushNow's failure counter.
              // A delayed write belongs to the original contributors, even if the sheet has since moved.
              const org = isMultiOrgStrict() ? { authenticatedTenantId: yjsWsAdapter.contributionOrganization(contributions) } : {}
              await assertSheetLive(pool.query.bind(pool), sheetId, org)

              const fieldResult = await pool.query(
                'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC',
                [sheetId],
              )
              const fields = (fieldResult.rows as any[]).map((f: any) => {
                const prop = f.property && typeof f.property === 'object' ? f.property : {}
                return { id: String(f.id), name: String(f.name), type: f.type, property: prop, options: prop.options, order: Number(f.order ?? 0) }
              })

              // Build real field mutation guards from DB via the CANONICAL `isFieldAlwaysReadOnly` (C2/I-1
              // mirror-read-only hardening). The previous hand-rolled `lookup/rollup || prop.readOnly` MISSED the
              // mirror side of a twoWay link (`property.mirrorOf`) whenever the persisted property lacked
              // `readOnly:true` — the exact gap `isFieldAlwaysReadOnly` (permission-derivation.ts) closes — letting a
              // realtime grid edit write a `meta_links` row for a mirror field. Converge onto the single source of
              // truth, delivering this block's own "same logic as buildFieldMutationGuardMap" intent.
              const fieldById = new Map(
                fields.map((f: any) => {
                  const prop = f.property || {}
                  // Person (collab) write spine: always-read-only OR the human write lock (human-write-lock.ts) —
                  // `deriveFieldPermissions` below refuses it too (FieldWritePermissionDeniedError, metric-visible).
                  const isReadOnly = isFieldReadOnlyForPeople(f)
                  const isHidden = prop.hidden === true || prop.permissionHidden === true
                  // `property` rides along exactly as routes/univer-meta.ts buildFieldMutationGuardMap carries it:
                  // RecordWriteService.validateChanges reads it for person `limitSingleRecord`, longText config and
                  // the dateTime field zone (客户反馈 2026-09-24 #4c) — the realtime path must not lose it.
                  const guard: any = { type: f.type, readOnly: isReadOnly, hidden: isHidden, property: prop }
                  if ((f.type === 'select' || f.type === 'multiSelect') && Array.isArray(prop.options)) {
                    guard.options = prop.options.map((o: any) => typeof o === 'string' ? o : o?.value ?? '')
                  }
                  // Set the link guard ONLY for a WRITABLE link — never a read-only mirror (defense-in-depth: the
                  // link-write path is unreachable for a mirror even if the readOnly check were ever bypassed).
                  if (f.type === 'link' && prop.foreignSheetId && !isReadOnly) {
                    guard.link = { foreignSheetId: prop.foreignSheetId, limitSingleRecord: !!prop.limitSingleRecord }
                  }
                  return [f.id, guard] as const
                }),
              )

              const visibleFields = fields.filter((f: any) => {
                const g = fieldById.get(f.id)
                return g && !g.hidden
              })

              const changesByRecord = new Map([
                [recordId, Object.entries(patch).map(([fieldId, value]) => ({ fieldId, value }))],
              ])

              // A merged write can carry fields changed by several actors. The layer-3 gate below
              // checks every field against each actor that changed it; this loads the field
              // permissions of a further writer the same way they are derived for the flushing actor
              // (one capability resolution and one indexed scope read per further writer).
              const loadWriterFieldPermissions = async (writerId: string) => {
                const writer = await resolveSheetCapabilitiesForUser(pool.query.bind(pool), sheetId, writerId, org.authenticatedTenantId)
                const writerScopeMap = await loadFieldPermissionScopeMap(pool.query.bind(pool), sheetId, writerId)
                return deriveFieldPermissions(visibleFields as any, writer.capabilities, { fieldScopeMap: writerScopeMap })
              }

              // Resolve real user capabilities — same path as REST
              const { capabilities, sheetScope, isAdminRole, permissions: actorPerms } =
                await resolveSheetCapabilitiesForUser(pool.query.bind(pool), sheetId, actorId, org.authenticatedTenantId)

              // W1-3 (multitable-per-subject-field-write-gate-w13-designlock-20260705, LOCK-F1/F3/F4):
              // Layer-3 per-subject field-WRITE gate. `RecordWriteService.patchRecords` (below, via
              // `yjs-record-bridge.ts`'s executePatch) enforces only PROPERTY-level guards (fieldById
              // above); it does NOT enforce per-subject `field_permissions.read_only` — so a field marked
              // read-only for THIS actor specifically would otherwise be writable through the collab
              // channel even though the everyday grid `/patch` route blocks it. Derive `fieldPermissions`
              // via the SAME composite the grid gate uses (`deriveFieldPermissions` + a per-subject scope
              // read), reusing `visibleFields` already loaded above (only the scope-map read is new — one
              // extra indexed `field_permissions` read per debounced flush build, not per keystroke).
              const fieldScopeMap = await loadFieldPermissionScopeMap(pool.query.bind(pool), sheetId, actorId)
              const fieldPermissions = deriveFieldPermissions(visibleFields as any, capabilities, { fieldScopeMap })
              const writerPermissions = await fieldPermissionsOfWriters(Object.keys(patch), actorId, fieldPermissions, contributions, loadWriterFieldPermissions)
              const forbiddenWriteFieldIds = Object.keys(patch).filter((fid) => writerPermissions(fid).some((perms) => isFieldWriteForbidden(perms[fid])))
              if (forbiddenWriteFieldIds.length > 0) {
                // Fail-closed + atomic (F4): THROW a coarse, values-free error rather than returning null.
                // `executePatch` maps a null input to `return false`, which lands in flushNow's
                // `.then(applied => …)` branch and increments NEITHER success nor failure counter — a
                // per-subject deny would be metric-invisible. Throwing routes to the `.catch` branch
                // instead, so the deny increments `flushFailureCount` and is coarsely logged, matching how
                // a genuine write failure is observed on this entry point (there is no HTTP response here).
                throw new FieldWritePermissionDeniedError()
              }

              return {
                sheetId,
                changesByRecord,
                actorId,
                fields: fields as any,
                visiblePropertyFields: visibleFields as any,
                visiblePropertyFieldIds: new Set(visibleFields.map((f: any) => f.id)),
                attachmentFields: visibleFields.filter((f: any) => f.type === 'attachment') as any,
                fieldById: fieldById as any,
                capabilities,
                sheetScope,
                access: { userId: actorId, permissions: actorPerms, isAdminRole, ...org },
                // Mark bridge-originated writes so RecordWriteService does NOT
                // fire the Yjs invalidation hook on them — those writes ARE the
                // Y.Doc's authoritative content; wiping it would tear out any
                // live editor and re-seed from stale data (the bridge write
                // hasn't finished appearing in meta_records.data at that point).
                source: 'yjs-bridge' as const,
              }
            } catch (err) {
              // W1-3 F4: a per-subject field-write denial must propagate as a rejection (see the throw
              // above), NOT be folded into this generic "context unavailable" catch — otherwise it would
              // become a null return here too and the deny would be metric-invisible. Every OTHER error
              // (DB unavailable, record deleted mid-build, etc.) keeps the existing coarse-log + null-return
              // behavior.
              if (err instanceof FieldWritePermissionDeniedError) throw err
              // Same posture for a sheet deleted underneath an open session: a LOUD, coded refusal, not
              // a silent drop that would look identical to "record went away".
              if (err instanceof SheetNotLiveError) throw err
              // Everything else is thrown on as well: a record that is gone, or facts that could not be
              // read. Neither is "nothing to write". The content of this write is in the document and
              // not in the record, so the write is unsuccessful and its document ends.
              console.error(`[yjs-bridge] Failed to build write input for ${recordId}:`, err)
              throw err
            }
          },
          { mergeWindowMs: 200, maxDelayMs: 500 },
          (socketId) => yjsWsAdapter.getSocketUserId(socketId),
        )

        // Fresh write check for every realtime change, before it reaches the shared document: the
        // record write decision comes from the auth checker above; this one answers for the fields
        // the change touches, with the same property guards and per-subject field permissions the
        // flush below applies. A field that is not a field of the record's sheet is refused.
        yjsWsAdapter.setFieldWriteChecker(async (userId, recordId, fieldIds, fieldTypes, authenticatedTenantId) => {
          try {
            const query = pool.query.bind(pool)
            const recResult = await query('SELECT sheet_id FROM meta_records WHERE id = $1', [recordId])
            if (recResult.rows.length === 0) return false
            const sheetId = String((recResult.rows[0] as { sheet_id: unknown }).sheet_id)
            // Soft delete: a deleted sheet takes no realtime write.
            const liveness = await loadSheetLiveness(query, sheetId)
            if (liveness !== 'live') return false
            const fieldResult = await query(
              'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC',
              [sheetId],
            )
            const sheetFields = (fieldResult.rows as any[]).map((f: any) => {
              const prop = f.property && typeof f.property === 'object' ? f.property : {}
              return { id: String(f.id), name: String(f.name), type: f.type, property: prop, options: prop.options, order: Number(f.order ?? 0) }
            })
            const byId = new Map(sheetFields.map((f) => [f.id, f] as const))
            for (const fieldId of fieldIds) {
              const field = byId.get(fieldId)
              if (!field) return false
              if (isFieldReadOnlyForPeople(field as any)) return false
              if (field.property.hidden === true || field.property.permissionHidden === true) return false
              fieldTypes?.set(fieldId, field.type)
            }
            const visibleSheetFields = sheetFields.filter((f) => !(f.property.hidden === true || f.property.permissionHidden === true))
            const { capabilities } = await resolveSheetCapabilitiesForUser(query, sheetId, userId, authenticatedTenantId)
            const fieldScopeMap = await loadFieldPermissionScopeMap(query, sheetId, userId)
            const fieldPermissions = deriveFieldPermissions(visibleSheetFields as any, capabilities, { fieldScopeMap })
            return !fieldIds.some((fieldId) => isFieldWriteForbidden(fieldPermissions[fieldId]))
          } catch {
            // The facts could not be read: neither a yes nor a no.
            return 'unknown'
          }
        })
        // Every contributor of a merged write is checked again, for its own fields, right before the
        // write is persisted.
        yjsBridge.setContributionChecker((recordId, contribution) => yjsWsAdapter.checkContribution(recordId, contribution))
        if (this.realtimeProtection) {
          yjsWsAdapter.setRealtimeProtection(this.realtimeProtection.protection, this.realtimeProtection.connections)
        }
        yjsSyncService.setRetiredListener((recordId) => {
          yjsBridge.cancelPending([recordId])
          yjsBridge.unobserve(recordId)
          yjsWsAdapter.retireSubscriptions(recordId)
        })
        yjsWsAdapter.setBridge(yjsBridge)
        yjsWsAdapter.register(collabIO)

        // REST → Yjs invalidator: every REST write to meta_records.data
        // wipes the corresponding Y.Doc state so the next getOrCreateDoc
        // re-seeds from the authoritative DB row. Must cancel bridge
        // pending flushes FIRST — without that a 200–500ms debounced
        // bridge write would re-materialize the stale Yjs-cached value
        // on top of the just-committed REST change.
        const yjsInvalidate = createYjsInvalidator({ bridge: yjsBridge, syncService: yjsSyncService, adapter: yjsWsAdapter })
        // A document the sync service ends itself (a store write that was not stored, a stale lease)
        // goes through the same invalidation, and a record with a record write waiting or running is
        // not judged quiet.
        yjsSyncService.setSelfInvalidator(yjsInvalidate)
        // A record that somebody else wrote: whether its document may take that in instead of
        // ending. One switch; while it is off, nothing is attached and such a document ends.
        const yjsCatchUp = createYjsCatchUp({ sync: yjsSyncService, bridge: yjsBridge, adapter: yjsWsAdapter })
        if (YJS_CATCH_UP_ENABLED) yjsSyncService.setCatchUp(yjsCatchUp)
        if (YJS_CATCH_UP_ENABLED) yjsBridge.setCatchUp(yjsCatchUp)
        // Where documents catch up with their records, the writes they catch up with first make
        // sure they run in one transaction with what they leave behind.
        if (YJS_CATCH_UP_ENABLED) setMergeableWriteProbe(true)
        // A change that conflicts with a value taken in from the record ends the document for everybody.
        yjsWsAdapter.setConflictHandler((recordId) => {
          void yjsInvalidate([recordId]).catch((error) => {
            console.error(`[yjs] invalidation of record ${recordId} after a conflict failed:`, error)
          })
        })
        yjsSyncService.setActivityProbe((recordId) => yjsBridge.hasPendingRecord(recordId))
        yjsSyncService.setWriteProbe((recordId) => yjsBridge.hasRunningWrite(recordId))
        // Every record write of the bridge that does not end in a written record ends its document: a
        // refusal of the write service (validation, record lock, recovery, a changed column, a sheet that
        // is not live), an authorization reason, an input that could not be built, a record that is gone.
        // The content of such a write is in the document and not in the record. The editors are told
        // with the message they already handle, and a reopened document is built from the record.
        yjsBridge.setRefusalHandler(createUnsuccessfulWriteHandler(yjsInvalidate))
        recordWriteService.setPostCommitHooks([
          createYjsInvalidationPostCommitHook(yjsInvalidate),
        ])
        const univerMetaModule = await import('./routes/univer-meta')
        univerMetaModule.setYjsInvalidatorForRoutes(yjsInvalidate)

        this.yjsSyncMetricsSource = yjsSyncService
        this.yjsBridgeMetricsSource = yjsBridge
        this.yjsSocketMetricsSource = yjsWsAdapter
        const { shutdownYjs } = await import('./collab/yjs-shutdown')
        this.stopYjsDocuments = () => shutdownYjs({ adapter: yjsWsAdapter, bridge: yjsBridge, sync: yjsSyncService, transports: collabIO.engine })
        // Periodic sweep every 10 minutes: stored document content no control row names any more, and
        // control rows of records that are gone.
        this.yjsCleanupTimer = setInterval(async () => {
          try {
            const swept = await yjsDocumentStore.sweep()
            if (swept.contentRows > 0 || swept.controlRows > 0) {
              this.logger.info(`[yjs-cleanup] Removed ${swept.contentRows} unreachable Yjs content rows and ${swept.controlRows} control rows of records that are gone`)
            }
          } catch (err) {
            this.logger.error('[yjs-cleanup] Orphan cleanup failed', err as Error)
          }
        }, 10 * 60 * 1000) // 10 minutes
        this.yjsCleanupTimer.unref()

        this.logger.info('Yjs collaborative editing service initialized on /yjs namespace (bridge + auth + cleanup active)')
      } else {
        this.logger.warn('Yjs: CollabService IO not available, skipping')
      }
    } catch (e) {
      this.logger.error('Failed to initialize Yjs service', e as Error)
    }

    // Initialize Metrics Stream Service (real-time metrics over WebSocket)
    try {
      this.metricsStreamService = new MetricsStreamService()
      this.metricsStreamService.initialize(this.httpServer)
    } catch (e) {
      this.logger.error('Failed to initialize MetricsStreamService', e as Error)
    }

    // Both realtime servers are attached: from here on every connection they take over is tracked, so
    // the stop can end one that does not answer the close of its transport. When neither took the
    // upgrade (its start failed), nothing is tracked and such a request keeps its present answer.
    this.clientConnectionShutdown.arm(this.httpServer)

    // Initialize optional DingTalk interactive-card Stream worker (B-1 skeleton; default disabled).
    try {
      this.dingtalkInteractiveCardStreamWorker = new DingTalkInteractiveCardStreamWorker()
      await this.dingtalkInteractiveCardStreamWorker.initialize()
    } catch (e) {
      this.logger.error('Failed to initialize DingTalkInteractiveCardStreamWorker', e as Error)
    }

    this.installGlobalErrorHandler()

    this.assertStartupNotCancelled()
    if (this.startupDatabaseLossStep) {
      throw new Error(`Database connection lost during startup (${this.startupDatabaseLossStep}). Restart required before serving requests.`)
    }
    this.logger.info('Starting HTTP server listen phase...')
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          this.logger.error(`Port ${this.port} is already in use. Stop the process using it or set PORT to another value.`)
        } else if (err.code === 'EACCES') {
          this.logger.error(`Permission denied binding to port ${this.port}. Try a higher port or check permissions.`)
        } else {
          this.logger.error('HTTP server error', err)
        }
        reject(err)
      }

      this.httpServer.once('error', onError)
      const onListening = () => {
        this.httpServer.off('error', onError)
        try { this.assertStartupNotCancelled() } catch (error) { reject(error); return }

        // If port=0, update port to actual assigned port
        const addr = this.httpServer.address()
        if (addr && typeof addr === 'object') {
          this.port = addr.port
        }

        const displayHost = this.host ?? 'localhost'
        this.logger.info(`MetaSheet v2 core listening on http://${displayHost}:${this.port}`)
        this.logger.info(`Health:  http://${displayHost}:${this.port}/health`)
        this.logger.info(`Metrics: http://${displayHost}:${this.port}/metrics/prom`)
        this.logger.info(`Plugins: http://${displayHost}:${this.port}/api/plugins`)
        this.logger.info(`Events:  http://${displayHost}:${this.port}/api/events`)
        resolve()
      }

      // Preserve previous behavior: if no host specified, listen on all interfaces.
      if (this.host) {
        this.httpServer.listen(this.port, this.host, onListening)
      } else {
        this.httpServer.listen(this.port, onListening)
      }
    })

    try {
      this.assertStartupNotCancelled()
      // The injected worker is deliberately activated only after the HTTP listener is live.
      this.recoveryArchiveApplication.startWorker()
    } catch (error) {
      await this.stop('RECOVERY_ARCHIVE_RESTORE_WORKER_BOOT_FAILED')
      throw error
    }

    // Background tasks (after server starts listening)
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      this.stopOperationAuditRetention = startOperationAuditRetention({ logger: this.logger })
      this.stopAuditPartitionEnsure = startAuditLogPartitionEnsure({ logger: this.logger })
      this.stopMultitableAttachmentCleanup = startMultitableAttachmentCleanup({ logger: this.logger })
      this.stopMetaRevisionRetention = startMetaRevisionRetention({ logger: this.logger })
      this.stopFilesOrphanBlobRetention = startFilesOrphanBlobRetention({ logger: this.logger })
      this.stopMultitableAttachmentBlobPurge = startMultitableAttachmentBlobPurge({ logger: this.logger })
      this.stopNotificationRetention = startNotificationRetention({ logger: this.logger })
      this.stopApprovalPersonalNoticeWorker = startApprovalPersonalNoticeWorker(() =>
        this.logger.warn('Approval personal notification worker failed'))
    }

    this.registerProcessSignals()

    if (startElearningMediaWorkers && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      this.stopElearningMediaWorkers = startElearningMediaWorkers()
    }
  }

  /**
   * Binds the HTTP server for the fenced start (MO-A2b). The normal start binds it inline in startOnce, where
   * scripts/ops/elearning-media-ci-wiring.test.mjs pins its position between the media-route mount and the worker start.
   */
  private async listenHttp(): Promise<void> {
    this.assertStartupNotCancelled()
    this.logger.info('Starting HTTP server listen phase...')
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          this.logger.error(`Port ${this.port} is already in use. Stop the process using it or set PORT to another value.`)
        } else if (err.code === 'EACCES') {
          this.logger.error(`Permission denied binding to port ${this.port}. Try a higher port or check permissions.`)
        } else {
          this.logger.error('HTTP server error', err)
        }
        reject(err)
      }

      this.httpServer.once('error', onError)
      const onListening = () => {
        this.httpServer.off('error', onError)
        try { this.assertStartupNotCancelled() } catch (error) { reject(error); return }

        // If port=0, update port to actual assigned port
        const addr = this.httpServer.address()
        if (addr && typeof addr === 'object') {
          this.port = addr.port
        }

        const displayHost = this.host ?? 'localhost'
        this.logger.info(`MetaSheet v2 core listening on http://${displayHost}:${this.port}`)
        this.logger.info(`Health:  http://${displayHost}:${this.port}/health`)
        this.logger.info(`Metrics: http://${displayHost}:${this.port}/metrics/prom`)
        this.logger.info(`Plugins: http://${displayHost}:${this.port}/api/plugins`)
        this.logger.info(`Events:  http://${displayHost}:${this.port}/api/events`)
        resolve()
      }

      // Preserve previous behavior: if no host specified, listen on all interfaces.
      if (this.host) {
        this.httpServer.listen(this.port, this.host, onListening)
      } else {
        this.httpServer.listen(this.port, onListening)
      }
    })
  }

  private assertStartupNotCancelled(): void {
    if (this.startupSignal?.aborted || this.stopPromise) throw new Error('SERVER_STARTUP_CANCELLED')
  }
}

export function isCoreBackendDirectEntry(mainModule: unknown, currentModule: unknown): boolean {
  return mainModule === currentModule
}

export const coreBackendIsDirectEntry = isCoreBackendDirectEntry(require.main, module)

// 启动 - 仅在直接运行时启动服务器，测试或注入式 launcher 导入时不启动
if (
  coreBackendIsDirectEntry &&
  process.env.NODE_ENV !== 'test' &&
  !process.env.VITEST
) {
  Promise.resolve().then(async () => {
    const server = new MetaSheetServer()
    await server.start()
  }).catch((err) => {
    // eslint-disable-next-line no-console
    console.error('Failed to start MetaSheet v2 core:', err)
    process.exit(1)
  })
}

// ============================================================
// View Provider System Exports
// ============================================================

// T3-2 WorkdayCalendarPort exports — the approval SLA business-calendar port + registry.
export {
  getWorkdayCalendarRegistry,
  registerWorkdayCalendarProvider,
  unregisterWorkdayCalendarProvider,
  computeWorkdayDeadline,
  WORKDAY_SEARCH_CAP_DAYS,
} from './core/workday-calendar-port'
export type {
  WorkdayCalendarPort,
  WorkdayCalendar,
  RecurringWindow,
  WorkdayDeadlineResult,
} from './core/workday-calendar-port'

// View Config Provider exports
export { getViewConfigRegistry, registerViewConfigProvider, unregisterViewConfigProvider } from './core/view-config-registry'
export type { ViewConfigProvider, ViewConfigProviderRegistry, DatabasePool, BaseViewConfig, GalleryViewConfig, CalendarViewConfig, KanbanViewConfig } from './types/view-config'

// View Data Provider exports
export { getViewDataRegistry, registerViewDataProvider, unregisterViewDataProvider } from './core/view-data-registry'
export { getDefaultViewDataProvider, DefaultViewDataProvider } from './core/default-view-data-provider'
export type { ViewDataProvider, ViewDataProviderRegistry, DataPool, ViewDataContext, ViewDataQueryOptions, ViewDataResult, FilterCondition, SortOptions, PaginationOptions } from './types/view-data'

// Convenience exports from views router
export { registerViewConfigProviderSync, registerViewDataProviderSync } from './routes/views'

// ============================================================
// Plugin System Exports (Sprint 7)
// ============================================================

// Plugin Loader exports
export { PluginLoader } from './core/plugin-loader'
export type { LoadOptions, LoadedPlugin, CascadeReloadOptions, CascadeReloadResult } from './core/plugin-loader'

// Plugin State Manager exports (Hot Swap)
export {
  PluginStateManager,
  getPluginStateManager,
  resetPluginStateManager
} from './core/plugin-state-manager'
export type {
  PluginState,
  StateSerializer,
  HotSwapHooks,
  StateSaveOptions,
  StateRestoreResult
} from './core/plugin-state-manager'

// ============================================================
// Audit System Exports (Sprint 7 Day 2)
// ============================================================

// AuditService exports
export { AuditService } from './audit/AuditService'
export type {
  AuditContext,
  AuditOptions,
  AuditLogFilters,
  UserActivitySummary,
  SecurityEventSummary,
  DataChange,
  AuditMessageEvent
} from './audit/AuditService'

// AuditLogSubscriber exports (JSON Lines file writer)
export {
  AuditLogSubscriber,
  createAuditLogSubscriber
} from './audit/AuditLogSubscriber'
export type {
  AuditLogSubscriberOptions,
  AuditLogStats
} from './audit/AuditLogSubscriber'

// Health Aggregation Exports (Sprint 7 Day 4)
export {
  HealthAggregatorService,
  getHealthAggregator,
  resetHealthAggregator
} from './services/HealthAggregatorService'
export type {
  HealthStatus,
  SubsystemHealth,
  DatabaseHealth,
  MessageBusHealth,
  PluginSystemHealth,
  RateLimitingHealth,
  SystemResourceHealth,
  AggregatedHealth,
  HealthAggregatorConfig
} from './services/HealthAggregatorService'

/**
 * D-2 side-door delete recoverability — TYPED SDK ERRORS on the package's public surface (OD-6; review
 * P3-2). A plugin author catching a refused delete must be able to `instanceof` it, not string-match on
 * `err.code`. Both are only reachable with `MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED='true'`:
 *   - CapExceeded      — the record's inbound-edge count is over MULTITABLE_TOMBSTONE_CAPTURE_MAX_ROWS
 *                        (fail-closed: refused rather than run half-captured).
 *   - NonTransactional — the SDK's `deleteRecord` was wired outside a transaction (OD-7, fail-closed).
 */
export { MultitableRecordDeleteCapExceededError } from './multitable/record-errors'
export { MultitableSideDoorDeleteNonTransactionalError } from './multitable/side-door-delete-trash'
export { MultitableRecordVersionConflictError } from './multitable/record-errors'
