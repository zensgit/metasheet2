/**
 * Each count is reviewed at the enclosing function (the verb and path for an inline route).
 * The named fence can be in the caller of a helper that consumes already resolved authority.
 * The census checks the population, not dominance across function boundaries.
 */
import { readFileSync } from 'node:fs'
import { join, posix, relative, sep } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { FAMILIES } from '../org-isolation/manifests/entry-points'
import { isFnNode, resolveIdentifier } from '../utils/sheet-liveness-route-scan'

type Review = 'platform' | `behind the fence: ${string}` | `open: ${'MO-H10'} ${string}`
type Inventory = Record<string, Record<string, Review[]>>
type Counts = Record<string, Record<string, number>>

const behind = (call: string): Review => `behind the fence: ${call}`
const platform = 'platform'
const rooms = behind('resolveSheetCapabilitiesForUser → isSheetInsideFence (session organization before role)')
const yjs = behind('resolveSheetCapabilitiesForUser → isSheetInsideFence (session or Yjs contribution organization)')
const approval = behind('canReadApprovalInstance')
const sheet = behind('isSheetInsideFence')
const sheets = behind('sheetsInsideFence')
const base = behind('isBaseInsideFence')
const resolved = behind('resolveSheetCapabilities')
const readable = behind('resolveSheetReadableCapabilities')
const snapshot = behind('resolveSheetCapabilitiesForAccess')
// A page opened from a merged message has its authority from the delivery, asked with the organization of the session.
const readableOrDelivered = behind('resolveSheetReadableCapabilities / resolveSheetCapabilitiesForAccess')
const user = behind('resolveSheetCapabilitiesForUser')
const transaction = behind('resolveSheetCapabilitiesForUserOnQuery')
const readableSet = behind('resolveReadableSheetIds')
const listing = behind('filterReadableSheetRowsForAccess')
const recovery = behind('resolveRecoverySheetAuthority')
const recordLink = behind('resolveRecordLinkTargetAuthOnQuery')
// Asked without an organization: strict mode refuses every sheet here until the pipeline says for which tenant it reads.
const admitted = behind('evaluateWebhookOwnerSheetAccess → isSheetInsideFence')

// One reason per decision, in source order. Global role/permission derivation alone
// has no object. Scope and row calculations consume an already fenced sheet.
const shortcuts: Inventory = {
  'index.ts': {
    setCommentRoomAuthChecker: [rooms],
    setCommentTargetReadChecker: [user],
    setAuthChecker: [yjs],
  },
  'multitable/access.ts': {
    resolveRequestAccess: [platform],
    deriveCapabilities: [platform, platform, platform, platform, platform],
  },
  'multitable/approval-fwb-record-link.ts': {
    probeRecordLinkSubmitAuthConstantShape: [transaction, transaction],
  },
  'multitable/approval-projection-constants.ts': {
    restrictApprovalProjectionCapabilities: [platform], // Pure capability mask, no object lookup.
    restrictApprovalProjectionCapabilitiesPerRow: [sheet],
  },
  'multitable/batch-config-capture.ts': { captureIncludedBatchWorkflow: [base, sheet, snapshot] },
  'multitable/batch-posts.ts': { postIsComplete: [sheet, snapshot] },
  'multitable/batch-push-service.ts': { loadBatchSources: [sheet, snapshot] },
  'multitable/batch-rows.ts': { readableAutomationRows: [snapshot], loadBatchRowIds: [sheet, snapshot] },
  'multitable/batch-workflow-selection.ts': {
    linkedProject: [behind('fenceOrgOf / isSheetInsideFence')],
    workflowSelection: [behind('loadBatchSources')],
  },
  'multitable/business-assistant-follow-up.ts': { scopedItems: [behind('targetAccess → resolveSheetCapabilitiesForAccess')] },
  'multitable/business-assistant-policy.ts': { assistantSessionAuthorityCurrent: [platform, platform] },
  'multitable/business-assistant-procurement-source.ts': { loadProcurementViewRows: [behind('resolveAssistantProcurementContext')] },
  'multitable/context-check.ts': { requestAccess: [platform], visible: [snapshot, snapshot] },
  'multitable/copy-sheet-service.ts': { copyInsideTransaction: [snapshot] },
  'multitable/elearning-projection-access.ts': {
    canAccessElearningProjectionSheet: [behind('isSheetInsideFence / sheetsInsideFence'), behind('isSheetInsideFence / sheetsInsideFence')],
    canAccessElearningProjectionBase: [base, base],
  },
  'multitable/elearning-projection-constants.ts': { hasElearningProjectionAdminAuthority: [platform] },
  'multitable/history-projection.ts': { loadDeniedBySheet: [listing] },
  'multitable/manage-schema-permission.ts': { deriveCanManageFields: [platform] },
  'multitable/permission-derivation.ts': { canConfigureSharedView: [snapshot], deriveViewPermissions: [snapshot] },
  'multitable/permission-service.ts': {
    canConfigureSharedViewForAccess: [resolved],
    applySheetPermissionScope: [behind('isSheetInsideFence / sheetsInsideFence')],
    canReadWithSheetGrant: [behind('isSheetInsideFence / sheetsInsideFence'), behind('isSheetInsideFence / sheetsInsideFence')],
    applyContextSheetReadGrant: [sheet],
    applyContextSheetRecordWriteGrant: [sheet],
    applyContextSheetSchemaWriteGrant: [sheet],
    deriveCapabilityOrigin: [sheet],
    requiresOwnWriteRowPolicy: [snapshot],
    deriveDefaultRowActions: [readable],
    deriveRecordRowActions: [snapshot],
    buildRowActionOverrides: [readable],
    filterReadableSheetRowsForAccess: [sheets, sheets, sheets],
    resolveSheetCapabilitiesForAccess: [sheet],
    resolveReadableSheetIds: [sheets, sheets, sheets],
    resolveBaseReadableForAccess: [base],
    resolveCopyTargetWritable: [base],
  },
  'multitable/recovery-authorization-stability.ts': { resolveRecoverySheetAuthority: [behind('resolveDatabaseRecoverySheetAuthority')] },
  'multitable/recovery-plan-authorization.ts': { createRecoveryPlanAuthorization: [behind('resolveAuthority → resolveDatabaseRecoverySheetAuthority')] },
  'multitable/sheet-capabilities.ts': {
    deriveCapabilities: [platform, platform, platform, platform, platform],
    applyContextSheetReadGrant: [sheet],
    applyContextSheetRecordWriteGrant: [sheet],
    applyContextSheetSchemaWriteGrant: [sheet],
    resolveSheetCapabilitiesForUser: [sheet, sheet],
    requiresOwnWriteRowPolicy: [user],
    ensureRecordWriteAllowed: [user],
    canWriteRecord: [user],
  },
  'multitable/stock-preparation-bom-occurrence.ts': { resolveRegisteredOccurrence: [snapshot] },
  'multitable/stock-preparation-date-projection.ts': { readProjectTree: [readable] },
  'multitable/stock-preparation-execution-scope.ts': { executionActorAllowed: [sheet, snapshot] },
  'multitable/stock-preparation-project-sheet-schema-clamp.ts': {
    restrictStockPreparationProjectSheetSchemaCapabilities: [sheet],
    applyStockPreparationProjectSheetSchemaClamp: [sheet],
  },
  'multitable/submit-approval-permission.ts': { deriveCanSubmitApproval: [platform] },
  'multitable/plugin-sheet-read-authority.ts': { authorize: [admitted] },
  'multitable/webhook-delivery-authority.ts': { authorizeWebhookDeliveryWithQuery: [behind('webhookDeliveryFloor → evaluateWebhookOwnerSheetAccess')] },
  'routes/api-tokens.ts': { isAdminRequest: [platform] }, // Role flags only. requireOrgAdminAccess still requires membership.
  'routes/attendance-admin.ts': { 'GET /api/attendance-admin/users/:userId/access': [behind('resolveAttendanceAdminUserScope → resolveBatchUsers')] },
  'routes/comments.ts': {
    resolveCommentReadContext: [readable],
    resolveInboxReadableSheetIds: [listing],
    resolveCommentInboxScope: [behind('resolveInboxReadableSheetIds')],
  },
  'routes/dashboard.ts': { loadChartRecords: [behind('requireSheetRead')] },
  'routes/multitable-batch-push.ts': {
    'POST /batch-push-context/:instanceId/results → preWriteGuard': [behind('resultAuthority → loadBatchSources')],
    'GET /batch-push-context/:instanceId': [approval, sheet, behind('loadBatchSources')],
  },
  'routes/multitable-button.ts': { 'POST /sheets/:sheetId/records/:recordId/fields/:fieldId/button/run': [behind('requireRecordReadable')] },
  'routes/stock-preparation-row-handoffs.ts': {
    readFillProgress: [readable, readable],
    inspectRecords: [snapshot],
    'GET /stock-prep-flow-context/:instanceId': [approval],
  },
  'routes/univer-meta.ts': {
    resolveRelationAggregation: [readableSet],
    applyLookupRollup: [readableSet],
    hasSheetLifecycleAuthority: [snapshot],
    requireRecordReadable: [readable],
    loadDashboardSourceRows: [resolved],
    buildLinkSummaries: [readableSet],
    hasFullTableReadAccess: [behind('resolveSheetCapabilities / resolveRecoverySheetAuthority')],
    loadManualRowParentReadScope: [snapshot],
    loadViewRecordSelection: [readable],
    'GET /bases → countRecords': [listing],
    'GET /context': [snapshot, base],
    'GET /sheets/:sheetId/point-in-time': [readable],
    'GET /sheets/:sheetId/records/:recordId/history': [readable],
    'POST /sheets/:sheetId/records/:recordId/restore-preview': [readable],
    'POST /sheets/:sheetId/restore-batch-preview': [readable],
    'POST /sheets/:sheetId/records/:recordId/restore': [resolved],
    'POST /sheets/:sheetId/records/:recordId/restore-execute': [resolved],
    'POST /sheets/:sheetId/restore-batch-execute': [resolved],
    resolveRecoveryArchiveRestoreOwnerContext: [recovery],
    handleExactAnchorPreview: [resolved],
    handleExactAnchorExecute: [resolved],
    'POST /dashboard/query': [resolved],
    'GET /sheets/:sheetId/export-xlsx': [readable],
    'GET /sheets/:sheetId/view-aggregate → read': [readableOrDelivered],
    'GET /view → read': [readableOrDelivered, readableOrDelivered, readableOrDelivered, readableOrDelivered],
    'GET /form-context': [behind('resolveFormAuthority')],
    'GET /records': [readable],
    'GET /records-summary': [readable],
    'GET /fields/:fieldId/link-options': [readable],
    ensureAttachmentDownloadReadable: [readable],
    recordsHiddenFromCaller: [resolved],
    'GET /sheets/:sheetId/trash': [sheet],
    'POST /records/:recordId/restore → checkTrashRule': [resolved],
    'POST /crossbase/mirror-link → preWriteGuard': [resolved, readableSet], // Mirror link, destination and source.
  },
  'services/approval-record-link-options.ts': { listApprovalRecordLinkOptions: [recordLink] },
  'services/approval-record-link-read-projection.ts': { projectRecordLinkFormSnapshotsForViewerBatch: [recordLink] },
  'services/approval-record-link-txn-auth.ts': {
    resolveBaseReadableForUserOnQuery: [base],
    resolveSheetCapabilitiesForUserOnQuery: [platform, sheet], // First checks whether the role must be fetched.
    resolveRecordLinkTargetAuthOnQuery: [base, transaction],
  },
  'services/stock-preparation-fill-history-reader.ts': { targetFields: [snapshot], selectedRows: [snapshot], sourceSheets: [readableSet] },
  'services/stock-preparation-members-host.ts': { resolveWritableSheetIds: [snapshot] },
}

// A request fallback resolves its own session. A compatibility-only arm omits the
// argument only when the strict arm supplies it. Count those calls too.
const compatibility = (strictCall: string) => behind(`isMultiOrgStrict → ${strictCall} (omitted only in compatibility mode)`)
const preliminary = behind('preliminaryFullRead → resolveRecoverySheetAuthority')
const plugin = behind('assertPluginOwnsSheet / authorizeSelectedDispatch')
const queryScope = behind('assertPluginOwnsSheet / authorizeSelectedDispatch / sheetsInsideFence / resolveSheetReadableCapabilities')
const executionScope = behind('runScope → readableExecutions → executionSheetIdsInFence')
const recordRead = behind('requireRecordReadable')
const form = behind('resolveFormAuthority')
const requestSheet = behind('requestIncludesSheet')
const sourceSheet = behind('resolveSheetCapabilities / resolveRecoverySheetAuthority / actingForSheet')
const linkSource = behind('requireRecordReadable / resolveSheetCapabilities / resolveFormAuthority')
const editSheet = behind('resolveSheetCapabilities / requestIncludesSheet')
const destination = behind('strictDestinationOrg → actingOrgOf → destinations')
const omissions: Inventory = {
  // Same method name as ApiTokenService.createToken. This one mints only a bound external session.
  'auth/strict-dingtalk-entry.ts': { 'createToken → createToken': [behind('StrictTokenMinter → AuthService.createToken → STRICT_SESSION_SID_REQUIRED')] },
  'index.ts': {
    'setSheetRoomAuthChecker → loadSheetLiveness': [rooms],
    'setCommentRoomAuthChecker → loadSheetLiveness': [rooms],
    'setCommentTargetReadChecker → loadSheetLiveness': [user],
    'setAuthChecker → loadSheetLiveness': [yjs],
    'YjsRecordBridge → assertSheetLive (conditional)': [compatibility('contributionOrganization')],
    'setFieldWriteChecker → loadSheetLiveness': [yjs],
  },
  'integration/yida-sheet-source-host.ts': { 'loadFields → loadFieldsForSheet': [readable] },
  'integration/yida-source-reauthorization-host.ts': { 'loadFields → loadFieldsForSheet': [snapshot] },
  'multitable/automation-executor.ts': {
    'evaluateCrossBaseWriteGate → resolveCrossBaseWriteAuthority (conditional)': [behind('resolveCrossBaseWriteTarget → sheetsInsideFence')],
    'evaluateCrossBaseWriteGate → resolveCrossBaseWriteTarget (conditional)': [behind('actingForSheet → sheetsInsideFence')],
  },
  'multitable/batch-push-service.ts': { 'loadBatchSources → loadDatabaseFreshRecoveryAccess': [compatibility('loadDatabaseFreshRecoveryAccess')] },
  'multitable/automation-service.ts': {
    'crossBaseWriteTargetResolver → resolveCrossBaseWriteTarget': [behind('actingForSheet → sheetsInsideFence')],
    'retryExecution → ruleSheetLive': [behind('canReadSheet → isSheetInsideFence')],
    'resumeExecution → ruleSheetLive': [behind('canReadSheet → isSheetInsideFence')],
    'testRun → ruleSheetLive': [behind('resolveSheetCapabilities')],
    'writeApprovalResultBackCrossBase → evaluateCrossBaseWriteGate (conditional)': [sheet],
  },
  'multitable/cross-base-write-authority.ts': {
    'resolveCrossBaseWriteAuthority → resolveBaseWritable (conditional)': [behind('resolveCrossBaseWriteTarget → sheetsInsideFence / resolveSheetCapabilities')],
  },
  'multitable/exact-anchor-recovery-execute.ts': {
    'applyExactAnchorRecoveryAttempt → loadFieldsForSheet': [preliminary],
  },
  'multitable/permission-service.ts': { 'resolveSheetCapabilitiesForAccess → loadSheetLiveness': [sheet] },
  'multitable/plugin-sheet-read-authority.ts': { 'authorize → loadFieldsForSheet': [admitted] },
  'multitable/query-service.ts': {
    'loadSheetAndFields → loadSheetRow': [queryScope],
    'loadSheetAndFields → loadFieldsForSheet': [queryScope],
  },
  'multitable/record-service.ts': {
    'deleteRecord → loadFieldsForSheet': [resolved],
    'listDeletedRecords → loadFieldsForSheet': [resolved],
    'restoreRecord → loadFieldsForSheet': [resolved],
  },
  'multitable/records.ts': {
    'getRecord → loadSheetRow': [plugin],
    'loadSheetAndFields → loadSheetRow': [queryScope],
    'loadSheetAndFields → loadFieldsForSheet': [queryScope],
  },
  'multitable/recovery-archive-derived-processor.ts': {
    'bindRecoveryArchiveDerivedProcessor → loadFieldsForSheet': [behind('resolveAuthority → sheetsInsideFence')],
  },
  'multitable/recovery-plan-authorization.ts': {
    'createRecoveryAuthorizationStabilizer → loadFieldsForSheet': [preliminary],
    'createRecoveryPlanAuthorization → loadFieldsForSheet': [preliminary],
  },
  'multitable/recovery-authorization-stability.ts': {
    'resolveRecoverySheetAuthority → resolveDatabaseRecoverySheetAuthority (conditional)': [behind('fenceOrgOf (compatibility arm only)')],
  },
  'routes/admin-directory-routing-policy.ts': {
    'GET /:purpose/preview → resolveApprovalRequesterOrgRelations (conditional)': [behind('directoryActingOrgOf'), behind('directoryActingOrgOf')],
  },
  'routes/api-tokens.ts': {
    'requireSheetOutboundDestinationAccess → resolveSheetCapabilitiesForUser': [compatibility('resolveSheetCapabilitiesForUser')],
    'GET /api/multitable/dingtalk-groups → listDestinations': [destination],
    'POST /api/multitable/dingtalk-groups → createDestination (conditional)': [destination],
    'PATCH /api/multitable/dingtalk-groups/:id → updateDestination (conditional)': [destination],
    'DELETE /api/multitable/dingtalk-groups/:id → deleteDestination (conditional)': [destination],
    'GET /api/multitable/dingtalk-groups/:id/deliveries → getDestinationById (conditional)': [destination],
    'GET /api/multitable/dingtalk-groups/:id/deliveries → listDeliveries (conditional)': [destination],
    'POST /api/multitable/dingtalk-groups/:id/test-send → testSend (conditional)': [destination],
    'GET /api/multitable/webhooks → listWebhooks (conditional)': [destination],
    'POST /api/multitable/webhooks → createWebhook (conditional)': [destination],
    'PATCH /api/multitable/webhooks/:id → getWebhookById (conditional)': [destination],
    'PATCH /api/multitable/webhooks/:id → updateWebhook (conditional)': [destination],
    'DELETE /api/multitable/webhooks/:id → deleteWebhook (conditional)': [destination],
    'GET /api/multitable/webhooks/:id/deliveries → getWebhookById (conditional)': [destination],
    'GET /api/multitable/webhooks/:id/deliveries → listDeliveries (conditional)': [destination],
    'GET /api/multitable/webhooks/:id/deliveries → authorizeWebhookOwnerCurrentAccess (conditional)': [compatibility('authorizeWebhookOwnerCurrentAccess')],
  },
  'routes/approvals.ts': {
    'GET /api/approvals/directory/departments → resolveApprovalRequesterOrgRelations (conditional)': [compatibility('requireActingOrg')],
    'POST /api/approvals/:id/actions → isTemplateRuntimeInstance (conditional)': [compatibility('isTemplateRuntimeInstance')],
    'POST /api/approvals/:id/remind → canReadApprovalInstance (conditional)': [compatibility('canReadApprovalInstance')],
  },
  'routes/automation-test-run-sample.ts': {
    'withoutAttendanceMirrorWithheldFields → loadFieldsForSheet': [recordRead],
  },
  'routes/automation.ts': {
    'safeResolveExecutionNameMaps → resolveExecutionNameMaps (conditional)': [behind('listReadableExecutions → executionSheetIdsInFence')],
    'listReadableExecutions → listExecutions (conditional)': [executionScope, executionScope],
    'GET /sheets/:sheetId/automations/:ruleId/logs → getByRule (conditional)': [behind('authorizeRuleScopedRead → resolveSheetCapabilities')],
    'GET /sheets/:sheetId/automations/:ruleId/stats → getStats (conditional)': [behind('authorizeRuleScopedRead → resolveSheetCapabilities')],
    // Strict mode always passes the session organization, and without one the service finds no run.
    'POST /automation-executions/:executionId/retry → retryExecution (conditional)': [executionScope],
    'POST /automation/resume → resumeExecution (conditional)': [behind('suspensionInsideFence → isSheetInsideFence')],
  },
  'routes/comments.ts': {
    'loadBoundedMentionCandidates → listMentionCandidates (conditional)': [compatibility('listMentionCandidates')],
  },
  'routes/dashboard.ts': {
    'loadAllowedFieldIds → loadFieldsForSheet': [behind('requireSheetRead')],
  },
  'routes/multitable-ai.ts': {
    'POST /sheets/:sheetId/ai/suggest-formula → loadFieldsForSheet': [resolved],
    'POST /sheets/:sheetId/ai/shortcut/bulk-preview → registerPlan (conditional)': [readable],
    'POST /sheets/:sheetId/ai/shortcut/bulk-preview → loadSheetLiveness': [readable],
    'bulkPreviewSheetIsLive → loadSheetLiveness': [readable],
  },
  'routes/multitable-copy-sheet.ts': {
    'gateCopySource → loadSheetRow': [resolved],
    'POST /sheets/:sheetId/copy → loadFieldsForSheet': [behind('executeCopySheet → resolveCopyTargetWritable')],
  },
  'routes/univer-meta.ts': {
    'GET /sheets/:sheetId/automations/:ruleId/dingtalk-group-deliveries → listAutomationDingTalkGroupDeliveries (conditional)': [compatibility('listAutomationDingTalkGroupDeliveries')],
    'GET /context → loadFieldsForSheet': [snapshot],
    'GET /fields/:fieldId/link-options → loadFieldsForSheet': [readable],
    'GET /fields/:fieldId/link-options → loadSheetRow': [requestSheet],
    'GET /form-context → loadFieldsForSheet': [form],
    'GET /form-context → loadSheetRow': [form],
    'GET /people-search → loadFieldsForSheet': [readable],
    'GET /records-summary → loadFieldsForSheet': [readable],
    'GET /records/:recordId → loadFieldsForSheet': [recordRead],
    'GET /records/:recordId → loadSheetRow': [recordRead],
    'GET /records/:recordId/manual-parent-dependents → loadFieldsForSheet': [recordRead],
    'GET /sheets/:sheetId/export-xlsx → loadFieldsForSheet': [readable],
    'GET /sheets/:sheetId/export-xlsx → loadSheetRow': [readable],
    'GET /sheets/:sheetId/manual-rows/parent-options → loadFieldsForSheet': [readable],
    'GET /sheets/:sheetId/person-fields/:fieldId/directory → loadFieldsForSheet': [resolved],
    'GET /sheets/:sheetId/trash → loadFieldsForSheet': [resolved],
    'GET /sheets/:sheetId/view-aggregate → read → loadFieldsForSheet': [readableOrDelivered],
    'GET /view → read → loadFieldsForSheet': [readableOrDelivered],
    'PATCH /records/:recordId → loadSheetRow': [resolved],
    'PATCH /records/:recordId/manual-fields → loadFieldsForSheet': [recordRead],
    'PATCH /sheets/:sheetId → loadSheetRow': [resolved],
    'POST /person-fields/prepare → loadSheetRow': [sheet],
    'POST /records → loadFieldsForSheet': [resolved],
    'POST /sheets/:sheetId/formula/dry-run → loadFieldsForSheet': [behind('requireRecordReadable / resolveSheetCapabilities')],
    'POST /sheets/:sheetId/import-xlsx → loadFieldsForSheet': [resolved],
    'POST /views/:viewId/submit → loadFieldsForSheet': [form, form],
    'POST /views/:viewId/submit → loadSheetRow': [form],
    'applyLookupRollup → loadFieldsForSheet': [readableSet],
    'applyLookupRollup → loadSheetRow': [sourceSheet],
    'assistantSummaryInputs → loadFieldsForSheet': [readable],
    'isAttendanceMirrorFieldEditRefused → loadFieldsForSheet': [editSheet],
    'buildLinkSummaries → loadFieldsForSheet': [readableSet],
    'buildLinkSummaries → loadSheetRow': [linkSource, readableSet],
    'classifyFormulaTaint → loadSheetRow': [sourceSheet],
    'computeDependentLookupRollupRecords → loadSheetRow': [sourceSheet, sheets],
    'createManualSupplementRow → loadFieldsForSheet': [resolved],
    'hasFullTableReadAccess → loadFieldsForSheet': [sourceSheet],
    'loadAllowedFieldIds → loadFieldsForSheet': [readable],
    'loadAttendanceMirrorSourceGraph → loadFieldsForSheet': [sheet],
    'loadRevealedFieldIds → loadFieldsForSheet': [readable],
    'maskDerivedMirrorFieldIds → loadSheetRow': [linkSource, readableSet],
    'prepareManualRowCopy → loadFieldsForSheet': [recordRead],
    'resolveForeignFieldReadability → loadFieldsForSheet': [sheets],
    'resolveForeignFieldReadability → loadSheetRow': [sheets],
    'resolveRelationAggregation → loadFieldsForSheet': [readableSet],
    'resolveRelationAggregation → loadSheetRow': [sourceSheet],
    'resolveTaintedFormulaFieldIds → loadFieldsForSheet': [sourceSheet],
    'runRecoveryPostCommitSideEffects → loadFieldsForSheet': [sourceSheet],
    'validateLinkFieldConfig → loadSheetRow': [editSheet, requestSheet],
    'withholdAttendanceMirrorFieldIds → loadFieldsForSheet': [behind('resolveSheetReadableCapabilities / resolveSheetCapabilities')],
    'authorizeFieldRetypeConvertInTransaction → loadSheetLiveness': [recovery],
    'GET /context → loadSheetLiveness': [snapshot],
    'PUT /sheets/:sheetId/records/:recordId/permissions → loadSheetLiveness': [transaction],
    'DELETE /sheets/:sheetId/records/:recordId/permissions/:permissionId → loadSheetLiveness': [transaction],
    'POST /crossbase/mirror-link → preWriteGuard → resolveReadableSheetIds': [resolved],
    'GET /sheets/:sheetId/automations/:ruleId/dingtalk-person-deliveries → listAutomationDingTalkPersonDeliveries (conditional)': [compatibility('listAutomationDingTalkPersonDeliveries')],
    'GET /sheets/:sheetId/automations/:ruleId/dingtalk-person-deliveries → listAutomationDingTalkPersonDeliveries': [compatibility('listAutomationDingTalkPersonDeliveries')],
  },
  'services/AfterSalesApprovalBridgeService.ts': { 'loadApprovalSummaryForPlugin → getApproval': [compatibility('getApproval')] },
  'services/ApprovalProductService.ts': {
    'applyApprovalDepartureTransfer → resolveApprovalRequesterOrgRelations': [behind('isMultiOrgStrict → the manager the departure names, a member of its organization (looked up here only in compatibility mode)')],
  },
  'services/CollabService.ts': { 'emitSheetPresence → sheetPresenceSnapshot': [compatibility('deliverToRoom → sheetPresenceSnapshot')] },
  'services/ai-bulk-job-service.ts': { 'jobSheetIsLive → loadSheetLiveness': [behind('runGeneratePhase → isSheetInsideFence')] },
  'services/stock-preparation-members.ts': {
    'assertSheetsWritable → deps.resolveWritableSheetIds': [
      compatibility('resolveSheetCapabilitiesForAccess'), compatibility('resolveSheetCapabilitiesForAccess'),
    ],
    'describe → deps.resolveReadableSheetIds': [compatibility('resolveReadableSheetIds')],
  },
}

function counts(inventory: Inventory): Counts {
  return Object.fromEntries(Object.entries(inventory).map(([file, rows]) => [
    file, Object.fromEntries(Object.entries(rows).map(([key, reasons]) => [key, reasons.length])),
  ]))
}

function checkReviews(inventory: Inventory, families = FAMILIES) {
  for (const [file, rows] of Object.entries(inventory)) {
    for (const [key, reasons] of Object.entries(rows)) {
      for (const reason of reasons) {
        const site = `${file} ${key}`
        if (reason === 'platform') continue
        if (reason.startsWith('behind the fence: ')) {
          expect(reason.slice('behind the fence: '.length).trim(), site).not.toBe('')
          continue
        }
        const [, owner, family] = reason.split(' ')
        expect(families[family], site).toMatchObject({ owner, status: 'gap' })
      }
    }
  }
}

function unwrap(expr: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr) || ts.isAsExpression(expr)
    || ts.isTypeAssertionExpression(expr) || ts.isSatisfiesExpression(expr)) expr = expr.expression
  return expr
}

function nameOf(expr: ts.Expression): string | undefined {
  const node = unwrap(expr)
  if (ts.isIdentifier(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text
}

function functionName(fn: ts.SignatureDeclaration): string | undefined {
  if (fn.name) return fn.name.getText()
  const parent = fn.parent
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)
    || ts.isPropertySignature(parent)) return parent.name.getText()
  if (ts.isNewExpression(parent)) return nameOf(parent.expression)
  if (ts.isCallExpression(parent)) {
    const name = nameOf(parent.expression)
    const path = parent.arguments[0]
    if (name && path && ts.isStringLiteralLike(path) && path.text.startsWith('/')) return `${name.toUpperCase()} ${path.text}`
    if (name?.startsWith('set') && name.endsWith('Checker')) return name
  }
}

function enclosing(node: ts.Node): string {
  let nearest: string | undefined
  for (let at = node.parent; at; at = at.parent) {
    if (!isFnNode(at)) continue
    const name = functionName(at)
    if (name?.includes(' /')) return nearest ? `${name} → ${nearest}` : name
    nearest ??= name
  }
  return nearest ?? '<module>'
}

function note(counts: Counts, node: ts.Node, call?: string) {
  const file = node.getSourceFile().fileName
  const rows = counts[file] ??= {}
  const key = call ? `${enclosing(node)} → ${call}` : enclosing(node)
  rows[key] = (rows[key] ?? 0) + 1
}

// A plain copy, argument or object field is not itself a decision. Count the test once
// even when it is both an OR expression and the condition of an if or ternary.
function decision(expr: ts.Expression): ts.Node | undefined {
  let wrapped = false
  for (let at: ts.Node = expr; at.parent; at = at.parent) {
    const p = at.parent
    if (ts.isIfStatement(p) && p.expression === at) return p
    if (ts.isConditionalExpression(p)) {
      if (p.condition === at) return p
      continue
    }
    if (ts.isBinaryExpression(p)) {
      if (p.operatorToken.kind === ts.SyntaxKind.BarBarToken || p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return p
      if (p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return
    } else if (ts.isCallExpression(p)) {
      if (p.expression === at && nameOf(p.expression) !== 'isAdminRole') return
      if (p.expression !== at && nameOf(p.expression) !== 'Boolean') wrapped = true
    } else if (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) {
      if (p.expression !== at) return
    } else if (ts.isReturnStatement(p) || ts.isArrowFunction(p)) {
      return wrapped ? undefined : p
    } else if (!ts.isParenthesizedExpression(p) && !ts.isAwaitExpression(p) && !ts.isPrefixUnaryExpression(p) && !ts.isNonNullExpression(p)
      && !ts.isAsExpression(p) && !ts.isTypeAssertionExpression(p) && !ts.isSatisfiesExpression(p)) return
  }
}

type Slot = { index: number; field?: string }
type Signature = { file: string; pos: number; key: string; slots: Slot[] }
type Signatures = Map<string, Signature[]>
const orgNames = new Set([
  'access', 'authorityAccess', 'org', 'orgId', 'organizationId', 'tenantId', 'sessionOrgId', 'authenticatedTenantId', 'actingOrgId',
])
const accessTypes = new Set(['OrgBoundAccess', 'ResolvedRequestAccess', 'AutomationStoredRunSheetCheck'])
const inputFields: Record<string, string> = {
  AdmittedInboxScope: 'orgId',
  BulkJobGenerationPlan: 'authenticatedTenantId',
  ElearningProjectionAccess: 'authenticatedTenantId',
  EnsureSheetInput: 'access',
  MetricsSummaryQuery: 'tenantId',
  PendingViewer: 'orgId',
  RecordCreateInput: 'access',
  InstallMultitableTemplateInput: 'access',
  SubmitRecordApprovalActor: 'authenticatedTenantId',
}

// Read the parameter positions from declarations, including defaulted parameters and
// optional fields in input literals. The stock-preparation port has a different arity.
function discover(source: ts.SourceFile, signatures: Signatures) {
  function fields(type: ts.TypeLiteralNode, prefix = ''): string[] {
    return type.members.flatMap(prop => {
      if (!ts.isPropertySignature(prop)) return []
      const name = prop.name.getText()
      if (prop.questionToken && orgNames.has(name)) return [prefix + name]
      return prop.type && ts.isTypeLiteralNode(prop.type) ? fields(prop.type, prefix + name + '.') : []
    })
  }

  function visit(node: ts.Node) {
    if (isFnNode(node) || ts.isFunctionTypeNode(node) || ts.isMethodSignature(node)) {
      const name = functionName(node)
      if (name) {
        const slots: Slot[] = []
        node.parameters.forEach((p, index) => {
          const type = p.type
          const typeName = type && ts.isTypeReferenceNode(type) ? type.typeName.getText() : ''
          if ((p.questionToken || p.initializer) && (orgNames.has(p.name.getText())
            || accessTypes.has(typeName)
            || (name === 'validateStockPrepOverviewResultWritebackTargets' && p.name.getText() === 'ruleSheetId')
            || (typeName === 'Pick' && type && ts.isTypeReferenceNode(type) && type.typeArguments?.[0].getText() === 'OrgBoundAccess')
            || (type && ts.isIntersectionTypeNode(type) && type.types.some(t => t.getText() === 'OrgBoundAccess')))) {
            slots.push({ index })
          } else if (isFnNode(node) && inputFields[typeName]) {
            slots.push({ index, field: inputFields[typeName] })
          } else if (type && ts.isTypeLiteralNode(type)) {
            for (const field of fields(type)) slots.push({ index, field })
          }
        })
        if (slots.length) {
          const key = ts.isFunctionTypeNode(node) ? `deps.${name}` : name
          const targets = signatures.get(name) ?? []
          targets.push({ file: source.fileName, pos: node.pos, key, slots })
          signatures.set(name, targets)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

// Keep conditional arguments distinct so removing the strict arm also changes the inventory.
type Supply = 'supplied' | 'conditional' | 'missing'

function supply(arg: ts.Expression | undefined, field?: string, depth = 0): Supply {
  if (!arg || depth > 12) return 'missing'
  const value = unwrap(arg)
  const inspect = (expr: ts.Expression, key = field) => supply(expr, key, depth + 1)
  if (ts.isConditionalExpression(value)) {
    const yes = inspect(value.whenTrue)
    const no = inspect(value.whenFalse)
    return yes === no ? yes : 'conditional'
  }
  if (ts.isSpreadElement(value)) {
    const spread = unwrap(value.expression)
    return ts.isArrayLiteralExpression(spread) ? supply(spread.elements[0], field, depth + 1) : 'conditional'
  }
  if (ts.isVoidExpression(value) || value.kind === ts.SyntaxKind.NullKeyword) return 'missing'
  if (ts.isIdentifier(value)) {
    if (value.text === 'undefined') return 'missing'
    const binding = resolveIdentifier(value, value.text)
    if (binding.kind === 'value' && binding.declaration.initializer) return inspect(binding.declaration.initializer)
  }
  if (!ts.isObjectLiteralExpression(value)) return 'supplied'
  if (!field) return value.properties.length === 0 ? 'missing' : 'supplied'
  const [head, ...tail] = field.split('.')
  let result: Supply = 'missing'
  for (const prop of value.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spread = inspect(prop.expression)
      if (spread !== 'missing' && result !== 'supplied') result = spread
    } else if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const key = ts.isStringLiteralLike(prop.name) ? prop.name.text : prop.name.getText()
      if (key === head) result = inspect(ts.isPropertyAssignment(prop) ? prop.initializer : prop.name, tail.join('.'))
    }
  }
  return result
}

function argumentSupply(call: ts.CallExpression, name: string, slots: Slot[]): Supply {
  const inputs = slots.map(({ index, field }) => supply(call.arguments[index], field))
  // Session and sessionless scopes are alternatives. DingTalk's destination and session are independent.
  const alternatives = name === 'resolveSheetCapabilitiesForUser'
  if (alternatives && inputs.includes('supplied')) return 'supplied'
  if (!alternatives && inputs.includes('missing')) return 'missing'
  if (inputs.includes('conditional')) return 'conditional'
  return inputs[0]!
}

// Resolve declarations only for candidate calls. Imported modules are parsed on demand,
// without loading a project, its type libraries or a type checker. An unknown receiver
// is deliberately inconclusive: the caller must then account for the omission.
type ReadModule = (file: string) => ts.SourceFile | undefined

function callDeclaration(expr: ts.Expression, read: ReadModule): ts.Node | undefined {
  function imported(from: ts.Node, specifier: ts.Expression) {
    if (!ts.isStringLiteral(specifier) || !specifier.text.startsWith('.')) return
    const path = posix.join(posix.dirname(from.getSourceFile().fileName), specifier.text)
    const base = path.endsWith('.js') ? path.slice(0, -3) : path
    return read(base + '.ts') ?? read(base + '/index.ts') ?? read(path)
  }

  function local(declarations: readonly (ts.VariableDeclaration | ts.ParameterDeclaration)[], name: string, depth: number) {
    for (const d of declarations) {
      if (ts.isIdentifier(d.name)) {
        if (d.name.text === name) return d
      } else {
        for (const item of d.name.elements) {
          if (!ts.isBindingElement(item) || item.name.getText() !== name) continue
          // Even an untyped destructured binding shadows the outer declaration.
          return resolve(d.type ?? d.initializer, depth + 1, (item.propertyName ?? item.name).getText()) ?? item
        }
      }
    }
  }

  function binding(scope: ts.SourceFile | ts.Block, name: string, depth: number): ts.Node | undefined {
    for (const s of scope.statements) {
      if (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) {
        const names = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : s.exportClause
        if (!names || !s.moduleSpecifier) continue
        if (ts.isNamespaceImport(names) || ts.isNamespaceExport(names)) {
          if (names.name.text === name) return imported(s, s.moduleSpecifier)
          continue
        }
        const spec = names.elements.find(item => item.name.text === name)
        if (spec) {
          const file = imported(s, s.moduleSpecifier)
          return file && resolve(file, depth + 1, (spec.propertyName ?? spec.name).text)
        }
      } else if (ts.isVariableStatement(s)) {
        const variable = local(s.declarationList.declarations, name, depth)
        if (variable) return variable
      } else if ((ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)
        || ts.isFunctionDeclaration(s)) && s.name?.text === name) return s
    }
  }

  function lookup(id: ts.Identifier, depth: number): ts.Node | undefined {
    for (let scope = id.parent; scope; scope = scope.parent) {
      if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
        const found = binding(scope, id.text, depth)
        if (found) return found
      } else if (isFnNode(scope)) {
        const param = local(scope.parameters, id.text, depth)
        if (param) return param
      } else if (ts.isForOfStatement(scope) && ts.isVariableDeclarationList(scope.initializer)) {
        const pattern = scope.initializer.declarations[0]?.name
        if (!pattern || !ts.isArrayBindingPattern(pattern)) continue
        const index = pattern.elements.findIndex(e => ts.isBindingElement(e) && e.name.getText() === id.text)
        if (index < 0) continue
        const collection = resolve(scope.expression, depth + 1)
        if (collection && ts.isTypeReferenceNode(collection) && collection.typeName.getText() === 'Map') {
          return collection.typeArguments?.[index]
        }
      }
    }
  }

  function resolve(node: ts.Node | undefined, depth = 0, member?: string): ts.Node | undefined {
    if (!node || depth > 32) return
    const next = (other?: ts.Node) => resolve(other, depth + 1, member)
    if (ts.isIdentifier(node)) return next(lookup(node, depth))
    if (node.kind === ts.SyntaxKind.ThisKeyword) return next(ts.findAncestor(node, ts.isClassLike))
    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isNewExpression(node)
      || ts.isAwaitExpression(node) || ts.isSatisfiesExpression(node)) return next(node.expression)
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isTypeAliasDeclaration(node)
      || ts.isGetAccessorDeclaration(node) || ts.isPropertySignature(node)) return next(node.type)
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node)) {
      return next(node.type ?? node.initializer)
    }
    if (ts.isPropertyAssignment(node)) return next(node.initializer)
    if (ts.isTypeReferenceNode(node)) {
      if (node.typeName.getText() === 'Map') return node
      if (node.typeName.getText() === 'Pick') return next(node.typeArguments?.[0])
      return next(node.typeName)
    }
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
      const choices = node.types.filter(t => t.kind !== ts.SyntaxKind.UndefinedKeyword
        && !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword))
      if (ts.isUnionTypeNode(node) && choices.length !== 1) return
      const matches = choices.map(next).filter(Boolean)
      return matches.length === 1 ? matches[0] : undefined
    }
    if (ts.isCallExpression(node)) {
      const fn = resolve(node.expression, depth + 1)
      return fn && ts.isFunctionLike(fn) ? next(fn.type) : undefined
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = nameOf(node)
      return key ? next(resolve(node.expression, depth + 1, key)) : undefined
    }
    if (!member) return node
    if (ts.isSourceFile(node)) return resolve(binding(node, member, depth), depth + 1)
    if (ts.isClassLike(node) || ts.isInterfaceDeclaration(node) || ts.isTypeLiteralNode(node) || ts.isObjectLiteralExpression(node)) {
      const members = ts.isObjectLiteralExpression(node) ? node.properties : node.members
      const found = members.find(m => m.name?.getText() === member)
      if (!found && ts.isClassLike(node)) {
        const constructor = node.members.find(ts.isConstructorDeclaration)
        const property = constructor?.parameters.find(p => ts.isParameterPropertyDeclaration(p, constructor) && p.name.getText() === member)
        return resolve(property, depth + 1)
      }
      return resolve(found, depth + 1)
    }
  }

  const target = resolve(expr)
  if (!target || !ts.isFunctionLike(target)) return
  // An adapter can reuse the scoped method's input through Parameters<Service['method']>[i].
  for (const [index, param] of target.parameters.entries()) {
    const type = param.type
    if (!type || !ts.isIndexedAccessTypeNode(type) || type.indexType.getText() !== String(index)) continue
    const args = type.objectType
    if (!ts.isTypeReferenceNode(args) || args.typeName.getText() !== 'Parameters') continue
    const method = args.typeArguments?.[0]
    if (method && ts.isIndexedAccessTypeNode(method) && ts.isLiteralTypeNode(method.indexType)
      && ts.isStringLiteral(method.indexType.literal) && method.indexType.literal.text === functionName(target)) {
      return resolve(method.objectType, 0, method.indexType.literal.text)
    }
  }
  return target
}

function scan(source: ts.SourceFile, signatures: Signatures, roles: Counts, calls: Counts, read: ReadModule) {
  const checkRoles = ['index.ts', 'multitable', 'routes', 'services'].includes(source.fileName.split('/')[0])
  const seen = new Set<ts.Node>()
  const aliases = new Map<string, string>()
  const admin = (name: string) => name === 'isAdminRole' || name === 'isAdmin'

  function bind(scope: Map<string, string>, local: string, init?: ts.Expression) {
    let value = init && unwrap(init)
    while (value && (ts.isAwaitExpression(value) || (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.ExclamationToken))) {
      value = unwrap(ts.isAwaitExpression(value) ? value.expression : value.operand)
    }
    if (value && ts.isCallExpression(value)) {
      if (nameOf(value.expression) === 'isAdminOnQuery') return scope.set(local, 'isAdminRole')
      if (nameOf(value.expression) === 'Boolean') value = value.arguments[0]
    }
    if (value && ts.isBinaryExpression(value) && [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(value.right.kind)) {
      value = value.left
    }
    const from = value && nameOf(value)
    const target = from && (scope.get(from) ?? from)
    if (target && (admin(target) || signatures.has(target))) scope.set(local, target)
    else scope.delete(local)
  }

  function visit(node: ts.Node, scope = aliases) {
    if (ts.isBlock(node) || isFnNode(node)) scope = new Map(scope)
    if (ts.isImportSpecifier(node) || ts.isBindingElement(node)) {
      const key = node.propertyName ?? node.name
      if (ts.isIdentifier(node.name) && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) {
        if (admin(key.text) || signatures.has(key.text)) scope.set(node.name.text, key.text)
        else scope.delete(node.name.text)
      }
    } else if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
      bind(scope, node.name.text, node.initializer)
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      bind(scope, node.left.text, node.right)
    }
    if (checkRoles && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
      const name = nameOf(node)
      if (name && admin(ts.isIdentifier(node) ? scope.get(name) ?? name : name)) {
        const test = decision(node)
        if (test && !seen.has(test)) {
          seen.add(test)
          note(roles, node)
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const raw = nameOf(node.expression)
      if (raw) {
        const name = ts.isIdentifier(node.expression) ? scope.get(raw) ?? raw : raw
        const candidates = signatures.get(name)
        if (candidates) {
          // Resolve lazily. Only a declaration proven to be a different function
          // can exempt a call. A dynamic receiver must still be reviewed.
          const possible = candidates.map(target => ({
            target, state: argumentSupply(node, name, target.slots),
          })).filter(item => item.state !== 'supplied')
          if (possible.length) {
            const declaration = callDeclaration(node.expression, read)
            const match = possible.find(({ target }) => !declaration ||
              (declaration.getSourceFile().fileName === target.file && declaration.pos === target.pos))
            if (match) note(calls, node, match.target.key + (match.state === 'conditional' ? ' (conditional)' : ''))
          }
        }
      }
    }
    ts.forEachChild(node, child => visit(child, scope))
  }
  visit(source)
}

function parse(file: string, code: string) {
  return ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
}

function census() {
  const root = join(__dirname, '../../src')
  const files = ts.sys.readDirectory(root, ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts'],
    ['**/__tests__/**', '**/tests/**', '**/node_modules/**', '**/*.test.*', '**/*.spec.*', '**/*.d.ts'])
    .map(path => relative(root, path).split(sep).join('/'))
  const code = new Map(files.map(file => [file, readFileSync(join(root, file), 'utf8')]))
  const signatures: Signatures = new Map()
  for (const [file, text] of code) {
    if (['multitable', 'org', 'services'].includes(file.split('/')[0])) discover(parse(file, text), signatures)
  }
  const roles: Counts = {}
  const calls: Counts = {}
  // Parse imported declarations on demand. Retaining every AST in src would
  // unnecessarily compete with the other guards in the same worker.
  const modules = new Map<string, ts.SourceFile>()
  const read: ReadModule = file => {
    const text = code.get(file)
    if (text === undefined) return
    if (!modules.has(file)) modules.set(file, parse(file, text))
    return modules.get(file)
  }
  const names = ['isAdmin', '\\u', ...signatures.keys()]
  for (const [file, text] of code) {
    if (!names.some(name => text.includes(name))) continue
    scan(modules.get(file) ?? parse(file, text), signatures, roles, calls, read)
  }
  return { roles, calls, signatures }
}

const sample = 'routes/sample.ts'
function inspect(code: string, modules: Record<string, string> = {}) {
  const source = parse(sample, code)
  const signatures: Signatures = new Map()
  const roles: Counts = {}
  const calls: Counts = {}
  const imports = new Map(Object.entries(modules).map(([file, text]) => [file, parse(file, text)]))
  for (const file of imports.values()) discover(file, signatures)
  discover(source, signatures)
  scan(source, signatures, roles, calls, file => imports.get(file))
  return { roles: roles[sample] ?? {}, calls: calls[sample] ?? {} }
}

describe('multitable administrator decisions and optional organization arguments', () => {
  it.each([
    'if (access.isAdminRole) return true',
    'if (access.isAdminRole()) return true',
    'if (known ? access.isAdminRole : false) return true',
    'const { isAdminRole } = access; if (isAdminRole) return rows',
    'const { isAdminRole: skip } = access; if (!skip) check()',
    'const isAdmin = access.isAdminRole; if (!isAdmin) await check()',
    'const elevated = access.isAdminRole; const skip = elevated; return skip ? rows : allowed',
    'return rows.filter(row => access.isAdminRole || row.owner === user)',
    'return rows.filter(({isAdminRole: allowed}) => allowed)',
    'let pass; pass = access.isAdminRole === true; if (!pass) check()',
    'const pass = await isAdminOnQuery(q, user); return pass || allowed',
    'return canRead || access?.isAdminRole',
    "return access['isAdminRole'] || canRead",
  ])('finds the decision in %s', body => {
    expect(inspect(`async function review() { ${body} }`).roles).toEqual({ review: 1 })
  })

  it('separates handlers, counts repeat decisions and ignores unrelated locals, comments and strings', () => {
    const { roles } = inspect(`
      // if (isAdminRole) return true
      const message = 'ok || access.isAdminRole'
      router.get('/one', () => {
        const { isAdminRole: skip } = access
        if (skip) return rows
        return rows.filter(row => skip || row.allowed)
      })
      router.get('/two', ({ isAdminRole: pass }) => pass ? rows : [])
      function other(skip) { if (skip) return true }
      function copy() { return { isAdminRole: access.isAdminRole } }
    `)
    expect(roles).toEqual({ 'GET /one': 2, 'GET /two': 1 })
  })

  it('finds omitted and explicit empty arguments through aliases, methods, defaults and options', () => {
    const { calls } = inspect(`
      function live(q, id, access?: OrgBoundAccess) {}
      function readable(q, org: OrgBoundAccess = {}) {}
      function notify(options: { access?: OrgBoundAccess }) {}
      function check() {
        const probe = live
        const empty = undefined
        const options = { userId }
        probe(q, id)
        live(q, id, empty)
        service.live(q, id, void 0)
        live(q, id, session)
        live(q, id, ...(strict ? [session] : []))
        live(q, id, strict ? session : undefined)
        notify({ ...(strict ? { access: session } : {}) })
        readable(q)
        readable(q, {})
        readable(q, session)
        notify(options)
        notify({ access: undefined })
        notify({ access: session })
      }
    `)
    expect(calls).toEqual({
      'check → live': 3, 'check → readable': 2, 'check → notify': 2,
      'check → live (conditional)': 2, 'check → notify (conditional)': 1,
    })
  })

  it('recognizes a sessionless organization and a renamed import', () => {
    const { calls } = inspect(`
      import { resolveSheetCapabilitiesForUser as resolve } from './permissions'
      function check() {
        resolve(q, id, user)
        resolve(q, id, user, tenant)
        resolve(q, id, user, undefined, { actingOrgId })
      }
    `, {
      'routes/permissions.ts': "export declare function resolveSheetCapabilitiesForUser(q, id, user, authenticatedTenantId?: string, acting?: Pick<OrgBoundAccess, 'actingOrgId'>): void",
    })
    expect(calls).toEqual({ 'check → resolveSheetCapabilitiesForUser': 1 })
  })

  it('follows renamed and namespace imports, including same-name exports from different modules', () => {
    const { calls } = inspect(`
      import { createToken as issue } from '../services/scoped'
      import { createToken } from '../services/other'
      import * as scoped from '../services/scoped'
      import * as other from '../services/other'
      function check() {
        const mint = issue
        mint(user)
        issue(user, access)
        scoped.createToken(user)
        createToken(user)
        other.createToken(user)
      }
    `, {
      'services/scoped.ts': 'export function createToken(user, access?: OrgBoundAccess) {}',
      'services/other.ts': 'export function createToken(user) {}',
    })
    expect(calls).toEqual({ 'check → createToken': 2 })
  })

  it('follows the declaring class, this, constructed variables, imported instances and typed properties', () => {
    const { calls } = inspect(`
      import { Logs as Scoped, logs } from '../services/logs'
      import { Logs, logs as other } from '../services/other'
      class Local {
        getStats() {}
        private service: Scoped
        private other = new Logs()
        check() {
          this.getStats()
          this.service.getStats()
          this.other.getStats()
          const direct = new Scoped()
          const alias = direct
          alias.getStats()
          logs.getStats()
          other.getStats()
        }
      }
    `, {
      'services/logs.ts': 'export class Logs { getStats(org?: OrgBoundAccess) {} } export const logs = new Logs()',
      'services/other.ts': 'export class Logs { getStats() {} } export const logs = new Logs()',
    })
    expect(calls).toEqual({ 'check → getStats': 3 })
  })

  it('distinguishes interface methods and their argument positions, and counts unresolved receivers', () => {
    const { calls } = inspect(`
      interface Logs { getStats(access?: OrgBoundAccess): void }
      interface Other { getStats(): void }
      interface Ports { logs: Logs; other: Other }
      class ByRule { getStats(id: string, org?: OrgBoundAccess) {} }
      function check(ports: Ports, byRule: ByRule, unknown) {
        ports.logs.getStats()
        ports.logs.getStats(access)
        ports.other.getStats()
        byRule.getStats(id)
        unknown.getStats()
        getUnknown().getStats()
      }
    `)
    expect(calls).toEqual({ 'check → getStats': 4 })
  })

  it('does not use an outer receiver for a shadowed or destructured binding', () => {
    const { calls } = inspect(`
      class Scoped { getStats(access?: OrgBoundAccess) {} }
      class Other { getStats() {} }
      const receiver = new Other()
      function dynamic({ receiver }) { receiver.getStats() }
      function nested(input) {
        const { receiver } = input
        receiver.getStats()
      }
      function wrong() { receiver.getStats() }
    `)
    expect(calls).toEqual({ 'dynamic → getStats': 1, 'nested → getStats': 1 })
  })

  it('follows constructor properties and factory return types through re-exports', () => {
    const { calls } = inspect(`
      import { scoped, other, type Queries, type Unrelated } from '../services'
      class Route {
        constructor(private queries: Queries, readonly other: Unrelated) {}
        check() { this.queries.getStats(); scoped().getStats() }
        wrong() { this.other.getStats(); other().getStats() }
      }
    `, {
      'services/index.ts': "export { scoped, other, Queries, Unrelated } from './queries'",
      'services/queries.ts': `
        export interface Queries { getStats(org?: OrgBoundAccess): void }
        export interface Unrelated { getStats(): void }
        export function scoped(): Queries {}
        export function other(): Unrelated {}
      `,
    })
    expect(calls).toEqual({ 'check → getStats': 2 })
  })

  it('follows the original parameter when a local adapter borrows a method signature', () => {
    const { calls } = inspect(`
      class Jobs { registerPlan(jobId, input: { access?: OrgBoundAccess }) {} }
      const adapter = {
        registerPlan(jobId, input: Parameters<Jobs['registerPlan']>[1]) {
          jobs.registerPlan(jobId, input)
        },
      }
      function check() {
        adapter.registerPlan(id, {})
        adapter.registerPlan(id, { access })
      }
    `)
    expect(calls).toEqual({ 'check → registerPlan': 1 })
  })

  it('counts record service and writeback origins while excluding unrelated creation functions', () => {
    const { calls } = inspect(`
      class RecordService { createRecord(input: RecordCreateInput) {} }
      function createRecord(input) {}
      function validateStockPrepOverviewResultWritebackTargets(q, type, config, actions, ruleSheetId?: string) {}
      function check(service: RecordService) {
        service.createRecord({ sheetId })
        service.createRecord({ sheetId, access })
        createRecord({ sheetId })
        validateStockPrepOverviewResultWritebackTargets(q, type, config, actions)
        validateStockPrepOverviewResultWritebackTargets(q, type, config, actions, sheetId)
      }
    `)
    expect(calls).toEqual({ 'check → createRecord': 1, 'check → validateStockPrepOverviewResultWritebackTargets': 1 })
  })

  it('keeps untyped calls even when their arity differs from a known method', () => {
    const { calls } = inspect(`
      class Rules { updateRule(id, sheet, change, access?: OrgBoundAccess) {} }
      function check(receiver) { receiver.updateRule(id, change) }
    `)
    expect(calls).toEqual({ 'check → updateRule': 1 })
  })

  it('rejects an open review when its family is sealed', () => {
    const entry = { [sample]: { review: ['open: MO-H10 MX-42'] } } satisfies Inventory
    expect(() => checkReviews(entry, { 'MX-42': { ...FAMILIES['MX-42'], owner: 'MO-H10', status: 'sealed' } })).toThrow('routes/sample.ts review')
  })

  it('matches the reviewed sites in both directions', () => {
    const { roles, calls, signatures } = census()
    for (const name of [
      'loadSheetLiveness', 'loadSheetLivenessBatch', 'isSheetLive', 'assertSheetLive', 'resolveBaseWritable',
      'loadSheetRow', 'loadFieldsForSheet', 'getStats', 'getByRule', 'listExecutions', 'resolveExecutionNameMaps',
      'deleteChart', 'closeSheetGridExport', 'readSheetGridExportClosure', 'validateStockPrepOverviewResultWritebackTargets',
      'createRecord',
    ]) {
      expect(signatures.has(name), name).toBe(true)
    }
    checkReviews(shortcuts)
    checkReviews(omissions)
    expect({ roles, calls }).toEqual({ roles: counts(shortcuts), calls: counts(omissions) })
  }, 120_000)
})
