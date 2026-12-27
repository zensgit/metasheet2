// Record drawer + Form view chrome string table — single source for
// MetaRecordDrawer.vue and MetaFormView.vue (T3B1) localization.
//
// EN + ZH both explicit, same convention as workbench-labels.ts and
// meta-core-labels.ts. Components read `useLocale().isZh` and call
// `recordLabel(key, isZh)` for static strings, or the helpers below
// for interpolated strings.
//
// Scope: see docs/development/multitable-t3b1-record-form-i18n-design-20260520.md.
//
// Intentional cross-module reuse from meta-core-labels.ts (T3A2):
//   - Field-editor placeholders: cell.barcodePlaceholder, cell.locationPlaceholder
//   - Boolean editor: cell.yes, cell.no
//   - Attachment chrome: cell.clearAll, attachmentActionHint (with the new
//     T3B1 `mode='add'` variant), attachmentActivityLabel,
//     cell.uploadFailed / cell.removeFailed / cell.clearFailed
//   - Field comment aria label: commentForField (used by MetaFormView)
//
// These are not duplicated here — T3B1 imports them from meta-core-labels.
//
// T3B2 (comments drawer/composer) and T3B3 (link picker title/search/empty/
// footer) get their own modules per the per-surface decision.

export type MetaRecordLabelKey =
  // --- MetaRecordDrawer static ---
  | 'record.title'
  | 'record.previous' | 'record.next'
  | 'record.watch' | 'record.watching'
  | 'record.watchTitle' | 'record.unwatchTitle'
  | 'record.comments'
  | 'record.workflow' | 'record.workflowTitle'
  | 'record.rowFill'
  | 'record.permissions' | 'record.permissionsTitle'
  // --- Record locking (design #2278 follow-up) ---
  | 'record.locked' | 'record.lockedBy' | 'record.lockedAt'
  | 'record.lock' | 'record.unlock'
  // --- Duplicate / clone record (design 2026-06-16) ---
  | 'record.duplicate' | 'record.duplicateTitle'
  | 'record.delete' | 'record.close'
  | 'record.tabsAria'
  | 'record.details' | 'record.history'
  // --- W2 S5 (design-lock multitable-w2-unified-record-inspector-design-lock-20260714.md §2 附件面板
  //     row, §7 S5): the 4th inspector tab label (G-10 term 附件). ---
  | 'record.attachments'
  // --- Resizable panel (2026-09-05): drag-resize splitter + expand toggle on the panel's left edge. ---
  | 'record.resizeHandle' | 'record.expand' | 'record.collapse'
  | 'record.historyLoading' | 'record.historyUnavailable' | 'record.historyEmpty'
  | 'record.historyActionCreated' | 'record.historyActionDeleted' | 'record.historyActionUpdated'
  // --- Layer 1 record-level restore (Slice 3) ---
  | 'record.restore' | 'record.restoreTitle' | 'record.restoreConfirm'
  | 'record.restoreSuccess' | 'record.restoreNoop' | 'record.errorRestore'
  | 'record.restorePreviewTitle' | 'record.restorePreviewWillChange' | 'record.restorePreviewNoChanges'
  | 'record.restorePreviewConflict' | 'record.restorePreviewExecute' | 'record.restorePreviewCancel'
  | 'record.restorePreviewLoading' | 'record.restorePreviewSet' | 'record.restorePreviewUnset'
  // --- BS-4 scoped (multi-record) batch restore ---
  | 'record.batchRestoreTitle' | 'record.batchRestoreRevertOriginal' | 'record.batchRestoreAdvanced'
  | 'record.batchRestoreVersionLabel' | 'record.batchRestoreVersionHint' | 'record.batchRestoreSummaryRestorable' | 'record.batchRestoreSummarySkipped'
  | 'record.batchRestoreLoading' | 'record.batchRestoreNoneRestorable' | 'record.batchRestoreConfirm'
  | 'record.batchRestoreCancel' | 'record.batchRestoreDone' | 'record.batchRestoreResultTitle'
  | 'record.batchRestoreRestored'
  | 'record.batchReasonUnavailable' | 'record.batchReasonVersionUnavailable' | 'record.batchReasonUnsupported'
  | 'record.batchReasonSnapshotUnavailable' | 'record.batchReasonSchemaDrift' | 'record.batchReasonNoChange'
  | 'record.batchReasonDenied' | 'record.batchReasonConflict' | 'record.batchReasonForbidden' | 'record.batchReasonError'
  // --- Global History Center inline per-field diff (read-only detail expansion) ---
  | 'record.historyDiffMasked'
  // --- T9-R4 config-history view ---
  | 'record.configHistoryTitle' | 'record.configHistoryClose' | 'record.configHistoryFilterAll'
  | 'record.configHistoryEntityField' | 'record.configHistoryEntityView' | 'record.configHistoryEntityPermission'
  | 'record.configHistoryEntitySheetConfig' | 'record.configHistoryActionCreate' | 'record.configHistoryActionUpdate'
  | 'record.configHistoryActionDelete' | 'record.configHistoryEmpty' | 'record.configHistoryLoading' | 'record.configHistoryBy'
  | 'record.configHistoryDetailsUnavailable'
  // --- T9-W config-restore (revert a config change) ---
  | 'record.configRestoreAction' | 'record.configRestoreTitle' | 'record.configRestoreWillRevert'
  | 'record.configRestoreDrift' | 'record.configRestoreGated' | 'record.configRestoreConfirm'
  | 'record.configRestoreCancel' | 'record.configRestoreError'
  | 'record.configRestoreServerSummary' | 'record.configRestoreEntity' | 'record.configRestoreNote'
  | 'record.configRestoreIdCollision' | 'record.configRestoreIdCollisionBlocked' | 'record.configRestoreScope'
  | 'record.configRestoreDirection' | 'record.configRestoreBlocked'
  | 'record.configRestoreBoolYes' | 'record.configRestoreBoolNo'
  // FE-owned static fallback strings (the `error?.message ?? l(...)`
  // pattern from T3A2). Backend error.message remains raw when present.
  | 'record.errorHistoryLoad' | 'record.errorWatchLoad' | 'record.errorWatchUpdate'
  | 'record.noRecord'
  // --- AI shortcut field-header actions (A3-T3) ---
  | 'record.aiPreview' | 'record.aiRun'
  | 'record.aiPreviewTitle' | 'record.aiRunTitle'
  | 'record.aiPending'
  // --- MetaFormView static ---
  | 'form.loading' | 'form.readOnly'
  | 'form.discardConfirm'
  | 'form.save' | 'form.saving' | 'form.create' | 'form.reset'
  // --- Notification Center S1 (watcher inbox bell) ---
  | 'notification.bell' | 'notification.title' | 'notification.empty'
  | 'notification.markAllRead' | 'notification.loadError'
  | 'notification.eventRecordUpdated' | 'notification.eventCommentCreated'
  // B1-S1 D0-A: durable button-delivered notification (custom message render).
  | 'notification.eventNotificationSent'
  // --- MetaFormView multi-page nav chrome (A4) ---
  | 'form.previousPage' | 'form.nextPage'
  | 'form.unsupportedField' | 'form.unsupportedRequiredField'
  // --- T8-2 Reset UI T-source picker (R5b strict-zero closeout; W2 exact-anchor: manual/free-time keys
  //     retired — the picker only ever sources an exact Global History batch) ---
  | 'record.resetPickerHeading' | 'record.resetPickerHistoryLabel' | 'record.resetPickerHistoryPlaceholder'
  | 'record.resetPickerRefresh' | 'record.resetPickerHistoryLoading'
  | 'record.resetPickerHistoryEmpty' | 'record.resetPickerHistoryUnavailable'
  | 'record.resetPickerExactAnchorNote'
  | 'record.revertPickerHeading' | 'record.recoveryPickerHeading' | 'record.recoveryPickerExactAnchorNote'
  | 'record.resetPickerTargetPrefix' | 'record.resetPickerTargetSuffix' | 'record.resetPickerFromBatch'
  | 'record.resetPickerErrorLoad' | 'record.resetPickerSystemActor' | 'record.resetPickerDefaultAction'
  // --- T8-2 Reset UI confirm dialog (R5c strict-zero closeout, final microslice of this line) ---
  | 'record.resetConfirmDialogAria' | 'record.resetConfirmCancelAria' | 'record.resetConfirmLoading'
  | 'record.resetConfirmSubmitting' | 'record.resetConfirmNoChanges'
  | 'record.resetConfirmViewInTrash' | 'record.resetConfirmRetryPreview'
  | 'record.resetConfirmErrorDisabled' | 'record.resetConfirmErrorForbidden' | 'record.resetConfirmErrorBlocked'
  | 'record.resetConfirmErrorStale' | 'record.resetConfirmErrorTooLarge' | 'record.resetConfirmErrorTypeMismatch'
  | 'record.resetConfirmErrorGeneric'
  // --- W2 exact-anchor kernel refusal mapping (L6-b/L7/L8 reason vocabulary) ---
  | 'record.resetConfirmErrorAnchorInvalid' | 'record.resetConfirmErrorCheckpoint'
  | 'record.resetConfirmErrorTrustRequired' | 'record.resetConfirmErrorSchemaDrift'
  | 'record.resetConfirmErrorLinkIntegrity' | 'record.resetConfirmErrorValueInvalid'
  | 'record.resetConfirmErrorInboundUnprovable' | 'record.resetConfirmErrorRetentionConflict'
  | 'record.revertConfirmDialogAria' | 'record.revertConfirmErrorDisabled'
  | 'record.revertConfirmErrorForbidden' | 'record.revertConfirmErrorTooLarge'
  | 'record.revertConfirmErrorTrustRequired' | 'record.revertConfirmErrorGeneric'
  | 'record.revertConfirmInvalidPreview'
  | 'record.resetConfirmWarnResetWord' | 'record.resetConfirmWarnNotWord' | 'record.resetConfirmRevertWord'
  | 'record.resetConfirmWarnBeforeNot' | 'record.resetConfirmWarnInstead'
  | 'record.resetConfirmTypePrefix' | 'record.resetConfirmTypeSuffix' | 'record.resetConfirmTypeAria'
  // --- Record inspector v3 (design 2026-09-05, PR-A §1.2 header) ---
  | 'record.moreActions'
  // Row A copy-link icon: emit only in PR-A (§3 PR-A file line); the clipboard write + the
  // done/failed live-region text are PR-B1 (§3 PR-B1 WB line names the copy-link handler) — the
  // done/failed keys are declared here now (reserved) so B1 needs no new i18n PR.
  | 'record.copyLink' | 'record.copyLinkDone' | 'record.copyLinkFailed'
  | 'record.titleFieldAria'
  // --- Record inspector v3 (design 2026-09-05, PR-B1 §1.3 body): the details-tab hide-empty toggle's
  //     CONSTANT label (APG toggle button — `aria-pressed` carries the state; round 2 removed the
  //     round-1 `record.showEmpty` pressed copy) and the link-field "edit links" button copy shown
  //     beside the linked-record chips. The "hidden in this view" section heading is the
  //     count-interpolated `recordHiddenFieldsHeading` below; §1 has no heading (round 2 removed the
  //     round-1 `record.fieldsInView` key). ---
  | 'record.hideEmpty'
  | 'record.editLinks'
  // --- 派发任务 / dispatch a task from the record (R-45 step 1). `record.dispatchTask` is the kebab row
  //     (+ its own title key); every `dispatch.*` key belongs to MetaRecordTaskDispatchDialog.vue. No
  //     message names a person or echoes a record value. ---
  | 'record.dispatchTask' | 'record.dispatchTaskTitle'
  | 'dispatch.dialogTitle' | 'dispatch.close' | 'dispatch.cancel' | 'dispatch.done' | 'dispatch.submit' | 'dispatch.submitting'
  | 'dispatch.titleLabel' | 'dispatch.assigneesLabel' | 'dispatch.personFieldLabel' | 'dispatch.personFieldNone'
  | 'dispatch.assigneeInputLabel' | 'dispatch.assigneeInputPlaceholder' | 'dispatch.assigneeAdd' | 'dispatch.assigneeRemove'
  | 'dispatch.assigneeInactive' | 'dispatch.assigneesEmptyHint' | 'dispatch.completionModeLabel'
  | 'dispatch.dueDateLabel' | 'dispatch.dueTimeLabel' | 'dispatch.requiredMark' | 'dispatch.accessNote'
  | 'dispatch.titleRequired' | 'dispatch.invalidTitle' | 'dispatch.dueDateRequired' | 'dispatch.zoneUnavailable'
  | 'dispatch.invalidDate' | 'dispatch.assigneeInvalid' | 'dispatch.assigneeLimit'
  | 'dispatch.errorInactiveMember' | 'dispatch.errorAssigneeTaskAccess' | 'dispatch.errorOrgMissing' | 'dispatch.errorForbidden'
  | 'dispatch.errorTasksUnavailable'
  | 'dispatch.success' | 'dispatch.openTask'
  | 'dispatch.pendingElsewhere' | 'dispatch.inactiveSkipped'
  // Package 2: the create's retry key and the source link. Each sentence says only what the browser
  // knows: a 4xx means THIS request created nothing; no readable answer means the outcome is unknown.
  | 'dispatch.outcomeUnknown' | 'dispatch.keyNotSaved' | 'dispatch.errorRejected' | 'dispatch.errorSourceNotReadable'
  | 'dispatch.errorNotSent' | 'dispatch.earlierUnresolved' | 'dispatch.earlierNoTask' | 'dispatch.earlierCreated'
  | 'dispatch.reusedHeading' | 'dispatch.reusedNote' | 'dispatch.reusedNotOpenable' | 'dispatch.existingReadFailed'
  | 'dispatch.sourceNotLinked' | 'dispatch.retry' | 'dispatch.another' | 'dispatch.existingHeading'
  | 'dispatch.pickPeople' | 'dispatch.assigneeNoAccess'
  | 'dispatch.identityChanged' | 'dispatch.identityUnavailable'
  // --- 记录级送审 / record-level approval submit (多维表 × 审批 阶段二, design
  //     multitable-approval-phase2-record-submit-design-20260915.md §5). `record.submitApproval` is the
  //     kebab row (+ its own title key, button-suffix pattern above); every `approval.*` key belongs to
  //     MetaRecordApprovalSubmitDialog.vue or MetaRecordApprovalPanel.vue. Counts/identifiers are
  //     interpolated by the helpers at the foot of this file, never concatenated in a template. ---
  | 'record.submitApproval' | 'record.submitApprovalTitle'
  | 'approval.dialogTitle' | 'approval.close' | 'approval.cancel' | 'approval.submit' | 'approval.submitting'
  | 'approval.template' | 'approval.templatePlaceholder' | 'approval.templatesLoading'
  | 'approval.templatesUnavailable' | 'approval.formLoading' | 'approval.formLoadFailed'
  | 'approval.unsupportedField' | 'approval.requiredMissing' | 'approval.requiredMark'
  | 'approval.inFlight' | 'approval.viewInstance' | 'approval.submitFailed'
  | 'approval.panelTitle' | 'approval.panelExpand' | 'approval.panelCollapse'
  | 'approval.panelLoading' | 'approval.panelError' | 'approval.panelEmpty'
  | 'approval.requestNo' | 'approval.submittedBy' | 'approval.submittedAt' | 'approval.unknownActor'
  // --- 评审第二轮补齐 / round-2 gaps. The route's refusals are fixed ENGLISH strings and its
  //     submission statuses include two values the shared approvalInstance status table does not
  //     know ('creating'/'failed'), so both were reaching a zh UI as raw English. These keys are the
  //     localization layer for exactly those two gaps, plus the two "what you see may not be what
  //     the server uses" notices (truncated roster / unpublished template draft). ---
  | 'approval.statusCreating' | 'approval.statusFailed' | 'approval.failureReason'
  | 'approval.errorPermissionDenied' | 'approval.errorTemplateForbidden'
  | 'approval.errorTemplateNotPublished' | 'approval.errorRecordNotFound'
  | 'approval.errorCreateFailed' | 'approval.errorValidation'
  | 'approval.errorOrgUnresolved'
  | 'approval.errorRequesterChoiceRequired' | 'approval.openApprovalCenter'
  | 'approval.templateDraftPending'
  // --- 2a 后续前端 / list page follow-up (backend PR #5763: the list route now answers
  //     `{ submissions, hasMore }` and stamps `RECORD_APPROVAL_NOTIFICATION_FAILED` on a row whose
  //     terminal write is CORRECT but whose requester bell was never written). The panel shows at most
  //     one page, so `hasMore` needs copy that says so, and the row marker needs a label for that code
  //     — an unlabelled code renders NOTHING (see recordApprovalErrorLabel), i.e. a silent miss. ---
  | 'approval.errorNotificationFailed' | 'approval.errorNotificationFailedTerminal'
  // --- 审批进度卡片 / record-drawer approval PROGRESS card. The panel already lists a record's
  //     submissions; the progress card is the collapsed, approvals:read-gated read of the approval
  //     INSTANCE behind one of them (步骤 / 当前待处理人 / 历史). Every string here is either chrome or a
  //     values-free degradation notice — the card renders identifiers, the display names the approval
  //     centre already shows, a step COUNT and a localized action verb, never a form value. ---
  | 'approval.progressExpand' | 'approval.progressCollapse' | 'approval.progressLoading'
  | 'approval.progressApprovers' | 'approval.progressHistory' | 'approval.progressHistoryEmpty'
  | 'approval.progressForbidden' | 'approval.progressNotParticipant' | 'approval.progressFailed'
  | 'approval.progressMismatch'
  | 'approval.progressRetry' | 'approval.completedAt'
  // --- 关联任务 / the record's linked tasks (package 2). Every `recordTasks.*` key belongs to
  //     MetaRecordTasksPanel.vue. The panel lists only tasks the viewer can open: no sentence here
  //     names a person, echoes a record value or counts tasks the viewer cannot open. ---
  | 'recordTasks.panelTitle' | 'recordTasks.panelExpand' | 'recordTasks.panelCollapse'
  | 'recordTasks.panelLoading' | 'recordTasks.panelEmpty' | 'recordTasks.panelError' | 'recordTasks.panelRetry'
  | 'recordTasks.panelForbidden' | 'recordTasks.panelUnavailable'
  | 'recordTasks.statusOpen' | 'recordTasks.statusDone' | 'recordTasks.due' | 'recordTasks.untitled'

const META_RECORD_LABELS: Record<MetaRecordLabelKey, { en: string; zh: string }> = {
  'notification.bell': { en: 'Notifications', zh: '通知' },
  'notification.title': { en: 'Notifications', zh: '通知' },
  'notification.empty': { en: 'No notifications', zh: '暂无通知' },
  'notification.markAllRead': { en: 'Mark all read', zh: '全部标为已读' },
  'notification.loadError': { en: 'Failed to load notifications', zh: '加载通知失败' },
  'notification.eventRecordUpdated': { en: 'Record updated', zh: '记录有更新' },
  'notification.eventCommentCreated': { en: 'New comment', zh: '新增评论' },
  'notification.eventNotificationSent': { en: 'Notification', zh: '通知' },
  'record.title': { en: 'Record Detail', zh: '记录详情' },
  'record.previous': { en: 'Previous record', zh: '上一条记录' },
  'record.next': { en: 'Next record', zh: '下一条记录' },
  'record.watch': { en: 'Watch', zh: '关注' },
  'record.watching': { en: 'Watching', zh: '已关注' },
  'record.watchTitle': { en: 'Watch this record', zh: '关注此记录' },
  'record.unwatchTitle': { en: 'Unwatch this record', zh: '取消关注此记录' },
  'record.comments': { en: 'Comments', zh: '评论' },
  'record.workflow': { en: 'Workflow', zh: '工作流' },
  'record.rowFill': { zh: '从外部填入', en: 'Fill from external source' },
  'record.workflowTitle': { en: 'Open workflow designer', zh: '打开工作流设计器' },
  'record.permissions': { en: 'Permissions', zh: '权限' },
  'record.permissionsTitle': { en: 'Record Permissions', zh: '记录权限' },
  'record.locked': { en: 'This record is locked', zh: '该记录已锁定' },
  'record.lockedBy': { en: 'Locked by', zh: '锁定人' },
  'record.lockedAt': { en: 'Locked at', zh: '锁定时间' },
  'record.lock': { en: 'Lock', zh: '锁定' },
  'record.unlock': { en: 'Unlock', zh: '解锁' },
  'record.duplicate': { en: 'Duplicate', zh: '复制' },
  'record.duplicateTitle': { en: 'Duplicate this record', zh: '复制此记录' },
  'record.delete': { en: 'Delete', zh: '删除' },
  'record.close': { en: 'Close record drawer', zh: '关闭记录抽屉' },
  'record.tabsAria': { en: 'Record drawer sections', zh: '记录抽屉分区' },
  'record.details': { en: 'Details', zh: '详情' },
  'record.history': { en: 'History', zh: '历史' },
  'record.attachments': { en: 'Attachments', zh: '附件' },
  'record.resizeHandle': { en: 'Resize record panel', zh: '调整记录面板宽度' },
  'record.expand': { en: 'Expand panel', zh: '展开面板' },
  'record.collapse': { en: 'Collapse panel', zh: '收起面板' },
  'record.historyLoading': { en: 'Loading history...', zh: '正在加载历史...' },
  'record.historyUnavailable': { en: 'History unavailable for this record.', zh: '此记录的历史不可用。' },
  'record.historyEmpty': { en: 'No history yet.', zh: '暂无历史。' },
  'record.historyActionCreated': { en: 'Created', zh: '已创建' },
  'record.historyActionDeleted': { en: 'Deleted', zh: '已删除' },
  'record.historyActionUpdated': { en: 'Updated', zh: '已更新' },
  'record.restore': { en: 'Restore', zh: '恢复' },
  'record.restoreTitle': { en: 'Restore the record to this version', zh: '将记录恢复到此版本' },
  'record.restoreConfirm': { en: 'Restore this record to the selected version? This creates a new version; it does not erase history.', zh: '将记录恢复到所选版本？这会生成一条新版本，不会抹除历史。' },
  'record.restoreSuccess': { en: 'Restored', zh: '已恢复' },
  'record.restoreNoop': { en: 'Already at this version', zh: '已是该版本' },
  'record.restorePreviewTitle': { en: 'Review restore', zh: '确认恢复' },
  'record.restorePreviewWillChange': { en: 'These fields will change:', zh: '以下字段将被修改：' },
  'record.restorePreviewNoChanges': { en: 'Nothing would change — the record already matches this version.', zh: '没有变化 — 记录已与该版本一致。' },
  'record.restorePreviewConflict': { en: 'Cannot restore: the schema changed since this version (a field no longer exists). Restore is blocked to avoid a partial result.', zh: '无法恢复：该版本之后数据表结构已变化（某字段已不存在）。为避免部分恢复，已阻止。' },
  'record.restorePreviewExecute': { en: 'Restore', zh: '恢复' },
  'record.restorePreviewCancel': { en: 'Cancel', zh: '取消' },
  'record.restorePreviewLoading': { en: 'Loading preview…', zh: '正在加载预览…' },
  'record.restorePreviewSet': { en: 'set', zh: '设为' },
  'record.restorePreviewUnset': { en: 'clear', zh: '清空' },
  // Global History Center inline diff: a changed field whose value is hidden on BOTH sides (LOCK-3
  // field-level permission mask) — reused for both the before and after slot of a masked row. Distinct
  // from a legitimate set/clear (record.restorePreviewSet / record.restorePreviewUnset, reused below),
  // which are one-sided absences the FE can tell apart from a mask (see changeFieldDiffs in
  // HistoryCenterModal.vue).
  'record.historyDiffMasked': { en: 'Masked', zh: '已脱敏' },
  // BS-4 batch restore
  'record.batchRestoreTitle': { en: 'Batch restore', zh: '批量恢复' },
  'record.batchRestoreRevertOriginal': { en: 'Revert selected records to their original version', zh: '将所选记录恢复到初始版本' },
  'record.batchRestoreAdvanced': { en: 'Advanced', zh: '高级' },
  'record.batchRestoreVersionLabel': { en: 'Restore to version', zh: '恢复到版本' },
  'record.batchRestoreVersionHint': { en: 'Each record is restored to its own version of that number; records without it are skipped.', zh: '每条记录恢复到它自己的该版本号；没有该版本的记录会被跳过。' },
  'record.batchRestoreSummaryRestorable': { en: 'will be restored', zh: '将被恢复' },
  'record.batchRestoreSummarySkipped': { en: 'skipped', zh: '跳过' },
  'record.batchRestoreLoading': { en: 'Previewing…', zh: '预览中…' },
  'record.batchRestoreNoneRestorable': { en: 'No selected records can be restored to this version', zh: '没有所选记录可恢复到该版本' },
  'record.batchRestoreConfirm': { en: 'Restore', zh: '恢复' },
  'record.batchRestoreCancel': { en: 'Cancel', zh: '取消' },
  'record.batchRestoreDone': { en: 'Done', zh: '完成' },
  'record.batchRestoreResultTitle': { en: 'Restore results', zh: '恢复结果' },
  'record.batchRestoreRestored': { en: 'Restored', zh: '已恢复' },
  'record.batchReasonUnavailable': { en: 'Unavailable', zh: '不可用' },
  'record.batchReasonVersionUnavailable': { en: 'No such version', zh: '无该版本' },
  'record.batchReasonUnsupported': { en: 'Not supported', zh: '不支持' },
  'record.batchReasonSnapshotUnavailable': { en: 'No snapshot', zh: '无快照' },
  'record.batchReasonSchemaDrift': { en: 'Schema changed', zh: '结构已变' },
  'record.batchReasonNoChange': { en: 'No change', zh: '无变化' },
  'record.batchReasonDenied': { en: 'Not permitted', zh: '无权限' },
  'record.batchReasonConflict': { en: 'Version conflict', zh: '版本冲突' },
  'record.batchReasonForbidden': { en: 'Field write-denied', zh: '字段不可写' },
  'record.batchReasonError': { en: 'Error', zh: '错误' },
  'record.configHistoryTitle': { en: 'Config history', zh: '配置历史' },
  'record.configHistoryClose': { en: 'Close', zh: '关闭' },
  'record.configHistoryFilterAll': { en: 'All', zh: '全部' },
  'record.configHistoryEntityField': { en: 'Field', zh: '字段' },
  'record.configHistoryEntityView': { en: 'View', zh: '视图' },
  'record.configHistoryEntityPermission': { en: 'Permission', zh: '权限' },
  'record.configHistoryEntitySheetConfig': { en: 'Table settings', zh: '表级设置' },
  'record.configHistoryDetailsUnavailable': { en: 'Configuration details are unavailable for this entry.', zh: '此条历史未保存可显示的配置详情。' },
  'record.configHistoryActionCreate': { en: 'Created', zh: '新建' },
  'record.configHistoryActionUpdate': { en: 'Updated', zh: '更新' },
  'record.configHistoryActionDelete': { en: 'Deleted', zh: '删除' },
  'record.configHistoryEmpty': { en: 'No config changes', zh: '暂无配置变更' },
  'record.configHistoryLoading': { en: 'Loading…', zh: '加载中…' },
  'record.configHistoryBy': { en: 'by', zh: '操作人' },
  'record.configRestoreAction': { en: 'Revert', zh: '撤销' },
  'record.configRestoreTitle': { en: 'Revert this change', zh: '撤销此变更' },
  'record.configRestoreWillRevert': { en: 'This will revert:', zh: '将撤销为：' },
  'record.configRestoreDrift': { en: 'The config changed since this revision — re-preview before reverting.', zh: '此后配置已变更 — 请重新预览后再撤销。' },
  'record.configRestoreGated': { en: "This change can't be reverted in this version.", zh: '此变更暂不支持撤销。' },
  'record.configRestoreConfirm': { en: 'Revert', zh: '确认撤销' },
  'record.configRestoreCancel': { en: 'Cancel', zh: '取消' },
  'record.configRestoreError': { en: 'Revert failed', zh: '撤销失败' },
  'record.configRestoreServerSummary': { en: 'Server preview:', zh: '服务端预览：' },
  'record.configRestoreEntity': { en: 'Entity', zh: '对象' },
  'record.configRestoreNote': { en: 'Note', zh: '说明' },
  'record.configRestoreIdCollision': { en: 'ID collision', zh: 'ID 冲突' },
  'record.configRestoreIdCollisionBlocked': { en: 'An entity with this id already exists. Re-preview after resolving the collision.', zh: '已有对象占用此 ID。请处理冲突后重新预览。' },
  'record.configRestoreScope': { en: 'Scope', zh: '范围' },
  'record.configRestoreDirection': { en: 'Direction', zh: '方向' },
  'record.configRestoreBlocked': { en: 'This preview is not executable.', zh: '此预览不可执行。' },
  'record.configRestoreBoolYes': { en: 'yes', zh: '是' },
  'record.configRestoreBoolNo': { en: 'no', zh: '否' },
  'record.errorRestore': { en: 'Restore failed', zh: '恢复失败' },
  'record.errorHistoryLoad': { en: 'Failed to load history', zh: '加载历史失败' },
  'record.errorWatchLoad': { en: 'Failed to load watch status', zh: '加载关注状态失败' },
  'record.errorWatchUpdate': { en: 'Failed to update watch status', zh: '更新关注状态失败' },
  'record.noRecord': { en: 'No record selected', zh: '未选择记录' },
  // A3: AI shortcut actions. Preview is gated on field readability (a visible
  // drawer field IS readable); run is additionally gated on canEditField —
  // mirroring the backend preview/run gates.
  'record.aiPreview': { en: 'AI preview', zh: 'AI 预览' },
  'record.aiRun': { en: 'AI run', zh: 'AI 运行' },
  'record.aiPreviewTitle': { en: 'Preview the AI output (real call, consumes quota)', zh: '预览 AI 输出（真实调用，消耗配额）' },
  'record.aiRunTitle': { en: 'Run AI and write the output into this field', zh: '运行 AI 并将结果写入此字段' },
  'record.aiPending': { en: 'AI request in progress...', zh: 'AI 请求处理中...' },

  'form.loading': { en: 'Loading...', zh: '正在加载...' },
  'form.readOnly': { en: 'This form is read-only', zh: '此表单为只读' },
  'form.discardConfirm': { en: 'Discard unsaved changes?', zh: '放弃未保存的更改吗？' },
  'form.save': { en: 'Save', zh: '保存' },
  'form.saving': { en: 'Saving...', zh: '正在保存...' },
  'form.create': { en: 'Create', zh: '创建' },
  'form.reset': { en: 'Reset', zh: '重置' },
  'form.previousPage': { en: 'Previous', zh: '上一页' },
  'form.nextPage': { en: 'Next', zh: '下一页' },
  'form.unsupportedField': { en: 'This field cannot be filled in here.', zh: '此表单暂不支持填写这一项。' },
  'form.unsupportedRequiredField': { en: 'This required field cannot be filled in here. Please contact whoever sent you the form.', zh: '这一项必填，但此表单暂不支持填写，请联系发送表单的人。' },

  // Exact-anchor recovery picker. Reset and Revert are separately capability-gated and remain dormant by default.
  'record.resetPickerHeading': { en: 'Reset this sheet to a Global History point', zh: '将此数据表重置到某个全局历史点' },
  'record.resetPickerHistoryLabel': { en: 'History point', zh: '历史点' },
  'record.resetPickerHistoryPlaceholder': { en: 'Select a recent history batch', zh: '选择一个最近的历史批次' },
  'record.resetPickerRefresh': { en: 'Refresh', zh: '刷新' },
  'record.resetPickerHistoryLoading': { en: 'Loading history points...', zh: '正在加载历史点...' },
  'record.resetPickerHistoryEmpty': { en: 'No recent history batches found.', zh: '未找到最近的历史批次。' },
  'record.resetPickerHistoryUnavailable': { en: 'History points unavailable.', zh: '历史点不可用。' },
  'record.resetPickerExactAnchorNote': {
    en: 'Reset uses an exact, audited point from Global History only — free time entry is not supported.',
    zh: '重置仅使用来自全局历史的精确、可审计的时间点——不支持自由输入时间。',
  },
  'record.resetPickerTargetPrefix': { en: 'Target:', zh: '目标：' },
  'record.resetPickerTargetSuffix': { en: '(your local time)', zh: '（你的本地时间）' },
  'record.resetPickerFromBatch': { en: 'from history batch', zh: '来自历史批次' },
  'record.resetPickerErrorLoad': { en: 'Failed to load history points', zh: '加载历史点失败' },
  'record.resetPickerSystemActor': { en: 'System', zh: '系统' },
  'record.resetPickerDefaultAction': { en: 'update', zh: '更新' },
  'record.revertPickerHeading': { en: 'Revert this sheet to a Global History point', zh: '将此数据表回退到某个全局历史点' },
  'record.recoveryPickerHeading': { en: 'Recover this sheet from Global History', zh: '从全局历史恢复此数据表' },
  'record.recoveryPickerExactAnchorNote': {
    en: 'Recovery uses an exact, audited point from Global History only — free time entry is not supported.',
    zh: '恢复仅使用来自全局历史的精确、可审计时间点——不支持自由输入时间。',
  },

  // Exact-anchor recovery confirmation. Static labels live here; asOf/count-interpolated strings use the
  // helpers below so Reset and Revert can keep their distinct semantics.
  'record.resetConfirmDialogAria': { en: 'Reset sheet to a point in time', zh: '将数据表重置到某个时间点' },
  'record.resetConfirmCancelAria': { en: 'Cancel', zh: '取消' },
  'record.resetConfirmLoading': { en: 'Loading preview…', zh: '正在加载预览…' },
  'record.resetConfirmSubmitting': { en: 'Applying the recovery…', zh: '正在执行恢复…' },
  'record.resetConfirmNoChanges': { en: 'This history point already matches the current sheet.', zh: '当前数据表已与该历史点一致。' },
  'record.resetConfirmViewInTrash': { en: 'View in Trash', zh: '在回收站中查看' },
  'record.resetConfirmRetryPreview': { en: 'Preview again', zh: '重新预览' },
  'record.resetConfirmErrorDisabled': { en: 'Reset is not enabled here.', zh: '此处未启用重置。' },
  'record.resetConfirmErrorForbidden': { en: 'You do not have permission to reset this sheet.', zh: '你没有权限重置此数据表。' },
  'record.resetConfirmErrorBlocked': { en: 'A target record is locked or denied — nothing was changed.', zh: '某条目标记录被锁定或拒绝 — 未做任何更改。' },
  'record.resetConfirmErrorStale': { en: 'The sheet changed since the preview — please re-preview and try again.', zh: '数据表在预览之后已发生变化 — 请重新预览后再试。' },
  'record.resetConfirmErrorTooLarge': { en: 'This sheet has too many records for a one-shot reset.', zh: '此数据表记录过多，无法一次性重置。' },
  // The 400 (type-mismatch) response fires when the operator's typed confirm text didn't match the server's
  // expected literal. `reset` is the same server-authoritative token as the type-to-confirm input below — kept
  // untranslated in both locales.
  'record.resetConfirmErrorTypeMismatch': { en: 'Type "reset" to confirm.', zh: '请输入 "reset" 以确认。' },
  'record.resetConfirmErrorGeneric': { en: 'Reset could not be completed. Please re-preview and try again.', zh: '重置未能完成。请重新预览后再试。' },
  'record.resetConfirmErrorAnchorInvalid': {
    en: "This isn't a valid exact history point. Refresh and choose a batch from the list.",
    zh: '这不是一个有效的精确历史点。请刷新并从列表中重新选择一个批次。',
  },
  'record.resetConfirmErrorCheckpoint': {
    en: 'No trusted history checkpoint covers this point any more — choose a more recent one.',
    zh: '没有可信的历史检查点覆盖该时间点了——请选择一个更近的时间点。',
  },
  'record.resetConfirmErrorTrustRequired': {
    en: "Reset is unavailable — this sheet's history trust could not be verified.",
    zh: '重置不可用——无法验证此数据表的历史可信度。',
  },
  'record.resetConfirmErrorSchemaDrift': {
    en: 'The schema changed since this point — re-preview or choose a different point.',
    zh: '自该时间点以来结构已发生变化——请重新预览或选择其他时间点。',
  },
  'record.resetConfirmErrorLinkIntegrity': {
    en: 'A related link target is missing or invalid — nothing was changed.',
    zh: '相关联的链接目标缺失或无效——未做任何更改。',
  },
  'record.resetConfirmErrorValueInvalid': {
    en: 'A target value is no longer valid for the current schema — nothing was changed.',
    zh: '某个目标值对当前结构已不再有效——未做任何更改。',
  },
  'record.resetConfirmErrorInboundUnprovable': {
    en: "This reset can't restore deleted records safely — nothing was changed.",
    zh: '此次重置无法安全地恢复已删除的记录——未做任何更改。',
  },
  'record.resetConfirmErrorRetentionConflict': {
    en: 'Reset is unavailable while revision retention is running. Try again after retention is disabled.',
    zh: '修订保留任务运行期间无法执行重置。请在停用保留任务后重试。',
  },
  'record.revertConfirmDialogAria': { en: 'Revert sheet to a history point', zh: '将数据表回退到某个历史点' },
  'record.revertConfirmErrorDisabled': { en: 'Revert is not enabled here.', zh: '此处未启用回退。' },
  'record.revertConfirmErrorForbidden': { en: 'You do not have permission to revert this sheet.', zh: '你没有权限回退此数据表。' },
  'record.revertConfirmErrorTooLarge': { en: 'This sheet has too many records for a one-shot revert.', zh: '此数据表记录过多，无法一次性回退。' },
  'record.revertConfirmErrorTrustRequired': { en: "Revert is unavailable — this sheet's history trust could not be verified.", zh: '回退不可用——无法验证此数据表的历史可信度。' },
  'record.revertConfirmErrorGeneric': { en: 'Revert could not be completed. Please re-preview and try again.', zh: '回退未能完成。请重新预览后再试。' },
  'record.revertConfirmInvalidPreview': { en: 'This Revert preview contains a destructive delete set and was refused. Refresh and preview again.', zh: '此次回退预览包含破坏性删除集合，已被拒绝。请刷新后重新预览。' },
  // The three inline-bold words in the destructive warning paragraph. Word-for-word bold placement doesn't
  // map 1:1 to Chinese, so the zh values are chosen so the concatenated sentence (built from these plus the
  // resetConfirmWarn* helpers below, in the same fixed template slots) still reads naturally.
  'record.resetConfirmWarnResetWord': { en: 'Reset', zh: '重置' },
  'record.resetConfirmWarnNotWord': { en: 'not', zh: '并不是' },
  'record.resetConfirmRevertWord': { en: 'Revert', zh: '回退' },
  'record.resetConfirmWarnBeforeNot': { en: '— recoverable from Trash, but this is', zh: '——可从回收站中恢复，但这' },
  'record.resetConfirmWarnInstead': { en: 'instead — it changes nothing destructively.', zh: '代替 — 它不会进行任何破坏性更改。' },
  'record.resetConfirmTypePrefix': { en: 'Type', zh: '输入' },
  'record.resetConfirmTypeSuffix': { en: 'to confirm:', zh: '以确认：' },
  'record.resetConfirmTypeAria': { en: 'type reset to confirm', zh: '输入 reset 以确认' },
  'record.moreActions': { en: 'More actions', zh: '更多操作' },
  'record.copyLink': { en: 'Copy link', zh: '复制链接' },
  'record.copyLinkDone': { en: 'Link copied', zh: '链接已复制' },
  'record.copyLinkFailed': { en: 'Could not copy link', zh: '链接复制失败' },
  'record.titleFieldAria': { en: 'Record title', zh: '记录标题' },
  'record.hideEmpty': { en: 'Hide empty fields', zh: '隐藏空字段' },
  'record.editLinks': { en: 'Edit links', zh: '编辑关联' },
  // 派发任务 (R-45 step 1): kebab row + dispatch dialog. zh/en both explicit.
  'record.dispatchTask': { en: 'Dispatch task', zh: '派发任务' },
  'record.dispatchTaskTitle': { en: 'Create a task from this record', zh: '从此记录创建任务' },
  'dispatch.dialogTitle': { en: 'Dispatch task', zh: '派发任务' },
  'dispatch.close': { en: 'Close dispatch dialog', zh: '关闭派发任务对话框' },
  'dispatch.cancel': { en: 'Cancel', zh: '取消' },
  'dispatch.done': { en: 'Done', zh: '完成' },
  'dispatch.submit': { en: 'Dispatch', zh: '派发' },
  'dispatch.submitting': { en: 'Dispatching…', zh: '派发中…' },
  'dispatch.titleLabel': { en: 'Title', zh: '标题' },
  'dispatch.assigneesLabel': { en: 'Assignees', zh: '负责人' },
  'dispatch.personFieldLabel': { en: 'Fill from person field', zh: '从人员字段带入' },
  'dispatch.personFieldNone': { en: 'Do not fill', zh: '不带入' },
  'dispatch.assigneeInputLabel': { en: 'Add by user ID', zh: '按用户 ID 添加' },
  'dispatch.assigneeInputPlaceholder': { en: 'User ID, press Enter to add', zh: '输入用户 ID，回车添加' },
  'dispatch.assigneeAdd': { en: 'Add', zh: '添加' },
  'dispatch.assigneeRemove': { en: 'Remove assignee', zh: '移除负责人' },
  'dispatch.assigneeInactive': { en: 'deactivated', zh: '已停用' },
  'dispatch.assigneesEmptyHint': { en: 'With no assignee, you are the assignee.', zh: '未指定负责人时，由你本人负责。' },
  'dispatch.completionModeLabel': { en: 'Completion', zh: '完成方式' },
  'dispatch.dueDateLabel': { en: 'Due date', zh: '截止日期' },
  'dispatch.dueTimeLabel': { en: 'Due time (optional)', zh: '截止时间（可选）' },
  'dispatch.requiredMark': { en: 'required', zh: '必填' },
  // True whether or not task notifications are switched on where this runs: it promises neither.
  'dispatch.accessNote': { en: 'Whether assignees are notified depends on the notification settings. Every assignee needs task access; the task cannot be dispatched to someone without it.', zh: '是否通知负责人取决于系统的通知设置；负责人需要已开通任务功能，未开通的负责人无法被派发。' },
  'dispatch.titleRequired': { en: 'Enter a title', zh: '请填写标题' },
  'dispatch.invalidTitle': { en: 'The title contains characters that cannot be saved', zh: '标题包含无法保存的字符' },
  'dispatch.dueDateRequired': { en: 'Choose a due date', zh: '请选择截止日期' },
  'dispatch.zoneUnavailable': { en: 'The browser time zone could not be read, so a due date cannot be set here. Create the task from the task page instead.', zh: '无法读取浏览器时区，此处无法设置截止日期，请到任务页面创建。' },
  'dispatch.invalidDate': { en: 'The due date or time is not valid', zh: '截止日期或时间格式不正确' },
  'dispatch.assigneeInvalid': { en: 'The user ID is not valid', zh: '用户 ID 格式不正确' },
  'dispatch.assigneeLimit': { en: 'At most 50 assignees', zh: '负责人最多 50 人' },
  'dispatch.errorInactiveMember': { en: 'At least one assignee is not an active member of the current organization. Check the assignees and try again.', zh: '有负责人不是当前组织的有效成员，请检查负责人后重试。' },
  'dispatch.errorAssigneeTaskAccess': { en: "At least one assignee can't use tasks yet. Ask an administrator to give them task access.", zh: '有负责人还不能使用任务功能，请管理员先为其开通任务权限。' },
  'dispatch.errorOrgMissing': { en: 'Choose an organization first, then dispatch the task.', zh: '请先选择组织，再派发任务。' },
  'dispatch.errorForbidden': { en: 'You do not have permission to create tasks.', zh: '你没有创建任务的权限。' },
  'dispatch.errorTasksUnavailable': { en: 'Tasks are not enabled.', zh: '任务功能未开启。' },
  'dispatch.success': { en: 'Task created.', zh: '任务已创建。' },
  'dispatch.openTask': { en: 'Open task', zh: '打开任务' },
  'dispatch.pendingElsewhere': { en: 'A task from this record is still being dispatched. Wait for the result.', zh: '此记录的任务仍在派发中，请等待结果。' },
  'dispatch.inactiveSkipped': { en: 'Deactivated people in the person field were not filled in.', zh: '人员字段中已停用的人员未带入。' },
  // Package 2. EN uses ASCII punctuation only (the parity cell treats fullwidth forms as CJK).
  'dispatch.outcomeUnknown': { en: 'No result was received for this dispatch: the task may or may not have been created. Retry resubmits the same entries; you can also check the task page first.', zh: '没有收到这次派发的结果：任务可能已创建，也可能没有。点「重试」会按原内容再提交一次；也可以先到任务页查看。' },
  'dispatch.keyNotSaved': { en: 'This page could not remember this dispatch. If you dispatch again after reloading the page, a duplicate may be created; check the task page first.', zh: '本页无法记住这次派发。如果刷新页面后再派发，可能会重复创建，请先到任务页确认。' },
  'dispatch.errorRejected': { en: 'This dispatch was not accepted and created no task. Check the entries and try again; if it still does not go through, reload the page.', zh: '这次派发未被接受，没有创建任务。请检查填写内容后再试；如果仍然不行，请刷新页面。' },
  // One code covers the record, its view, its sheet and the signed-in user: it says only that the record
  // could not be confirmed as the source, not why.
  'dispatch.errorSourceNotReadable': { en: 'Nothing was dispatched this time: this record could not be confirmed as the task source. Make sure you can still open the record, then try again.', zh: '这次没有派发：无法确认这条记录可以作为任务来源。请确认你仍能打开这条记录，再试一次。' },
  'dispatch.errorNotSent': { en: 'Nothing was dispatched: the browser could not generate a dispatch identifier. Reload the page and try again, or create the task from the task page.', zh: '这次没有派发：浏览器无法生成派发标识。请刷新页面重试，或到任务页创建。' },
  'dispatch.earlierUnresolved': { en: 'An earlier dispatch received no result, so it is not known whether it created a task. Check the task page before dispatching again.', zh: '此前有一次派发没有收到结果，无法确认它是否已创建任务。请到任务页查看后再决定是否重新派发。' },
  'dispatch.earlierNoTask': { en: 'An earlier dispatch received no result and left no task that you can open. You can dispatch again.', zh: '此前有一次派发没有收到结果，它没有留下你可以打开的任务，可以重新派发。' },
  'dispatch.earlierCreated': { en: 'The earlier dispatch did create this task.', zh: '此前那次派发已创建了这个任务。' },
  'dispatch.reusedHeading': { en: 'The task was already created.', zh: '任务此前已创建。' },
  'dispatch.reusedNote': { en: 'This is the task created by the earlier dispatch; this submission created nothing new and changed nothing on it. To create another task with new entries, choose Dispatch another.', zh: '这是此前那次派发创建的任务；这次提交没有另建任务，也没有改动它。如需按新内容另建一项，请点「再派一项」。' },
  'dispatch.reusedNotOpenable': { en: 'The task created by the earlier dispatch cannot be opened now (it may have been deleted). To dispatch again, choose Dispatch another.', zh: '此前那次派发创建的任务现在无法打开（可能已被删除）。如需重新派发，请点「再派一项」。' },
  'dispatch.existingReadFailed': { en: 'The tasks already dispatched from this record could not be read. If you dispatched from this record before, dispatching now may create another one.', zh: '无法读取这条记录已派发的任务。如果你之前从这条记录派发过，现在派发可能会再建一项。' },
  'dispatch.sourceNotLinked': { en: 'The task was created, but the source record could not be linked. You can note the source record in the task description.', zh: '任务已创建，但未能关联来源记录，可在任务描述里手动写明来源记录。' },
  'dispatch.retry': { en: 'Retry', zh: '重试' },
  'dispatch.another': { en: 'Dispatch another', zh: '再派一项' },
  'dispatch.existingHeading': { en: 'Dispatched from this record', zh: '已从此记录派发' },
  'dispatch.pickPeople': { en: 'Choose people', zh: '选择人员' },
  'dispatch.assigneeNoAccess': { en: "can't use tasks yet", zh: '还不能使用任务' },
  // True in every case that latches the refusal (another account, the same account after a sign-out
  // or an expired session, an org switch, a change while a create is out or after it landed): it
  // says only that dispatching is off on this page and the form was cleared, claims neither that the
  // account changed nor anything about any particular dispatch, and names no task.
  'dispatch.identityChanged': {
    en: 'Your sign-in or organization changed after this page was opened (for example, you signed out, signed in again or switched account in another tab, your session expired, or you switched organization here or in another tab). For safety, dispatching is turned off on this page and anything entered in the form was cleared. Reload the page to dispatch again.',
    zh: '本页打开后，登录状态或所在组织有过变化（例如在其他标签页退出、重新登录或切换了账号，登录已过期，或在本页或其他标签页切换了组织）。为安全起见，本页已停用派发任务，表单内容已清空。请刷新页面后再派发。',
  },
  'dispatch.identityUnavailable': { en: 'The signed-in account could not be confirmed. Sign in again, then reload the page to dispatch a task.', zh: '无法确认当前登录账号。请重新登录并刷新页面后再派发任务。' },
  // 记录级送审 (design §5): kebab row + submit dialog + drawer panel. zh/en both explicit, same
  // convention as every other block in this table.
  'record.submitApproval': { en: 'Submit for approval', zh: '送审' },
  'record.submitApprovalTitle': { en: 'Submit this record for approval', zh: '将此记录提交审批' },
  'approval.dialogTitle': { en: 'Submit for approval', zh: '送审' },
  'approval.close': { en: 'Close submit dialog', zh: '关闭送审对话框' },
  'approval.cancel': { en: 'Cancel', zh: '取消' },
  'approval.submit': { en: 'Submit', zh: '提交' },
  'approval.submitting': { en: 'Submitting…', zh: '正在提交…' },
  'approval.template': { en: 'Approval template', zh: '审批模板' },
  'approval.templatePlaceholder': { en: 'Pick a template', zh: '请选择模板' },
  'approval.templatesLoading': { en: 'Loading templates…', zh: '正在加载模板…' },
  // Empty published-template roster and a 403 on the roster read collapse to the SAME notice by design
  // (MetaRecordApprovalSubmitDialog.vue loadTemplates — no free-text template-id fallback either way),
  // and that collapse is pinned by its own spec ("shows the same notice when the roster read is
  // refused (403)"), so this stays ONE sentence covering both causes rather than asserting either one —
  // it only adds the actionable next step (ask an administrator to check both).
  'approval.templatesUnavailable': { en: 'No available template, or no approval read permission — ask an administrator to confirm a template is published for this table and that you have approval read permission.', zh: '无可用模板或无审批读取权限，请联系管理员确认已发布审批模板，并核实你是否有审批读取权限。' },
  'approval.formLoading': { en: 'Loading form…', zh: '正在加载表单…' },
  'approval.formLoadFailed': { en: 'Failed to load the template form.', zh: '加载模板表单失败。' },
  'approval.unsupportedField': { en: 'This template contains an unsupported field type — please start it from the approval centre.', zh: '该模板含不支持的字段类型，请到审批中心发起。' },
  'approval.requiredMissing': { en: 'Fill in every required field first.', zh: '请先填写所有必填项。' },
  'approval.requiredMark': { en: 'Required', zh: '必填' },
  'approval.inFlight': { en: 'This record is already in approval with this template.', zh: '该记录已在此模板审批中。' },
  'approval.viewInstance': { en: 'Open the approval', zh: '查看审批' },
  'approval.submitFailed': { en: 'Submit failed.', zh: '送审失败。' },
  'approval.panelTitle': { en: 'Approvals', zh: '审批' },
  'approval.panelExpand': { en: 'Show approvals', zh: '展开审批' },
  'approval.panelCollapse': { en: 'Hide approvals', zh: '收起审批' },
  'approval.panelLoading': { en: 'Loading approvals…', zh: '正在加载审批…' },
  'approval.panelError': { en: 'Failed to load approvals.', zh: '加载审批失败。' },
  'approval.panelEmpty': { en: 'This record has never been submitted for approval.', zh: '此记录尚未送审。' },
  'approval.requestNo': { en: 'Request', zh: '编号' },
  'approval.submittedBy': { en: 'Submitted by', zh: '申请人' },
  'approval.submittedAt': { en: 'Submitted at', zh: '送审时间' },
  'approval.unknownActor': { en: 'Unknown', zh: '未知' },
  // Submission statuses the shared `approvalInstance` StatusTag domain does not carry (they describe
  // the SUBMISSION, not an approval instance) — localized here rather than widening that shared table.
  'approval.statusCreating': { en: 'Submitting', zh: '提交中' },
  'approval.statusFailed': { en: 'Submit failed', zh: '提交失败' },
  'approval.failureReason': { en: 'Reason', zh: '失败原因' },
  // The route's coded refusals (multitable-record-approvals.ts / record-approval-submission-service.ts).
  // Their server messages are fixed ENGLISH sentences; we render these by CODE instead.
  // `RECORD_APPROVAL_PERMISSION_DENIED` is one code shared by THREE different gates (routes/
  // multitable-record-approvals.ts: the record read gate, the multitable submit-approval capability
  // gate, and the approval-side approvals:write actor gate) — the copy is deliberately generic about
  // WHICH of the three refused (naming only two, as an earlier version did, told a caller refused for
  // being unable to READ THE RECORD to go ask for the wrong two permissions instead).
  'approval.errorPermissionDenied': { en: 'You do not have permission to submit this record for approval — this can be missing record read access, missing multitable submit-approval permission, or missing approval-write permission. Ask an administrator to check your access.', zh: '没有送审权限（可能是记录读取权限、多维表送审权限或审批发起权限之一缺失），请联系管理员核实相关权限。' },
  'approval.errorTemplateForbidden': { en: 'You may not use this approval template.', zh: '无权使用该审批模板。' },
  'approval.errorTemplateNotPublished': { en: 'This approval template is not published.', zh: '该审批模板未发布。' },
  'approval.errorRecordNotFound': { en: 'This record no longer exists.', zh: '记录不存在或已被删除。' },
  'approval.errorCreateFailed': { en: 'Could not create the approval. Please try again.', zh: '创建审批实例失败，请稍后重试。' },
  'approval.errorValidation': { en: 'The form does not match this template. Check the required fields.', zh: '表单内容不符合模板要求，请检查必填项。' },
  // `APPROVAL_ORG_UNRESOLVED` (approval-instance-org-derivation.ts): the submitter's active `user_orgs`
  // membership count is not exactly one. Values-free by construction upstream (no count, no org id, no
  // user id) — the copy stays that way and only names the fix: an administrator must correct the
  // account's organization membership.
  'approval.errorOrgUnresolved': { en: "Your account's organization membership could not be resolved to a single organization. Ask an administrator to fix your organization membership before submitting.", zh: '你的账号无法解析到唯一所属组织，请联系管理员修正账号的组织归属后再送审。' },
  // `APPROVAL_REQUESTER_CHOICE_REQUIRED` (ApprovalProductService §K2, passed through by
  // mapCreateApprovalFailure): the template's published route lets the REQUESTER pick an approver or a
  // handler, and record submission carries no such choice. Also rendered as a failed row's reason in
  // MetaRecordApprovalPanel, so the copy must read correctly there too. It states plainly that a request
  // started in the approval centre is NOT linked to this record.
  'approval.errorRequesterChoiceRequired': {
    en: 'This template requires the requester to choose an approver or handler, which record submission does not support yet. Start it from the approval centre instead — a request started there is not linked to this record.',
    zh: '该模板需要发起人自选审批人或办理人，记录送审暂不支持。请到审批中心发起；在审批中心发起的申请不会关联到本记录。',
  },
  'approval.openApprovalCenter': { en: 'Start in the approval centre', zh: '去审批中心发起' },
  'approval.templateDraftPending': { en: 'This template has unpublished changes — the form below may differ from the one the approval will use.', zh: '该模板有未发布的改动，下方表单可能与实际审批表单不一致。' },
  // The ROW-LEVEL marker (`RECORD_APPROVAL_NOTIFICATION_FAILED`): the submission is terminal and correct,
  // only the requester's bell is missing. Two variants because the outcome differs: the auto-approve path
  // that stamps it is usually `approved`, but the same compensation runs for any terminal outcome, and a
  // rejected row must not be told it 「已通过」.
  'approval.errorNotificationFailed': { en: 'Approved, but the notification could not be sent.', zh: '已通过，但通知发送失败' },
  'approval.errorNotificationFailedTerminal': { en: 'Completed, but the notification could not be sent.', zh: '已结束，但通知发送失败' },
  // 审批进度卡片. The two failure notices below are DELIBERATELY different sentences: 403 is "this
  // account may not read approvals at all" (the rbacGuard on GET /api/approvals/:id, which runs BEFORE
  // any per-instance check), while 404 is the values-free answer the instance-scope predicate gives a
  // NON-PARTICIPANT of an approval that does exist. Telling a non-participant 「无权」 would misreport a
  // scope answer as a role answer, and telling a role-less account 「不是参与人」 would send them hunting
  // for a CC that would not help.
  'approval.progressExpand': { en: 'Show progress', zh: '查看进度' },
  'approval.progressCollapse': { en: 'Hide progress', zh: '收起进度' },
  'approval.progressLoading': { en: 'Loading progress…', zh: '正在加载进度…' },
  'approval.progressApprovers': { en: 'Pending with', zh: '当前待处理人' },
  'approval.progressHistory': { en: 'History', zh: '历史' },
  'approval.progressHistoryEmpty': { en: 'No history yet.', zh: '暂无历史记录。' },
  'approval.progressForbidden': { en: 'You may not view approval progress.', zh: '无权查看审批进度' },
  'approval.progressNotParticipant': { en: 'You are not a participant of this approval — progress is not visible.', zh: '你不是该审批的参与人，进度不可见' },
  'approval.progressFailed': { en: 'Failed to load progress.', zh: '进度加载失败' },
  // The read SUCCEEDED but the answer is not about the instance the card asked for (`detail.id` !== the
  // id we passed). Printing it would attach one approval's timeline to another approval's row, so the
  // card says so and — like 403/404 — offers no 重试: a second read returns the same wrong instance.
  // Values-free on purpose: neither the requested nor the answered id appears in the sentence.
  'approval.progressMismatch': { en: 'Progress data does not match this approval — not shown.', zh: '返回的进度与该审批不一致，已隐藏' },
  'approval.progressRetry': { en: 'Retry', zh: '重试' },
  'approval.completedAt': { en: 'Completed at', zh: '完成时间' },
  // 关联任务 / the record's linked tasks (package 2). "you can open" on purpose: the list holds only the
  // tasks the viewer can open, so an empty list says nothing about anyone else's tasks.
  'recordTasks.panelTitle': { en: 'Linked tasks', zh: '关联任务' },
  'recordTasks.panelExpand': { en: 'Show linked tasks', zh: '展开关联任务' },
  'recordTasks.panelCollapse': { en: 'Hide linked tasks', zh: '收起关联任务' },
  'recordTasks.panelLoading': { en: 'Loading linked tasks…', zh: '正在加载关联任务…' },
  'recordTasks.panelEmpty': { en: 'No linked tasks that you can open.', zh: '没有你可以打开的关联任务。' },
  'recordTasks.panelError': { en: 'Failed to load linked tasks.', zh: '加载关联任务失败。' },
  'recordTasks.panelRetry': { en: 'Retry', zh: '重试' },
  'recordTasks.panelForbidden': { en: 'You do not have permission to view the linked tasks of this record.', zh: '你没有查看此记录关联任务的权限。' },
  'recordTasks.panelUnavailable': { en: 'Linked tasks are not available right now.', zh: '关联任务暂不可用。' },
  'recordTasks.statusOpen': { en: 'Open', zh: '进行中' },
  'recordTasks.statusDone': { en: 'Done', zh: '已完成' },
  'recordTasks.due': { en: 'Due', zh: '截止' },
  'recordTasks.untitled': { en: 'Untitled task', zh: '未命名任务' },
}

export function recordLabel(key: MetaRecordLabelKey, isZh: boolean): string {
  const entry = META_RECORD_LABELS[key]
  return isZh ? entry.zh : entry.en
}

// BS-4: map a wire skip-reason (preview: unavailable/version_unavailable/unsupported/snapshot_unavailable/
// schema_drift/no_change · execute: denied/conflict/forbidden/error) to its typed label. Unknown → raw reason
// (forward-compatible if the backend adds a reason). Keeps the FE a faithful client of the wire taxonomy.
const BATCH_REASON_KEYS: Record<string, MetaRecordLabelKey> = {
  unavailable: 'record.batchReasonUnavailable',
  version_unavailable: 'record.batchReasonVersionUnavailable',
  unsupported: 'record.batchReasonUnsupported',
  snapshot_unavailable: 'record.batchReasonSnapshotUnavailable',
  schema_drift: 'record.batchReasonSchemaDrift',
  no_change: 'record.batchReasonNoChange',
  denied: 'record.batchReasonDenied',
  conflict: 'record.batchReasonConflict',
  forbidden: 'record.batchReasonForbidden',
  error: 'record.batchReasonError',
}
export function batchSkipReasonLabel(reason: string | undefined, isZh: boolean): string {
  if (!reason) return ''
  const key = BATCH_REASON_KEYS[reason]
  return key ? recordLabel(key, isZh) : reason
}

// --- Interpolation helpers (not keys) ---

// commentOnField: aria-label/title for the comment-on-field button in the
// Record Detail drawer. Field name is user data and is interpolated raw —
// never translated. (Distinct from T3A1's commentForField, which is used
// by MetaGridTable and MetaFormView for the plural "Comments for X" copy.)
export function commentOnField(fieldName: string, isZh: boolean): string {
  return isZh ? `评论 ${fieldName}` : `Comment on ${fieldName}`
}

// historyActor: prefix label for a history entry actor in the record
// history view. Actor id is user data (typically a user_X username) and
// remains raw.
export function historyActor(actorId: string, isZh: boolean): string {
  return isZh ? `由 ${actorId}` : `by ${actorId}`
}

// requiredField: validation error message for a missing required field
// in MetaFormView. Field name is user data and is interpolated raw.
export function requiredField(fieldName: string, isZh: boolean): string {
  return isZh ? `${fieldName} 为必填项` : `${fieldName} is required`
}

// formFieldOvertaken: shown under a field this person changed while someone else saved another value in the record.
export function formFieldOvertaken(stored: string, isZh: boolean): string {
  return isZh ? `别人刚把这一项改成了「${stored}」，保存后会换成你填的内容。` : `Someone just changed this to "${stored}". Saving replaces it with what you entered.`
}

// formPageIndicator: "Page X of Y" indicator for the multi-page form view
// (A4). Numbers are not translated; the surrounding copy is.
export function formPageIndicator(current: number, total: number, isZh: boolean): string {
  return isZh ? `第 ${current} / ${total} 页` : `Page ${current} of ${total}`
}

// recordCompactCount (P3-1, 2026-09-05 follow-up): a plain integer renders as-is up to 999; past
// that it switches to `Intl.NumberFormat`'s compact notation ("1.2K", "1万" in zh — CLDR's own
// compact forms, not a hand-rolled "k" suffix) so a huge record-list total cannot, by itself, make
// `recordPosition`'s string arbitrarily long. This is ONE of the two header-overflow-bound layers
// named by the P3-1 finding — the other is the CSS `max-width`/ellipsis backstop on
// `.meta-record-drawer__nav-pos` (MetaRecordInspector.vue's own style comment) for whatever this
// compaction still leaves too wide (or an environment without full ICU compact-notation support).
// An explicit locale (not `undefined`, which reads the runtime's own default and would make this
// helper's output ENVIRONMENT-dependent) keeps the two locales' output deterministic across Node
// versions/CI runners the same way this file's other locale-branched helpers already are.
function recordCompactCount(n: number, isZh: boolean): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1000) return String(n)
  try {
    return new Intl.NumberFormat(isZh ? 'zh-CN' : 'en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n)
  } catch {
    return String(n)
  }
}

// recordPosition: inspector Row A "n/N" record-list position indicator (design 2026-09-05, PR-A
// §1.2). The 360px toolbar floor has no room for surrounding words (see the design's own ASCII
// mock), so only the separator's spacing differs by locale — zh keeps the tight "n/N" convention,
// en gets a little breathing room ("n / N"). P3-1 (2026-09-05 follow-up): both numbers route through
// `recordCompactCount` above — a no-op for every value this file's own tests exercise (all well
// under 1000), so no existing text pin changes; see that function's own comment for what changes
// past that.
export function recordPosition(current: number, total: number, isZh: boolean): string {
  const c = recordCompactCount(current, isZh)
  const t = recordCompactCount(total, isZh)
  return isZh ? `${c}/${t}` : `${c} / ${t}`
}

// recordHiddenFieldsHeading: the record inspector's "hidden in this view" section heading (record
// inspector v3, design 2026-09-05, PR-B1 §1.3 body) — the count is the number of fields the active
// view hides that the viewer is nonetheless allowed to see (layer-2 ∩ layer-3 visible, view-hidden).
// Same interpolated-helper shape as `recordPosition` above; the count is data, rendered raw.
export function recordHiddenFieldsHeading(count: number, isZh: boolean): string {
  return isZh ? `本视图中隐藏的字段 (${count})` : `Hidden in this view (${count})`
}

// dispatchAccessSkipped: the 派发任务 dialog's note under the assignee chips after a person-field
// prefill (task usability package 1b): how many people of the field were not filled in because they
// cannot use tasks yet. Names nobody; the count is rendered raw.
export function dispatchAccessSkipped(count: number, isZh: boolean): string {
  if (isZh) return `人员字段中有 ${count} 人还不能使用任务，未带入。`
  return count === 1
    ? "1 person in the person field can't use tasks yet and was not filled in."
    : `${count} people in the person field can't use tasks yet and were not filled in.`
}

// configRestoreTypedConfirm: the T9-W destructive-tier typed-confirm input prompt
// (MetaConfigHistoryModal). `confirmToken` is one of the server-defined
// ConfigRestoreExecuteConfirm literals ('uncreate' | 'undelete' | 'revert-permission')
// — it is what the operator must literally type, so it is interpolated raw and
// never translated; only the surrounding copy is.
export function configRestoreTypedConfirm(confirmToken: string, isZh: boolean): string {
  return isZh ? `输入 ${confirmToken} 以确认：` : `Type ${confirmToken} to confirm:`
}

// resetPickerRecordCount: the affected-record count fragment of a Global History batch label
// (ResetToPointPicker's historyBatchLabel, R5b). EN keeps the original singular/plural literal
// ('1 record' / 'N records'); zh uses the measure-word form. The number itself is never translated.
export function resetPickerRecordCount(count: number, isZh: boolean): string {
  if (isZh) return `${count} 条记录`
  return count === 1 ? '1 record' : `${count} records`
}

// R11 back-reference: History Center badge for a `source='restore'` change that carries a source version.
export function restoredFromVersionBadge(version: number, isZh: boolean): string {
  return isZh ? `从版本 ${version} 恢复` : `Restored from v${version}`
}

/**
 * Person before-side name resolution (OD-P2): mark a DEACTIVATED person in a History diff.
 * Scoped to the History Center diff on purpose — the shared `formatFieldDisplay` renders person summaries
 * as bare `display` strings and is also used by the grid/record-drawer, so the marker is applied where the
 * diff builds its own summaries rather than by changing the shared formatter for every surface.
 */
export function inactivePersonDisplay(display: string, isZh: boolean): string {
  return isZh ? `${display}（已停用）` : `${display} (deactivated)`
}

// --- ResetConfirmDialog.vue interpolation helpers (R5c; W2 exact-anchor) ---
// `asOf` here is DISPLAY TEXT ONLY (the selected anchor's createdAt, snapshotted when the dialog opens) —
// it is never sent over the wire; the destructive authority is the exclusive historyBatchId/anchorOperationId
// anchor. Record counts are wire summary numbers. Both are always interpolated raw, never translated. Each
// helper below reconstructs one EN sentence byte-for-byte (verified against a before/after DOM snapshot diff)
// plus its zh counterpart.

// resetConfirmEntryLabel: the destructive entry button ("Reset to <T>…").
export function resetConfirmEntryLabel(asOf: string, isZh: boolean): string {
  return isZh ? `重置到 ${asOf}…` : `Reset to ${asOf}…`
}

// resetConfirmTitle: the dialog header ("Reset sheet to <T>").
export function resetConfirmTitle(asOf: string, isZh: boolean): string {
  return isZh ? `将数据表重置到 ${asOf}` : `Reset sheet to ${asOf}`
}

export function revertConfirmEntryLabel(asOf: string, isZh: boolean): string {
  return isZh ? `回退到 ${asOf}…` : `Revert to ${asOf}…`
}

export function revertConfirmTitle(asOf: string, isZh: boolean): string {
  return isZh ? `将数据表回退到 ${asOf}` : `Revert sheet to ${asOf}`
}

// resetConfirmBlockedResurrectMessage: preview-time block — a preview whose plan would need to restore
// `resurrectCount` deleted record(s) can never become executable (exact-anchor kernel fails RESURRECT closed
// as `inbound-unprovable`). Rendered INSTEAD of the revert/destructive confirm branches, never alongside them.
export function resetConfirmBlockedResurrectMessage(resurrectCount: number, isZh: boolean): string {
  return isZh
    ? `无法重置到该时间点——这需要恢复 ${resurrectCount} 条已删除的记录，当前不支持该操作。请选择一个更近的历史点。`
    : `Can't reset to this point — it would require restoring ${resurrectCount} deleted record(s), which isn't supported. Choose a more recent history point.`
}

export function revertConfirmBlockedResurrectMessage(resurrectCount: number, isZh: boolean): string {
  return isZh
    ? `无法回退到该时间点——这需要恢复 ${resurrectCount} 条已删除的记录，当前不支持该操作。请选择一个更近的历史点。`
    : `Can't revert to this point — it would require restoring ${resurrectCount} deleted record(s), which isn't supported. Choose a more recent history point.`
}

// resetConfirmResultSummary: the post-execute result line. A non-destructive Revert-equivalent
// does not mention the recycle bin; destructive Reset reports both deleted and reverted counts.
export function resetConfirmResultSummary(deletedCount: number, revertedCount: number, asOf: string, isZh: boolean): string {
  if (deletedCount === 0) {
    return isZh
      ? `${revertedCount} 条记录已回退到 ${asOf}。`
      : `${revertedCount} record(s) reverted to ${asOf}.`
  }
  return isZh
    ? `${deletedCount} 条记录已移至回收站 · ${revertedCount} 条记录已回退到 ${asOf}。`
    : `${deletedCount} record(s) moved to the recycle bin · ${revertedCount} reverted to ${asOf}.`
}

// resetConfirmRevertEquivIntro: the non-destructive (deleteCount===0) explanatory sentence, up to
// (not including) the bolded "Revert" word that follows it in the template.
export function resetConfirmRevertEquivIntro(asOf: string, revertCount: number, isZh: boolean): string {
  return isZh
    ? `${asOf} 之后没有新建任何记录。这会将 ${revertCount} 条记录回退到它们在 ${asOf} 时的状态 — 非破坏性操作，等同于`
    : `Nothing was created after ${asOf}. This reverts ${revertCount} record(s) to their state at ${asOf} — non-destructive, the same as`
}

// Revert keeps records created after the anchor; unlike Reset's zero-delete branch, it must never claim that
// no such records exist. This copy is intentionally mode-specific even though both paths share a confirm button.
export function revertConfirmIntro(asOf: string, revertCount: number, isZh: boolean): string {
  return isZh
    ? `${asOf} 之后新建的记录会保留。这会将 ${revertCount} 条记录回退到它们在 ${asOf} 时的状态 — 非破坏性操作，即`
    : `Records created after ${asOf} will be kept. This reverts ${revertCount} record(s) to their state at ${asOf} — non-destructive`
}

// resetConfirmRevertButtonLabel: the non-destructive confirm button ("Revert to <T>").
export function resetConfirmRevertButtonLabel(asOf: string, isZh: boolean): string {
  return isZh ? `回退到 ${asOf}` : `Revert to ${asOf}`
}

// resetConfirmDestructiveButtonLabel: the destructive confirm button ("Reset — move N to recycle bin").
export function resetConfirmDestructiveButtonLabel(deleteCount: number, isZh: boolean): string {
  return isZh ? `重置 — 将 ${deleteCount} 条记录移至回收站` : `Reset — move ${deleteCount} to recycle bin`
}

// resetConfirmAckLabel: the destructive-path acknowledgement checkbox copy.
export function resetConfirmAckLabel(deleteCount: number, isZh: boolean): string {
  return isZh
    ? `我知道 ${deleteCount} 条记录将被移至回收站。`
    : `I understand ${deleteCount} record(s) will be moved to the recycle bin.`
}

// resetConfirmWarnRevertsAt: destructive-warning clause 1, between the bolded "Reset" and the bolded
// delete-clause below.
export function resetConfirmWarnRevertsAt(asOf: string, isZh: boolean): string {
  return isZh ? `会将每条记录回退到其在 ${asOf} 时的状态` : `reverts every record to its state at ${asOf}`
}

// resetConfirmWarnDeleteClause: the bolded delete clause inside the destructive warning paragraph.
export function resetConfirmWarnDeleteClause(deleteCount: number, asOf: string, isZh: boolean): string {
  return isZh
    ? `并将 ${asOf} 之后新建的 ${deleteCount} 条记录移至回收站`
    : `and moves the ${deleteCount} record(s) created after ${asOf} to the recycle bin`
}

// resetConfirmWarnAfterNot: destructive-warning clause between the bolded "not" and the bolded "Revert"
// that follows (covers the asOf-embedded "Need to keep records created after <T>?" sub-clause).
export function resetConfirmWarnAfterNot(asOf: string, isZh: boolean): string {
  return isZh
    ? `一次普通恢复。如果需要保留 ${asOf} 之后新建的记录，请使用`
    : `a normal restore. Need to keep records created after ${asOf}? Use`
}

// 记录级送审 (design §5): "送审后数据已变更（N 个字段）" — the drift notice on a submission row. A COUNT,
// never a field name and never a value: the server only ever returns changed field IDs, and even those
// are not rendered here.
//
// COUNT-FREE when the id list is empty. `{ changed: true, changedFieldIds: [] }` is a LEGITIMATE server
// answer, not a bug: `changed` is anchored on the record version, while the id list is filtered through
// the caller's own field-read mask (record-approval-submission-service.ts computeRecordApprovalDrift),
// so a viewer who may not read the changed fields gets the warning with no ids. Rendering that as
// "已变更（0 个字段）" would contradict itself.
export function recordApprovalDriftNotice(changedCount: number, isZh: boolean): string {
  if (!Number.isFinite(changedCount) || changedCount <= 0) {
    return isZh ? '送审后数据已变更' : 'Record changed after submit'
  }
  return isZh
    ? `送审后数据已变更（${changedCount} 个字段）`
    : `Record changed after submit (${changedCount} field${changedCount === 1 ? '' : 's'})`
}

// The success toast after a submit. `requestNo` is the server-issued display number (e.g. AP-2026-0001);
// when the backend has not assigned one yet the toast degrades to the plain verb.
export function recordApprovalSubmittedToast(requestNo: string | undefined, isZh: boolean): string {
  if (!requestNo) return isZh ? '已送审' : 'Submitted for approval'
  return isZh ? `已送审 ${requestNo}` : `Submitted for approval ${requestNo}`
}

// 记录级送审 round-2: map the record-approval route's REFUSAL CODES to localized copy. The route's
// own messages are fixed English sentences ('Insufficient permissions', 'Approval template is not
// published', …) which the shared client surfaces verbatim, so a zh operator would read English. Codes
// are identifiers, never values — an unknown one returns null and the caller falls back to its generic
// copy rather than printing a raw token.
const RECORD_APPROVAL_ERROR_LABELS: Record<string, MetaRecordLabelKey> = {
  RECORD_APPROVAL_PERMISSION_DENIED: 'approval.errorPermissionDenied',
  RECORD_APPROVAL_TEMPLATE_FORBIDDEN: 'approval.errorTemplateForbidden',
  RECORD_APPROVAL_TEMPLATE_NOT_PUBLISHED: 'approval.errorTemplateNotPublished',
  RECORD_APPROVAL_RECORD_NOT_FOUND: 'approval.errorRecordNotFound',
  RECORD_APPROVAL_CREATE_FAILED: 'approval.errorCreateFailed',
  RECORD_APPROVAL_NOTIFICATION_FAILED: 'approval.errorNotificationFailed',
  VALIDATION_ERROR: 'approval.errorValidation',
  FORBIDDEN: 'approval.errorPermissionDenied',
  // Passed through verbatim by mapCreateApprovalFailure (record-approval-submission-service.ts) from
  // ApprovalProductService's createApproval (approval-instance-org-derivation.ts) — without this entry
  // the dialog fell back to the route's fixed English sentence ("Approval creation was rejected").
  APPROVAL_ORG_UNRESOLVED: 'approval.errorOrgUnresolved',
  // Passed through verbatim the same way (ApprovalProductService §K2): the template's published route
  // has a 发起人自选 node and record submission carries no requester choice — without this entry the
  // dialog showed only the route's English sentence.
  APPROVAL_REQUESTER_CHOICE_REQUIRED: 'approval.errorRequesterChoiceRequired',
}

export function recordApprovalErrorLabel(code: string | undefined, isZh: boolean): string | null {
  if (!code) return null
  const key = RECORD_APPROVAL_ERROR_LABELS[code]
  return key ? recordLabel(key, isZh) : null
}

// The two submission statuses that are NOT approval-instance statuses ('creating' = the durable row
// exists but the instance is not created yet; 'failed' = createApproval refused). The shared
// `approvalInstance` StatusTag domain deliberately does not carry them, and its raw-status fallback
// would print the English token in a zh UI — so the panel renders THESE two itself. Returns null for
// every status StatusTag does own, which is the panel's signal to use StatusTag.
export function recordApprovalSubmissionStatusLabel(status: string, isZh: boolean): string | null {
  if (status === 'creating') return recordLabel('approval.statusCreating', isZh)
  if (status === 'failed') return recordLabel('approval.statusFailed', isZh)
  return null
}

/**
 * The ROW error code the backend stamps on a submission whose terminal write landed but whose requester
 * notification did not (`RECORD_APPROVAL_ROW_ERROR_CODES.notificationFailed` in
 * record-approval-submission-service.ts). Exported so the panel matches the CODE, never a message.
 */
export const RECORD_APPROVAL_NOTIFICATION_FAILED_CODE = 'RECORD_APPROVAL_NOTIFICATION_FAILED'

/**
 * Statuses that mean "this submission is over" — the four approval completion outcomes the backend's
 * `RECORD_APPROVAL_TERMINAL_OUTCOMES` lists. `failed` is NOT one of them: it is the submission's own
 * refusal state and already explains itself through `approval.failureReason`.
 */
const RECORD_APPROVAL_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'approved',
  'rejected',
  'revoked',
  'cancelled',
])

/**
 * The SAME set as above, exposed as a predicate so the panel's 「完成时间」 line and the notification
 * marker agree on what "over" means by construction. A second literal list in the component would be
 * free to drift (and a `completedAt` printed next to a `pending` row would assert an outcome the server
 * never gave — the column is populated only on the terminal promote).
 */
export function isRecordApprovalTerminalStatus(status: string): boolean {
  return RECORD_APPROVAL_TERMINAL_STATUSES.has(status)
}

/**
 * The row marker for a TERMINAL submission that still owes its requester notification. Returns null for
 * every other (status, code) pair, so:
 *   - a clean terminal row renders nothing,
 *   - an in-flight row carrying the code renders nothing (the backend only stamps it on a terminal
 *     promote; showing it on a `pending` row would assert an outcome we do not have),
 *   - a `failed` row keeps its existing failure line instead of gaining a second one.
 * The APPROVED copy is the marker the design asked for; the other three terminal outcomes get the
 * outcome-neutral variant, because 「已通过」 about a rejected row would be a lie.
 */
export function recordApprovalNotificationFailedNotice(
  status: string,
  code: string | undefined,
  isZh: boolean,
): string | null {
  if (code !== RECORD_APPROVAL_NOTIFICATION_FAILED_CODE) return null
  if (!RECORD_APPROVAL_TERMINAL_STATUSES.has(status)) return null
  // Through the SAME code→label map every other coded row uses, so an unlabelled code still renders
  // nothing rather than a raw token.
  return status === 'approved'
    ? recordApprovalErrorLabel(code, isZh)
    : recordLabel('approval.errorNotificationFailedTerminal', isZh)
}

/**
 * The panel reads ONE page (`?limit=`) and the route answers `hasMore` when this record has more
 * submissions than that page. There is no paging UI here on purpose (design §5 ships a section, not a
 * list view), so the honest thing is to say what is on screen: the most recent `shown`.
 */
export function recordApprovalHasMoreNotice(shown: number, isZh: boolean): string {
  const count = Number.isFinite(shown) && shown > 0 ? Math.trunc(shown) : 0
  if (count <= 0) {
    return isZh ? '还有更多（仅显示最近一页）' : 'More exist (showing the most recent page only)'
  }
  return isZh
    ? `还有更多（仅显示最近 ${count} 条）`
    : `More exist (showing the ${count} most recent only)`
}

// The picker asks for at most `shown` published templates (the route's ceiling). When the answer is
// exactly that full, more may exist and there is no paging and no free-text id fallback here — say so
// instead of silently presenting a truncated roster as the whole list.
export function recordApprovalTemplatesTruncatedNotice(shown: number, isZh: boolean): string {
  return isZh
    ? `仅显示前 ${shown} 个已发布模板，其余请到审批中心发起。`
    : `Showing the first ${shown} published templates only — start the rest from the approval centre.`
}

// ---------------------------------------------------------------------------
// 审批进度卡片 / record approval PROGRESS card. The panel's per-submission, approvals:read-gated read of
// the approval INSTANCE (GET /api/approvals/:id + /history). Every helper below is copy only: it takes a
// COUNT, a CODE or an ORDINAL and never a form value.
// ---------------------------------------------------------------------------

/**
 * 「第 N / M 步」 — the instance's step position, mirroring ApprovalCenterDetailPane's own line so the
 * two surfaces read identically. Returns null unless BOTH numbers are real: the DTO types both as
 * `number | null` (a non-pending instance has no current step), and 「第 - / 2 步」 is chrome pretending
 * to be data.
 */
export function recordApprovalProgressStepNotice(
  currentStep: unknown,
  totalSteps: unknown,
  isZh: boolean,
): string | null {
  if (typeof currentStep !== 'number' || !Number.isFinite(currentStep)) return null
  if (typeof totalSteps !== 'number' || !Number.isFinite(totalSteps)) return null
  return isZh ? `第 ${currentStep} / ${totalSteps} 步` : `Step ${currentStep} of ${totalSteps}`
}

/**
 * The values-free, still-distinguishable fallback for an assignee whose display name the shared
 * directory resolver could not confirm — the SAME convention (and the same wording in zh) as
 * ApprovalCenterDetailPane's `assigneeLabel`. Never the raw internal user id.
 */
export function recordApprovalApproverFallbackLabel(ordinal: number, isZh: boolean): string {
  const n = Number.isFinite(ordinal) && ordinal > 0 ? Math.trunc(ordinal) : 1
  return isZh ? `成员 ${n}` : `Member ${n}`
}

/**
 * The history rows the card renders are capped (the card is a summary, not the timeline — the approval
 * centre owns that). The notice counts the CAP, which is also the number of rows actually on screen.
 */
export function recordApprovalProgressHistoryCapNotice(cap: number, isZh: boolean): string {
  const count = Number.isFinite(cap) && cap > 0 ? Math.trunc(cap) : 0
  return isZh
    ? `仅显示最近 ${count} 条`
    : `Showing the ${count} most recent only`
}

/**
 * The history `action` vocabulary the platform writes (enumerated from the backend's own
 * `action: '...'` literals in services/Approval*.ts + routes/approval*.ts). Copy carried over verbatim
 * from ApprovalDetailView's local `actionLabel` map so the drawer and the approval centre name the same
 * event the same way; that map is a component-local function with no export, so this is a deliberate
 * second copy of the STRINGS, not of a mechanism.
 *
 * An UNKNOWN code is returned RAW (never dropped, never guessed): a server that adds a verb tomorrow
 * shows the verb rather than a blank row, which is the same forward-compatible rule
 * `recordBatchReasonLabel` already follows.
 */
const RECORD_APPROVAL_HISTORY_ACTION_LABELS: Record<string, { en: string; zh: string }> = {
  created: { en: 'Submitted', zh: '发起' },
  approve: { en: 'Approved', zh: '通过' },
  auto_approve: { en: 'Auto-approved', zh: '自动通过' },
  reject: { en: 'Rejected', zh: '驳回' },
  transfer: { en: 'Transferred', zh: '转交' },
  revoke: { en: 'Revoked', zh: '撤回' },
  comment: { en: 'Commented', zh: '评论' },
  return: { en: 'Returned', zh: '退回' },
  sign: { en: 'Signed', zh: '签字' },
  add_sign: { en: 'Approver added', zh: '加签' },
  reduce_sign: { en: 'Approver removed', zh: '减签' },
  cc: { en: 'Copied to', zh: '抄送' },
  handle: { en: 'Handled', zh: '办理' },
  remind: { en: 'Reminded', zh: '催办' },
  reassign: { en: 'Reassigned', zh: '改派' },
  jump: { en: 'Jumped', zh: '跳转' },
}

export function recordApprovalHistoryActionLabel(action: string, isZh: boolean): string {
  // OWN keys only. The table above is a bare object literal, so it INHERITS `Object.prototype`: an action
  // code that happens to be `toString` / `constructor` / `valueOf` / `hasOwnProperty` / `__proto__` would
  // find a TRUTHY inherited member, skip the `return action` fallback and render `entry.zh === undefined`
  // as an EMPTY cell — a blank row where the contract right above promises the RAW code. Reachability is
  // not the argument (today's server writes an enumerated verb); the contract is stated, so it holds for
  // every string rather than for the strings we happened to think of.
  const entry = Object.prototype.hasOwnProperty.call(RECORD_APPROVAL_HISTORY_ACTION_LABELS, action)
    ? RECORD_APPROVAL_HISTORY_ACTION_LABELS[action]
    : undefined
  if (!entry) return action
  return isZh ? entry.zh : entry.en
}

// 关联任务 / the record's linked tasks (package 2): the server answered `hasMore` for the page the panel
// asked for. Counts the rows ON SCREEN, never a total: the server counts nothing, and a reader learns
// nothing about tasks they cannot open.
export function recordTasksHasMoreNotice(shown: number, isZh: boolean): string {
  const count = Number.isFinite(shown) && shown > 0 ? Math.trunc(shown) : 0
  if (count <= 0) {
    return isZh ? '还有更多（仅显示最近一页）' : 'More exist (showing the most recent page only)'
  }
  return isZh
    ? `还有更多（仅显示最近 ${count} 条）`
    : `More exist (showing the latest ${count} only)`
}

/** Every key of the record drawer's label table, for the language-parity cells. */
export function recordLabelKeys(): MetaRecordLabelKey[] {
  return Object.keys(META_RECORD_LABELS) as MetaRecordLabelKey[]
}
