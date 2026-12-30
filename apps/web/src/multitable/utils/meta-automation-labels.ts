// Automation chrome string table (T3D).
//
// Scope: automation manager/editor/log/delivery UI. Rule names, field/view
// names, IDs, persisted enum values, backend/runtime errors, and redacted
// support-packet content stay raw.

import type {
  AutomationActionType,
  AutomationExecution,
  AutomationTriggerType,
  ConditionOperator,
  WorkflowJobStatus,
} from '../types'
import {
  automationBusinessTimezone,
  isUtcTriggerTimezone,
  utcTimeOfDayInZone,
  type CronSwitchImpact,
  type DateReminderExample,
  type LegacyUtcSwitchImpact,
} from './automation-trigger-timezone'
import { isTemporalConditionFieldType } from './automation-condition-values'

// Legacy execution/step statuses (success/failed/skipped) + the converged C1
// WorkflowJobStatus set surfaced by the A2 runs API (resolved/queued/suspended/…).
export type AutomationStatus = AutomationExecution['status'] | WorkflowJobStatus

// The value control of an automation condition row (automation-condition-values.ts conditionValueWidget).
export type AutomationConditionValueWidget =
  | 'text'
  | 'number'
  | 'date'
  | 'dateTime'
  | 'boolean'
  | 'booleanMultiSelect'
  | 'select'
  | 'multiSelect'
  | 'person'
  | 'link'

export type AutomationTriggerCondition = 'any' | 'equals' | 'changed_to'

export type AutomationCronPresetValue =
  | '*/5 * * * *'
  | '0 * * * *'
  | '0 0 * * *'
  | '0 0 * * 1'
  | 'custom'

export type AutomationCardLinkVariant = 'publicForm' | 'internalView'
export type AutomationCardStatType = 'ok' | 'fail'
export type AutomationDingTalkPreset = 'form_request' | 'internal_process' | 'form_and_process'
export type AutomationDingTalkTemplateTokenKey = 'recordId' | 'sheetId' | 'actorId' | 'recordField'
export type AutomationDingTalkDestinationScope = 'private' | 'sheet' | 'org'
export type AutomationDingTalkPersonSubject = 'user' | 'member-group'
export type AutomationDingTalkPersonStatus =
  | 'memberGroupCheckedIndividually'
  | 'noDeliveryLink'
  | 'deliveryReadyGrantEnabled'
  | 'deliveryReadyGrantDisabled'
  | 'notBound'
  | 'boundGrantEnabled'
  | 'boundGrantDisabled'

export type AutomationLabelKey =
  | 'log.title'
  | 'log.total'
  | 'log.success'
  | 'log.failed'
  | 'log.avgDuration'
  | 'log.refresh'
  | 'log.errorPrefix'
  | 'log.retry'
  | 'log.loading'
  | 'log.empty'
  // 客户反馈 2026-09-24 #3 final review F1: the rule log panel labels a skipped run 已跳过 (stats + badge) and
  // renders the backend's values-free step reason codes as sentences, never as the raw internal code.
  | 'log.skipped'
  | 'log.statusSkipped'
  | 'log.reason.targetRecordMissing'
  | 'log.reason.targetRecordMissingNoop'
  | 'log.reason.backwriteTargetRecordMissing'
  | 'log.reason.dingtalkLinkHint'
  | 'log.reason.dingtalkLegacyNotLinked'
  // Delivery-result truthfulness: a send_email step that made NO send (development simulation, transport
  // disabled, no email recipient) is a skipped step whose values-free reason token reads as a sentence.
  | 'log.reason.emailTransportSimulated'
  | 'log.reason.emailTransportDisabled'
  | 'log.reason.emailNoRecipients'
  | 'support.copyPacket'
  | 'support.downloadJson'
  | 'support.clipboardUnavailable'
  | 'support.copied'
  | 'support.downloaded'
  | 'delivery.groupTitle'
  | 'delivery.personTitle'
  | 'delivery.loading'
  | 'delivery.emptyGroup'
  | 'delivery.emptyPerson'
  | 'delivery.inactiveUser'
  | 'delivery.dingtalkPrefix'
  | 'delivery.statusSkippedUnbound'
  | 'delivery.unboundReason'
  | 'delivery.userNotFound'
  | 'delivery.unnamedUser'
  | 'delivery.currentStatePrefix'
  | 'delivery.currentUserNotFound'
  | 'delivery.currentInactive'
  | 'delivery.currentNotLinked'
  | 'delivery.currentReachable'
  | 'editor.titleEdit'
  | 'editor.titleNew'
  | 'editor.name'
  | 'editor.namePlaceholder'
  | 'editor.value'
  | 'editor.save'
  | 'editor.saving'
  | 'editor.cancel'
  | 'editor.discardConfirm'
  | 'editor.discardConfirmTitle'
  | 'editor.discardConfirmButton'
  | 'editor.actions'
  | 'editor.actionStepHint'
  | 'editor.addField'
  | 'editor.addAction'
  | 'editor.moveUpTitle'
  | 'editor.moveDownTitle'
  | 'editor.removeActionTitle'
  | 'editor.modeForm'
  | 'editor.modeFlow'
  | 'editor.flowHint'
  | 'editor.flowTriggerBadge'
  | 'editor.flowTriggerEditTitle'
  | 'editor.flowConditionsGate'
  | 'editor.flowEmpty'
  | 'editor.flowConfigure'
  | 'editor.flowAddStep'
  | 'editor.flowAddStepMaxReached'
  | 'editor.flowAddStepIntegrationOnly'
  | 'editor.libraryTab'
  | 'editor.gatesTab'
  | 'editor.libraryHint'
  | 'editor.libraryLockedBadge'
  | 'editor.libraryComingSoon'
  | 'editor.libraryDescUpdateRecord'
  | 'editor.libraryDescCreateRecord'
  | 'editor.libraryDescDeleteRecord'
  | 'editor.libraryDescLockRecord'
  | 'editor.libraryDescSendWebhook'
  | 'editor.libraryDescSendNotification'
  | 'editor.libraryDescSendEmail'
  | 'editor.libraryDescDingTalkGroup'
  | 'editor.libraryDescDingTalkPerson'
  | 'editor.libraryDescDingTalkApprovalCard'
  | 'editor.libraryDescWaitForCallback'
  | 'editor.libraryDescConditionBranch'
  | 'editor.libraryDescParallelBranch'
  | 'editor.libraryDescStartApproval'
  | 'editor.libraryDescFwb'
  | 'editor.libraryDescRunIntegrationJob'
  | 'editor.libraryDescCallConnection'
  | 'editor.libraryComingConnectionCall'
  | 'editor.libraryComingFieldTransform'
  | 'editor.libraryComingCode'
  | 'editor.libraryComingK3Write'
  | 'editor.libraryComingReasonSLine'
  | 'editor.libraryComingReasonCode'
  | 'editor.libraryComingReasonK3Write'
  | 'editor.libraryLockUnsupported'
  | 'editor.libraryLockUnavailable'
  | 'editor.libraryLockFwbFlagOff'
  | 'editor.libraryLockFwbTrigger'
  | 'editor.libraryLockFwbOutcome'
  | 'editor.libraryLockRunJobSwitchOff'
  | 'editor.libraryLockRunJobTrigger'
  | 'editor.libraryLockRunJobSole'
  | 'editor.libraryLockCallConnectionSwitchOff'
  | 'editor.libraryLockCallConnectionTrigger'
  | 'editor.libraryLockCallConnectionSuspending'
  | 'editor.libraryDescTransformRecords'
  | 'editor.libraryLockTransformSwitchOff'
  | 'editor.libraryLockTransformStepOutputsOff'
  | 'editor.libraryLockTransformNeedsEarlier'
  | 'callConnection.sheetHint'
  | 'callConnection.disabled'
  | 'callConnection.stepOutputsOff'
  | 'callConnection.readLabel'
  | 'callConnection.readPlaceholder'
  | 'callConnection.choose'
  | 'callConnection.forbidden'
  | 'callConnection.listEmpty'
  | 'callConnection.listError'
  | 'callConnection.retry'
  | 'callConnection.selectedKept'
  | 'callConnection.groupOwn'
  | 'callConnection.groupShared'
  | 'callConnection.sharedReadNote'
  | 'callConnection.keyLabel'
  | 'callConnection.keyModeLiteral'
  | 'callConnection.keyModeReference'
  | 'callConnection.stepNameLabel'
  | 'callConnection.stepNameHint'
  | 'callConnection.stepNameRemove'
  | 'callConnection.intervalHint'
  | 'callConnection.cronHint'
  | 'callConnection.modeSingle'
  | 'callConnection.modeList'
  | 'callConnection.rowCount'
  | 'callConnection.unnamedRead'
  | 'callConnection.keyModeRow'
  | 'callConnection.rowSection'
  | 'callConnection.rowName'
  | 'callConnection.rowField'
  | 'callConnection.rowAdd'
  | 'callConnection.rowRemove'
  | 'callConnection.rowFieldUnavailable'
  | 'callConnection.rowPreviewOnly'
  | 'callConnection.scheduleOff'
  | 'callConnection.scheduleAndPreviewOff'
  | 'callConnection.writeBackFieldLocked'
  | 'callConnection.rowInputOff'
  | 'callConnection.writeBackSection'
  | 'callConnection.writeBackNote'
  | 'callConnection.writeBackColumn'
  | 'callConnection.writeBackField'
  | 'callConnection.writeBackAdd'
  | 'callConnection.writeBackOff'
  | 'callConnection.forEditors'
  | 'callConnection.forEditorsNote'
  | 'callConnection.continueOnError'
  | 'callConnection.continueOnErrorNote'
  | 'callConnection.continueOnErrorOff'
  | 'conditionBranch.stepRowCount'
  | 'conditionBranch.stepOff'
  | 'conditionBranch.continueNote'
  | 'conditionBranch.stepsOff'
  | 'conditionBranch.stepMissing'
  | 'reshape.disabledCall'
  | 'reshape.disabledStepOutputs'
  | 'reshape.fromLabel'
  | 'reshape.fromPlaceholder'
  | 'reshape.stepNameLabel'
  | 'reshape.stepNameHint'
  | 'reshape.withRow'
  | 'reshape.fill'
  | 'reshape.sourceLabel'
  | 'reshape.sourceNone'
  | 'reshape.targetLabel'
  | 'reshape.fnAdd'
  | 'reshape.fnUp'
  | 'reshape.fnDown'
  | 'reshape.fnRemove'
  | 'reshape.fnUnknown'
  | 'reshape.defaultLabel'
  | 'reshape.defaultOmit'
  | 'reshape.literalText'
  | 'reshape.literalNumber'
  | 'reshape.literalYes'
  | 'reshape.literalNo'
  | 'reshape.literalEmpty'
  | 'reshape.dateFormat'
  | 'reshape.date'
  | 'reshape.dateTime'
  | 'reshape.dateHint'
  | 'reshape.dictFrom'
  | 'reshape.dictTo'
  | 'reshape.dictAdd'
  | 'reshape.dictRemove'
  | 'reshape.dictFallback'
  | 'reshape.dictFallbackOmit'
  | 'reshape.concatFields'
  | 'reshape.concatSeparator'
  | 'reshape.concatCurrent'
  | 'reshape.concatValues'
  | 'reshape.concatValueAdd'
  | 'reshape.rowAdd'
  | 'reshape.rowRemove'
  | 'reshape.needsEarlier'
  | 'editor.gatesHint'
  | 'editor.gatesStateOn'
  | 'editor.gatesStateOff'
  | 'editor.gatesRunAction'
  | 'editor.gatesRunActionNote'
  | 'editor.gatesRunEvent'
  | 'editor.gatesFwb'
  | 'editor.gatesOutbound'
  | 'editor.gatesOutboundNote'
  | 'editor.gatesRuleState'
  | 'editor.gatesRuleNew'
  | 'editor.gatesRuleStateNote'
  | 'editor.gatesSave'
  | 'editor.gatesSaveNote'
  | 'editor.executionModeLabel'
  | 'editor.executionModeHint'
  | 'editor.executionModeRequiredHint'
  | 'editor.advancedSection'
  | 'editor.saveBlockedTitle'
  | 'trigger.title'
  | 'trigger.watchField'
  | 'trigger.selectField'
  | 'trigger.condition'
  | 'trigger.preset'
  | 'trigger.cronExpression'
  | 'trigger.intervalMinutes'
  | 'condition.title'
  | 'condition.optional'
  | 'condition.and'
  | 'condition.or'
  | 'condition.group'
  | 'condition.addNestedCondition'
  | 'condition.addNestedGroup'
  | 'condition.removeGroupTitle'
  | 'condition.selectField'
  | 'condition.selectValue'
  | 'condition.addCondition'
  | 'condition.addGroup'
  | 'condition.removeConditionTitle'
  | 'condition.selectFieldFirst'
  | 'condition.booleanTrue'
  | 'condition.booleanFalse'
  | 'condition.pickDate'
  | 'condition.pickPeople'
  | 'condition.pickRecords'
  | 'condition.removeValueTitle'
  | 'condition.fieldMissing'
  | 'actionConfig.targetSheetId'
  | 'actionConfig.sheetIdPlaceholder'
  | 'actionConfig.targetSheetManualToggle'
  | 'actionConfig.targetSheetUseListToggle'
  | 'actionConfig.fieldIdPlaceholder'
  | 'actionConfig.url'
  | 'actionConfig.method'
  | 'actionConfig.userId'
  | 'actionConfig.message'
  | 'actionConfig.notificationMessagePlaceholder'
  | 'actionConfig.recipients'
  | 'actionConfig.recipientsPlaceholder'
  | 'actionConfig.recipientSearch'
  | 'actionConfig.recipientSearchPlaceholder'
  | 'actionConfig.recipientSearching'
  | 'actionConfig.recipientNoMatch'
  | 'actionConfig.recipientUnresolved'
  | 'actionConfig.recipientRemove'
  | 'actionConfig.recipientInactive'
  | 'actionConfig.recipientIdsManual'
  | 'actionConfig.recipientIdsManualPlaceholder'
  | 'actionConfig.emailRecipientsHint'
  | 'actionConfig.subjectTemplate'
  | 'actionConfig.emailSubjectPlaceholder'
  | 'actionConfig.bodyTemplate'
  | 'actionConfig.emailBodyPlaceholder'
  | 'actionConfig.deleteRecordWarning'
  | 'actionConfig.deleteRecordAck'
  | 'actionConfig.deleteRecordWarningCrossBase'
  | 'actionConfig.deleteRecordAckCrossBase'
  | 'actionConfig.deletedTriggerSelfMutation'
  | 'actionConfig.crossBaseTargetWarning'
  | 'actionConfig.crossBaseTargetIncomplete'
  | 'actionConfig.crossBaseCreateTargetWarning'
  | 'actionConfig.crossBaseCreateTargetIncomplete'
  | 'actionConfig.crossBaseCreateSheetScoped'
  | 'actionConfig.deleteRecordTestRunHint'
  | 'actionConfig.lockRecord'
  | 'actionConfig.waitForCallbackHint'
  | 'conditionBranch.readOnly'
  | 'conditionBranch.hint'
  | 'conditionBranch.hintRead'
  | 'conditionBranch.hintReadAndTransform'
  | 'conditionBranch.key'
  | 'conditionBranch.label'
  | 'conditionBranch.value'
  | 'conditionBranch.userIds'
  | 'conditionBranch.message'
  | 'conditionBranch.addField'
  | 'conditionBranch.addAction'
  | 'conditionBranch.addBranch'
  | 'conditionBranch.default'
  | 'conditionBranch.addDefault'
  | 'parallelBranch.readOnly'
  | 'parallelBranch.hint'
  | 'parallelBranch.key'
  | 'parallelBranch.label'
  | 'parallelBranch.value'
  | 'parallelBranch.userIds'
  | 'parallelBranch.message'
  | 'parallelBranch.addField'
  | 'parallelBranch.addAction'
  | 'parallelBranch.addBranch'
  | 'mergeRows.label'
  | 'mergeRows.hint'
  | 'mergeRows.title'
  | 'mergeRows.titlePlaceholder'
  | 'mergeRows.defaultTitle'
  | 'mergeRows.titleTemplateError'
  | 'mergeRows.titleLengthError'
  | 'mergeRows.view'
  | 'mergeRows.missingView'
  | 'mergeRows.needView'
  | 'mergeRows.needMessage'
  | 'mergeRows.quiet'
  | 'mergeRows.maxWait'
  | 'mergeRows.quietError'
  | 'mergeRows.maxWaitError'
  | 'mergeRows.triggerError'
  | 'mergeRows.stepError'
  | 'mergeRows.configError'
  | 'mergeRows.preview'
  | 'mergeRows.simulated'
  | 'mergeRows.groupPreview'
  | 'mergeRows.groupVisibility'
  | 'mergeApproval.short'
  | 'mergeApproval.label'
  | 'mergeApproval.hint'
  | 'mergeApproval.only'
  | 'mergeApproval.creator'
  | 'mergeApproval.repeat'
  | 'mergeApproval.workflow'
  | 'mergeApproval.reselect'
  | 'mergeApproval.limit'
  | 'mergeApproval.unavailable'
  | 'mergeApproval.noWorkflow'
  | 'mergeApproval.loadError'
  | 'mergeApproval.triggerError'
  | 'mergeApproval.configError'
  | 'mergeApproval.simulated'
  | 'testRun.warning'
  | 'testRun.confirmSuffix'
  | 'testRun.confirmTitle'
  | 'testRun.unsavedHint'
  | 'testRun.savedDirtyHint'
  | 'testRun.button'
  | 'testRun.running'
  | 'manager.title'
  | 'manager.quickEditTitle'
  | 'manager.quickNewTitle'
  | 'manager.action'
  | 'manager.targetField'
  | 'manager.newValuePlaceholder'
  | 'manager.update'
  | 'manager.create'
  | 'manager.newAutomation'
  | 'manager.quickLegacyForm'
  | 'manager.loading'
  | 'manager.empty'
  | 'manager.recipeSectionTitle'
  | 'manager.recipeOrBlank'
  | 'recipe.createdNotifyTitle'
  | 'recipe.createdNotifyDesc'
  | 'recipe.updatedNotifyTitle'
  | 'recipe.updatedNotifyDesc'
  | 'recipe.fieldChangedUpdateTitle'
  | 'recipe.fieldChangedUpdateDesc'
  | 'recipe.stockPrepDailyPullTitle'
  | 'recipe.stockPrepDailyPullDesc'
  | 'recipe.stockPrepDailyPullLocked'
  | 'recipe.stockPrepPullFailedAlertTitle'
  | 'recipe.stockPrepPullFailedAlertDesc'
  | 'recipe.stockPrepPullFailedAlertLocked'
  | 'recipe.stockPrepPullFailedAlertMessage'
  | 'recipe.externalLookupFillTitle'
  | 'recipe.externalLookupFillDesc'
  | 'recipe.scheduledReadNotifyTitle'
  | 'recipe.scheduledReadNotifyDesc'
  | 'recipe.scheduledReadNotifyMessage'
  | 'recipe.dateReminderTitle'
  | 'recipe.dateReminderDesc'
  | 'recipe.dateReminderMessage'
  | 'recipe.templateLockedMissing'
  | 'manager.enabled'
  | 'manager.disabled'
  | 'manager.forEditors'
  // #6155: non-blocking notice on a rule that is on (or being switched on) with an action that can only no-op.
  | 'manager.deletedTriggerSkipNotice'
  | 'manager.allowedAudiencePrefix'
  | 'manager.statOk'
  | 'manager.statFail'
  | 'manager.lastRunNone'
  | 'manager.edit'
  | 'manager.viewLogs'
  | 'manager.viewFlow'
  | 'manager.templatesOpen'
  | 'manager.trainingTitle'
  | 'manager.trainingDescription'
  | 'manager.templatesTitle'
  | 'manager.templatesHint'
  | 'manager.templateLockedBadge'
  | 'flowHistory.title'
  | 'flowHistory.hint'
  | 'flowHistory.loading'
  | 'flowHistory.empty'
  | 'flowHistory.loadFailed'
  | 'flowHistory.retry'
  | 'flowHistory.triggeredBy'
  | 'flowHistory.stepTotal'
  | 'flowHistory.stepStatus.success'
  | 'flowHistory.stepStatus.failed'
  | 'flowHistory.stepStatus.skipped'
  | 'flowHistory.stepStatus.simulated'
  | 'flowHistory.overlayShown'
  | 'flowHistory.ruleChanged'
  | 'flowHistory.noSteps'
  | 'flowHistory.clear'
  | 'manager.viewDeliveries'
  | 'manager.delete'
  | 'manager.deleteConfirmTitle'
  | 'manager.cardPublicForm'
  | 'manager.cardInternalProcessing'
  | 'manager.cardOpenPublicForm'
  | 'manager.cardOpenInternalView'
  | 'manager.testRunning'
  | 'manager.testRunningDingTalkWarning'
  | 'manager.testRunAtLeastOneActionFailed'
  | 'manager.testRunBranchNeedsRead'
  | 'manager.testRunDingTalkSimulatedNote'
  // #5817 follow-up: test-run button refusals, keyed by the route's error code
  // (MetaAutomationManager.vue TEST_RUN_ERROR_LABELS). The server's English message is never shown.
  | 'manager.testRunError.forbidden'
  | 'manager.testRunError.unauthenticated'
  | 'manager.testRunError.sheetDeleted'
  | 'manager.testRunError.notFound'
  | 'manager.testRunError.ruleNotFound'
  | 'manager.testRunError.serviceUnavailable'
  | 'manager.testRunError.permissionCheckFailed'
  | 'manager.testRunError.invalidMode'
  | 'manager.testRunError.confirmSideEffectsRequired'
  | 'manager.testRunError.sampleRecordRequired'
  | 'manager.testRunError.invalidRecordId'
  | 'manager.testRunError.sampleRecordReadFailed'
  | 'manager.testRunError.sampleRecordDataInvalid'
  | 'manager.testRunError.invalidOperationId'
  | 'manager.testRunError.actionUnsupported'
  | 'manager.testRunError.recordWriteProtectionDisabled'
  | 'manager.testRunError.outboundProtectionDisabled'
  | 'manager.testRunError.failed'
  | 'manager.testRunError.generic'
  | 'dingtalk.preset'
  | 'dingtalk.addGroups'
  | 'dingtalk.addGroupOption'
  | 'dingtalk.groupsRegisteredHint'
  | 'dingtalk.noGroupsAvailable'
  | 'dingtalk.remove'
  | 'dingtalk.recordGroupFieldPaths'
  | 'dingtalk.recordGroupFieldPathHint'
  | 'dingtalk.pickGroupField'
  | 'dingtalk.pickFieldOption'
  | 'dingtalk.searchUsersOrGroups'
  | 'dingtalk.searchUsersOrGroupsPlaceholder'
  | 'dingtalk.searchingUsersOrGroups'
  | 'dingtalk.noMatchingUsersOrGroups'
  | 'dingtalk.recipientSearchScopeHint'
  | 'dingtalk.openGroupSettings'
  | 'dingtalk.reloadGroups'
  | 'dingtalk.inactiveUsersCannotBeAdded'
  | 'dingtalk.recipientMissing'
  | 'dingtalk.recipientInactive'
  | 'dingtalk.recipientNotLinked'
  | 'dingtalk.recipientChecking'
  | 'dingtalk.recipientOutsideMemberList'
  | 'dingtalk.saveNoticeChecking'
  | 'dingtalk.saveNoticeSaved'
  | 'dingtalk.recipientCheckFailed'
  | 'dingtalk.saveNoticeUnchecked'
  | 'log.openPersonDeliveries'
  | 'dingtalk.localUserIds'
  | 'dingtalk.localUserIdsPlaceholder'
  | 'dingtalk.memberGroupIds'
  | 'dingtalk.memberGroupIdsPlaceholder'
  | 'dingtalk.recordRecipientFieldPaths'
  | 'dingtalk.recordRecipientFieldPathPlaceholder'
  | 'dingtalk.pickRecipientField'
  | 'dingtalk.chooseUserFieldOption'
  | 'dingtalk.recordRecipientFieldPathHint'
  | 'dingtalk.recordMemberGroupFieldPaths'
  | 'dingtalk.recordMemberGroupFieldPathPlaceholder'
  | 'dingtalk.pickMemberGroupField'
  | 'dingtalk.chooseMemberGroupFieldOption'
  | 'dingtalk.recordMemberGroupFieldPathHint'
  | 'dingtalk.titleTemplate'
  | 'dingtalk.titleTemplatePlaceholder'
  | 'dingtalk.bodyTemplate'
  | 'dingtalk.bodyTemplatePlaceholder'
  | 'dingtalk.templateTokens'
  | 'dingtalk.publicFormView'
  | 'dingtalk.noPublicFormLinkOption'
  | 'dingtalk.internalProcessingView'
  | 'dingtalk.noInternalLinkOption'
  | 'dingtalk.noInternalLink'
  | 'dingtalk.messageSummary'
  | 'dingtalk.groups'
  | 'dingtalk.recordGroups'
  | 'dingtalk.recipients'
  | 'dingtalk.recordRecipients'
  | 'dingtalk.recordMemberGroups'
  | 'dingtalk.noGroupsSelected'
  | 'dingtalk.noRecipientsSelected'
  | 'dingtalk.noDynamicGroupField'
  | 'dingtalk.noDynamicRecipientField'
  | 'dingtalk.noDynamicMemberGroupField'
  | 'dingtalk.renderedTitle'
  | 'dingtalk.renderedBody'
  | 'dingtalk.noTitleTemplate'
  | 'dingtalk.noBodyTemplate'
  | 'dingtalk.noRenderedTitle'
  | 'dingtalk.noRenderedBody'
  | 'dingtalk.copy'
  | 'dingtalk.copied'
  | 'dingtalk.publicForm'
  | 'dingtalk.publicFormAccess'
  | 'dingtalk.allowedAudience'
  | 'dingtalk.internalProcessing'
  | 'dingtalk.noPublicFormLink'
  | 'dingtalk.allowedAudienceUnavailable'
  | 'dingtalk.viewUnavailable'
  | 'dingtalk.selectedViewNotForm'
  | 'dingtalk.publicFormNotConfigured'
  | 'dingtalk.publicFormDisabled'
  | 'dingtalk.publicFormMissingToken'
  | 'dingtalk.publicFormExpired'
  | 'error.loadGroupDeliveries'
  | 'error.loadPersonDeliveries'
  | 'error.loadRules'
  | 'error.createRule'
  | 'error.updateRule'
  | 'error.ruleChanged'
  | 'error.deleteRule'
  | 'error.saveFailed'
  | 'error.unknown'
  | 'status.all'
  | 'status.success'
  | 'status.failed'
  | 'status.skipped'
  | 'status.outcomeUnknown'
  | 'status.running'
  | 'status.resolved'
  | 'status.queued'
  | 'status.suspended'
  | 'status.rejected'
  | 'status.errored'
  | 'runs.title'
  | 'runs.subtitle'
  | 'runs.adminOnly'
  | 'runs.sheetFilter'
  | 'runs.triggerEvent'
  | 'runs.ruleSnapshot'
  | 'runs.steps'
  | 'runs.branchStep'
  | 'runs.parallelBranchStep'
  | 'runs.selectedBranch'
  | 'runs.branchNoMatch'
  | 'runs.parallelJoinAll'
  | 'runs.loadingDetail'
  | 'runs.resume'
  | 'runs.resumeConfirm'
  | 'runs.resumeConfirmTitle'
  | 'runs.resumeError.notFound'
  | 'runs.resumeError.alreadyResumed'
  | 'runs.resumeError.ruleChanged'
  | 'runs.resumeError.ruleMissingOrDisabled'
  | 'runs.resumeError.recordGone'
  // #5803: the rule's sheet is soft-deleted; nothing ran and the resume token was not consumed.
  | 'runs.resumeError.sheetDeleted'
  | 'runs.resumeError.executionGone'
  | 'runs.resumeError.suspensionCursorInvalid'
  | 'runs.resumeError.generic'
  // P3-4: whole-execution re-run button (distinct from Resume above, which only continues a
  // suspended step's remaining actions). Confirm dialog enumerates the consequences from data
  // already loaded on the row/detail (no extra fetch).
  | 'runs.rerun'
  | 'runs.rerunConfirmTitle'
  | 'runs.rerunConfirmRuleLabel'
  | 'runs.rerunConfirmSheetLabel'
  | 'runs.rerunConfirmActionsLabel'
  | 'runs.rerunConfirmFooter'
  | 'runs.rerunConfirmNoSheet'
  | 'runs.rerunConfirmUnknownActions'
  // Round-2 B3: the consequence list is NOT always derivable (a null/unusable ruleSnapshot on the
  // loaded detail). That case gets an honest "cannot enumerate" line plus a SECOND explicit
  // acknowledgement, never a boilerplate sentence that reads like a real enumeration.
  | 'runs.rerunUnknownActionsAckTitle'
  | 'runs.rerunUnknownActionsAckMessage'
  | 'runs.rerunUnknownActionsAckConfirm'
  | 'runs.rerunSuccessPrefix'
  | 'runs.rerunSuccessGeneric'
  | 'runs.rerunError.notFound'
  | 'runs.rerunError.notRetryable'
  | 'runs.rerunError.testRunNotRetryable'
  | 'runs.rerunError.missingTriggerEvent'
  | 'runs.rerunError.retryWindowExpired'
  | 'runs.rerunError.approvalAlreadyCreated'
  | 'runs.rerunError.ruleMissingOrDisabled'
  | 'runs.rerunError.ruleChanged'
  | 'runs.rerunError.ledgerEvidenceMissing'
  // #5803: the rule's sheet is soft-deleted; nothing ran or was recorded.
  | 'runs.rerunError.sheetDeleted'
  // 客户反馈 2026-09-24 #3 final review F2: every step was skipped because the trigger record is gone.
  | 'runs.rerunError.targetRecordMissing'
  // R-69 I6d r7: an integration execution whose run-time gates no longer hold, or a re-running admin without the
  // authority in the rule's tenant (retryExecution refusals 12-15).
  | 'runs.rerunError.integrationRunEventDisabled'
  | 'runs.rerunError.integrationRunFinishedCreatorUnauthorized'
  | 'runs.rerunError.integrationRunFinishedRetryUnauthorized'
  | 'runs.rerunError.runIntegrationJobRetryUnauthorized'
  | 'runs.rerunError.callConnectionDisabled'
  | 'runs.rerunError.callConnectionScheduleDisabled'
  | 'runs.rerunError.callConnectionUserUnauthorized'
  | 'runs.rerunError.callConnectionRuleNotRunnable'
  // Round-2 B5: the route's requireAdminRole() 403 body carries `code` BESIDE the string `error`,
  // so the shared normalizer keys the thrown error as `AccessDenied` and the raw English server
  // string would otherwise render verbatim in a zh session.
  | 'runs.rerunError.adminRequired'
  | 'runs.rerunError.generic'
  // W7 start_approval approval-result writeback pickers.
  | 'resultWriteback.title'
  | 'resultWriteback.hint'
  | 'resultWriteback.statusField'
  | 'resultWriteback.approverField'
  | 'resultWriteback.completedAtField'
  | 'resultWriteback.none'
  | 'resultWriteback.markUnknown'
  | 'resultWriteback.markIncompatible'
  // #5742 outcome → written-value mapping (optional; empty row = write the raw outcome literal).
  | 'resultWriteback.outcomeValuesTitle'
  | 'resultWriteback.outcomeValuesHint'
  | 'resultWriteback.onNonApproved'
  | 'resultWriteback.rawValuePrefix'
  | 'resultWriteback.outcome.approved'
  | 'resultWriteback.outcome.rejected'
  | 'resultWriteback.outcome.revoked'
  | 'resultWriteback.outcome.cancelled'
  | 'resultWriteback.markUnknownOption'
  | 'resultWriteback.optionMissingBlocker'

export const AUTOMATION_LABEL_KEYS: readonly AutomationLabelKey[] = [
  'log.title',
  'log.total',
  'log.success',
  'log.failed',
  'log.avgDuration',
  'log.refresh',
  'log.errorPrefix',
  'log.retry',
  'log.loading',
  'log.empty',
  'log.skipped',
  'log.statusSkipped',
  'log.reason.targetRecordMissing',
  'log.reason.targetRecordMissingNoop',
  'log.reason.backwriteTargetRecordMissing',
  'log.reason.dingtalkLinkHint',
  'log.reason.dingtalkLegacyNotLinked',
  'log.reason.emailTransportSimulated',
  'log.reason.emailTransportDisabled',
  'log.reason.emailNoRecipients',
  'support.copyPacket',
  'support.downloadJson',
  'support.clipboardUnavailable',
  'support.copied',
  'support.downloaded',
  'delivery.groupTitle',
  'delivery.personTitle',
  'delivery.loading',
  'delivery.emptyGroup',
  'delivery.emptyPerson',
  'delivery.inactiveUser',
  'delivery.dingtalkPrefix',
  'delivery.statusSkippedUnbound',
  'delivery.unboundReason',
  'delivery.userNotFound',
  'delivery.unnamedUser',
  'delivery.currentStatePrefix',
  'delivery.currentUserNotFound',
  'delivery.currentInactive',
  'delivery.currentNotLinked',
  'delivery.currentReachable',
  'editor.titleEdit',
  'editor.titleNew',
  'editor.name',
  'editor.namePlaceholder',
  'editor.value',
  'editor.save',
  'editor.saving',
  'editor.cancel',
  'editor.discardConfirm',
  'editor.discardConfirmTitle',
  'editor.discardConfirmButton',
  'editor.actions',
  'editor.actionStepHint',
  'editor.addField',
  'editor.addAction',
  'editor.moveUpTitle',
  'editor.moveDownTitle',
  'editor.removeActionTitle',
  'editor.modeForm',
  'editor.modeFlow',
  'editor.flowHint',
  'editor.flowTriggerBadge',
  'editor.flowTriggerEditTitle',
  'editor.flowConditionsGate',
  'editor.flowEmpty',
  'editor.flowConfigure',
  'editor.flowAddStep',
  'editor.flowAddStepMaxReached',
  'editor.flowAddStepIntegrationOnly',
  'editor.libraryTab',
  'editor.gatesTab',
  'editor.libraryHint',
  'editor.libraryLockedBadge',
  'editor.libraryComingSoon',
  'editor.libraryDescUpdateRecord',
  'editor.libraryDescCreateRecord',
  'editor.libraryDescDeleteRecord',
  'editor.libraryDescLockRecord',
  'editor.libraryDescSendWebhook',
  'editor.libraryDescSendNotification',
  'editor.libraryDescSendEmail',
  'editor.libraryDescDingTalkGroup',
  'editor.libraryDescDingTalkPerson',
  'editor.libraryDescDingTalkApprovalCard',
  'editor.libraryDescWaitForCallback',
  'editor.libraryDescConditionBranch',
  'editor.libraryDescParallelBranch',
  'editor.libraryDescStartApproval',
  'editor.libraryDescFwb',
  'editor.libraryDescRunIntegrationJob',
  'editor.libraryDescCallConnection',
  'editor.libraryComingConnectionCall',
  'editor.libraryComingFieldTransform',
  'editor.libraryComingCode',
  'editor.libraryComingK3Write',
  'editor.libraryComingReasonSLine',
  'editor.libraryComingReasonCode',
  'editor.libraryComingReasonK3Write',
  'editor.libraryLockUnsupported',
  'editor.libraryLockUnavailable',
  'editor.libraryLockFwbFlagOff',
  'editor.libraryLockFwbTrigger',
  'editor.libraryLockFwbOutcome',
  'editor.libraryLockRunJobSwitchOff',
  'editor.libraryLockRunJobTrigger',
  'editor.libraryLockRunJobSole',
  'editor.libraryLockCallConnectionSwitchOff',
  'editor.libraryLockCallConnectionTrigger',
  'editor.libraryLockCallConnectionSuspending',
  'editor.libraryDescTransformRecords',
  'editor.libraryLockTransformSwitchOff',
  'editor.libraryLockTransformStepOutputsOff',
  'editor.libraryLockTransformNeedsEarlier',
  'callConnection.sheetHint',
  'callConnection.disabled',
  'callConnection.stepOutputsOff',
  'callConnection.readLabel',
  'callConnection.readPlaceholder',
  'callConnection.choose',
  'callConnection.forbidden',
  'callConnection.listEmpty',
  'callConnection.listError',
  'callConnection.retry',
  'callConnection.selectedKept',
  'callConnection.groupOwn',
  'callConnection.groupShared',
  'callConnection.sharedReadNote',
  'callConnection.keyLabel',
  'callConnection.keyModeLiteral',
  'callConnection.keyModeReference',
  'callConnection.stepNameLabel',
  'callConnection.stepNameHint',
  'callConnection.stepNameRemove',
  'callConnection.intervalHint',
  'callConnection.cronHint',
  'callConnection.modeSingle',
  'callConnection.modeList',
  'callConnection.rowCount',
  'callConnection.unnamedRead',
  'callConnection.keyModeRow',
  'callConnection.rowSection',
  'callConnection.rowName',
  'callConnection.rowField',
  'callConnection.rowAdd',
  'callConnection.rowRemove',
  'callConnection.rowFieldUnavailable',
  'callConnection.rowPreviewOnly',
  'callConnection.scheduleOff',
  'callConnection.scheduleAndPreviewOff',
  'callConnection.writeBackFieldLocked',
  'callConnection.rowInputOff',
  'callConnection.writeBackSection',
  'callConnection.writeBackNote',
  'callConnection.writeBackColumn',
  'callConnection.writeBackField',
  'callConnection.writeBackAdd',
  'callConnection.writeBackOff',
  'callConnection.forEditors',
  'callConnection.forEditorsNote',
  'callConnection.continueOnError',
  'callConnection.continueOnErrorNote',
  'callConnection.continueOnErrorOff',
  'conditionBranch.stepRowCount',
  'conditionBranch.stepOff',
  'conditionBranch.continueNote',
  'conditionBranch.stepsOff',
  'conditionBranch.stepMissing',
  'reshape.disabledCall',
  'reshape.disabledStepOutputs',
  'reshape.fromLabel',
  'reshape.fromPlaceholder',
  'reshape.stepNameLabel',
  'reshape.stepNameHint',
  'reshape.withRow',
  'reshape.fill',
  'reshape.sourceLabel',
  'reshape.sourceNone',
  'reshape.targetLabel',
  'reshape.fnAdd',
  'reshape.fnUp',
  'reshape.fnDown',
  'reshape.fnRemove',
  'reshape.fnUnknown',
  'reshape.defaultLabel',
  'reshape.defaultOmit',
  'reshape.literalText',
  'reshape.literalNumber',
  'reshape.literalYes',
  'reshape.literalNo',
  'reshape.literalEmpty',
  'reshape.dateFormat',
  'reshape.date',
  'reshape.dateTime',
  'reshape.dateHint',
  'reshape.dictFrom',
  'reshape.dictTo',
  'reshape.dictAdd',
  'reshape.dictRemove',
  'reshape.dictFallback',
  'reshape.dictFallbackOmit',
  'reshape.concatFields',
  'reshape.concatSeparator',
  'reshape.concatCurrent',
  'reshape.concatValues',
  'reshape.concatValueAdd',
  'reshape.rowAdd',
  'reshape.rowRemove',
  'reshape.needsEarlier',
  'editor.gatesHint',
  'editor.gatesStateOn',
  'editor.gatesStateOff',
  'editor.gatesRunAction',
  'editor.gatesRunActionNote',
  'editor.gatesRunEvent',
  'editor.gatesFwb',
  'editor.gatesOutbound',
  'editor.gatesOutboundNote',
  'editor.gatesRuleState',
  'editor.gatesRuleNew',
  'editor.gatesRuleStateNote',
  'editor.gatesSave',
  'editor.gatesSaveNote',
  'editor.executionModeLabel',
  'editor.executionModeHint',
  'editor.executionModeRequiredHint',
  'editor.advancedSection',
  'editor.saveBlockedTitle',
  'trigger.title',
  'trigger.watchField',
  'trigger.selectField',
  'trigger.condition',
  'trigger.preset',
  'trigger.cronExpression',
  'trigger.intervalMinutes',
  'condition.title',
  'condition.optional',
  'condition.and',
  'condition.or',
  'condition.group',
  'condition.addNestedCondition',
  'condition.addNestedGroup',
  'condition.removeGroupTitle',
  'condition.selectField',
  'condition.selectValue',
  'condition.addCondition',
  'condition.addGroup',
  'condition.removeConditionTitle',
  'condition.selectFieldFirst',
  'condition.booleanTrue',
  'condition.booleanFalse',
  'condition.pickDate',
  'condition.pickPeople',
  'condition.pickRecords',
  'condition.removeValueTitle',
  'condition.fieldMissing',
  'actionConfig.targetSheetId',
  'actionConfig.sheetIdPlaceholder',
  'actionConfig.targetSheetManualToggle',
  'actionConfig.targetSheetUseListToggle',
  'actionConfig.fieldIdPlaceholder',
  'actionConfig.url',
  'actionConfig.method',
  'actionConfig.userId',
  'actionConfig.message',
  'actionConfig.notificationMessagePlaceholder',
  'actionConfig.recipients',
  'actionConfig.recipientsPlaceholder',
  'actionConfig.recipientSearch',
  'actionConfig.recipientSearchPlaceholder',
  'actionConfig.recipientSearching',
  'actionConfig.recipientNoMatch',
  'actionConfig.recipientUnresolved',
  'actionConfig.recipientRemove',
  'actionConfig.recipientInactive',
  'actionConfig.recipientIdsManual',
  'actionConfig.recipientIdsManualPlaceholder',
  'actionConfig.emailRecipientsHint',
  'actionConfig.subjectTemplate',
  'actionConfig.emailSubjectPlaceholder',
  'actionConfig.bodyTemplate',
  'actionConfig.emailBodyPlaceholder',
  // Cross-base CREATE copy (#5756 follow-up). Listed here — unlike the older
  // `crossBaseTarget*`/`deleteRecord*` keys, which predate this list and are still missing from it —
  // so meta-automation-labels.spec.ts's "fully readable in both locales" loop actually covers them.
  'actionConfig.crossBaseCreateTargetWarning',
  'actionConfig.crossBaseCreateTargetIncomplete',
  'actionConfig.crossBaseCreateSheetScoped',
  'actionConfig.lockRecord',
  'actionConfig.waitForCallbackHint',
  'conditionBranch.readOnly',
  'conditionBranch.hint',
  'conditionBranch.hintRead',
  'conditionBranch.hintReadAndTransform',
  'conditionBranch.key',
  'conditionBranch.label',
  'conditionBranch.value',
  'conditionBranch.userIds',
  'conditionBranch.message',
  'conditionBranch.addField',
  'conditionBranch.addAction',
  'conditionBranch.addBranch',
  'conditionBranch.default',
  'conditionBranch.addDefault',
  'parallelBranch.readOnly',
  'parallelBranch.hint',
  'parallelBranch.key',
  'parallelBranch.label',
  'parallelBranch.value',
  'parallelBranch.userIds',
  'parallelBranch.message',
  'parallelBranch.addField',
  'parallelBranch.addAction',
  'parallelBranch.addBranch',
  'mergeRows.label',
  'mergeRows.hint',
  'mergeRows.title',
  'mergeRows.titlePlaceholder',
  'mergeRows.defaultTitle',
  'mergeRows.titleTemplateError',
  'mergeRows.titleLengthError',
  'mergeRows.view',
  'mergeRows.missingView',
  'mergeRows.needView',
  'mergeRows.needMessage',
  'mergeRows.quiet',
  'mergeRows.maxWait',
  'mergeRows.quietError',
  'mergeRows.maxWaitError',
  'mergeRows.triggerError',
  'mergeRows.stepError',
  'mergeRows.configError',
  'mergeRows.preview',
  'mergeRows.simulated',
  'mergeRows.groupPreview',
  'mergeRows.groupVisibility',
  'mergeApproval.short',
  'mergeApproval.label',
  'mergeApproval.hint',
  'mergeApproval.only',
  'mergeApproval.creator',
  'mergeApproval.repeat',
  'mergeApproval.workflow',
  'mergeApproval.reselect',
  'mergeApproval.limit',
  'mergeApproval.unavailable',
  'mergeApproval.noWorkflow',
  'mergeApproval.loadError',
  'mergeApproval.triggerError',
  'mergeApproval.configError',
  'mergeApproval.simulated',
  'testRun.warning',
  'testRun.confirmSuffix',
  'testRun.confirmTitle',
  'testRun.unsavedHint',
  'testRun.savedDirtyHint',
  'testRun.button',
  'testRun.running',
  'manager.title',
  'manager.quickEditTitle',
  'manager.quickNewTitle',
  'manager.action',
  'manager.targetField',
  'manager.newValuePlaceholder',
  'manager.update',
  'manager.create',
  'manager.newAutomation',
  'manager.quickLegacyForm',
  'manager.loading',
  'manager.empty',
  'manager.recipeSectionTitle',
  'manager.recipeOrBlank',
  'recipe.createdNotifyTitle',
  'recipe.createdNotifyDesc',
  'recipe.updatedNotifyTitle',
  'recipe.updatedNotifyDesc',
  'recipe.fieldChangedUpdateTitle',
  'recipe.fieldChangedUpdateDesc',
  'recipe.stockPrepDailyPullTitle',
  'recipe.stockPrepDailyPullDesc',
  'recipe.stockPrepDailyPullLocked',
  'recipe.stockPrepPullFailedAlertTitle',
  'recipe.stockPrepPullFailedAlertDesc',
  'recipe.stockPrepPullFailedAlertLocked',
  'recipe.stockPrepPullFailedAlertMessage',
  'recipe.externalLookupFillTitle',
  'recipe.externalLookupFillDesc',
  'recipe.scheduledReadNotifyTitle',
  'recipe.scheduledReadNotifyDesc',
  'recipe.scheduledReadNotifyMessage',
  'recipe.dateReminderTitle',
  'recipe.dateReminderDesc',
  'recipe.dateReminderMessage',
  'recipe.templateLockedMissing',
  'manager.enabled',
  'manager.disabled',
  'manager.forEditors',
  'manager.deletedTriggerSkipNotice',
  'manager.allowedAudiencePrefix',
  'manager.statOk',
  'manager.statFail',
  'manager.lastRunNone',
  'manager.edit',
  'manager.viewLogs',
  'manager.viewFlow',
  'manager.templatesOpen',
  'manager.trainingTitle',
  'manager.trainingDescription',
  'manager.templatesTitle',
  'manager.templatesHint',
  'manager.templateLockedBadge',
  'flowHistory.title',
  'flowHistory.hint',
  'flowHistory.loading',
  'flowHistory.empty',
  'flowHistory.loadFailed',
  'flowHistory.retry',
  'flowHistory.triggeredBy',
  'flowHistory.stepTotal',
  'flowHistory.stepStatus.success',
  'flowHistory.stepStatus.failed',
  'flowHistory.stepStatus.skipped',
  'flowHistory.stepStatus.simulated',
  'flowHistory.overlayShown',
  'flowHistory.ruleChanged',
  'flowHistory.noSteps',
  'flowHistory.clear',
  'manager.viewDeliveries',
  'manager.delete',
  'manager.deleteConfirmTitle',
  'manager.cardPublicForm',
  'manager.cardInternalProcessing',
  'manager.cardOpenPublicForm',
  'manager.cardOpenInternalView',
  'manager.testRunning',
  'manager.testRunningDingTalkWarning',
  'manager.testRunAtLeastOneActionFailed',
  'manager.testRunBranchNeedsRead',
  'manager.testRunDingTalkSimulatedNote',
  'manager.testRunError.forbidden',
  'manager.testRunError.unauthenticated',
  'manager.testRunError.sheetDeleted',
  'manager.testRunError.notFound',
  'manager.testRunError.ruleNotFound',
  'manager.testRunError.serviceUnavailable',
  'manager.testRunError.permissionCheckFailed',
  'manager.testRunError.invalidMode',
  'manager.testRunError.confirmSideEffectsRequired',
  'manager.testRunError.sampleRecordRequired',
  'manager.testRunError.invalidRecordId',
  'manager.testRunError.sampleRecordReadFailed',
  'manager.testRunError.sampleRecordDataInvalid',
  'manager.testRunError.invalidOperationId',
  'manager.testRunError.actionUnsupported',
  'manager.testRunError.recordWriteProtectionDisabled',
  'manager.testRunError.outboundProtectionDisabled',
  'manager.testRunError.failed',
  'manager.testRunError.generic',
  'dingtalk.preset',
  'dingtalk.addGroups',
  'dingtalk.addGroupOption',
  'dingtalk.groupsRegisteredHint',
  'dingtalk.noGroupsAvailable',
  'dingtalk.remove',
  'dingtalk.recordGroupFieldPaths',
  'dingtalk.recordGroupFieldPathHint',
  'dingtalk.pickGroupField',
  'dingtalk.pickFieldOption',
  'dingtalk.searchUsersOrGroups',
  'dingtalk.searchUsersOrGroupsPlaceholder',
  'dingtalk.searchingUsersOrGroups',
  'dingtalk.noMatchingUsersOrGroups',
  'dingtalk.recipientSearchScopeHint',
  'dingtalk.openGroupSettings',
  'dingtalk.reloadGroups',
  'dingtalk.inactiveUsersCannotBeAdded',
  'dingtalk.recipientMissing',
  'dingtalk.recipientInactive',
  'dingtalk.recipientNotLinked',
  'dingtalk.recipientChecking',
  'dingtalk.recipientOutsideMemberList',
  'dingtalk.saveNoticeChecking',
  'dingtalk.saveNoticeSaved',
  'dingtalk.recipientCheckFailed',
  'dingtalk.saveNoticeUnchecked',
  'log.openPersonDeliveries',
  'dingtalk.localUserIds',
  'dingtalk.localUserIdsPlaceholder',
  'dingtalk.memberGroupIds',
  'dingtalk.memberGroupIdsPlaceholder',
  'dingtalk.recordRecipientFieldPaths',
  'dingtalk.recordRecipientFieldPathPlaceholder',
  'dingtalk.pickRecipientField',
  'dingtalk.chooseUserFieldOption',
  'dingtalk.recordRecipientFieldPathHint',
  'dingtalk.recordMemberGroupFieldPaths',
  'dingtalk.recordMemberGroupFieldPathPlaceholder',
  'dingtalk.pickMemberGroupField',
  'dingtalk.chooseMemberGroupFieldOption',
  'dingtalk.recordMemberGroupFieldPathHint',
  'dingtalk.titleTemplate',
  'dingtalk.titleTemplatePlaceholder',
  'dingtalk.bodyTemplate',
  'dingtalk.bodyTemplatePlaceholder',
  'dingtalk.templateTokens',
  'dingtalk.publicFormView',
  'dingtalk.noPublicFormLinkOption',
  'dingtalk.internalProcessingView',
  'dingtalk.noInternalLinkOption',
  'dingtalk.noInternalLink',
  'dingtalk.messageSummary',
  'dingtalk.groups',
  'dingtalk.recordGroups',
  'dingtalk.recipients',
  'dingtalk.recordRecipients',
  'dingtalk.recordMemberGroups',
  'dingtalk.noGroupsSelected',
  'dingtalk.noRecipientsSelected',
  'dingtalk.noDynamicGroupField',
  'dingtalk.noDynamicRecipientField',
  'dingtalk.noDynamicMemberGroupField',
  'dingtalk.renderedTitle',
  'dingtalk.renderedBody',
  'dingtalk.noTitleTemplate',
  'dingtalk.noBodyTemplate',
  'dingtalk.noRenderedTitle',
  'dingtalk.noRenderedBody',
  'dingtalk.copy',
  'dingtalk.copied',
  'dingtalk.publicForm',
  'dingtalk.publicFormAccess',
  'dingtalk.allowedAudience',
  'dingtalk.internalProcessing',
  'dingtalk.noPublicFormLink',
  'dingtalk.allowedAudienceUnavailable',
  'dingtalk.viewUnavailable',
  'dingtalk.selectedViewNotForm',
  'dingtalk.publicFormNotConfigured',
  'dingtalk.publicFormDisabled',
  'dingtalk.publicFormMissingToken',
  'dingtalk.publicFormExpired',
  'error.loadGroupDeliveries',
  'error.loadPersonDeliveries',
  'error.loadRules',
  'error.createRule',
  'error.updateRule',
  'error.ruleChanged',
  'error.deleteRule',
  'error.saveFailed',
  'error.unknown',
  'status.all',
  'status.success',
  'status.failed',
  'status.skipped',
  'status.outcomeUnknown',
  'status.running',
  'status.resolved',
  'status.queued',
  'status.suspended',
  'status.rejected',
  'status.errored',
  'runs.title',
  'runs.subtitle',
  'runs.adminOnly',
  'runs.sheetFilter',
  'runs.triggerEvent',
  'runs.ruleSnapshot',
  'runs.steps',
  'runs.branchStep',
  'runs.parallelBranchStep',
  'runs.selectedBranch',
  'runs.branchNoMatch',
  'runs.parallelJoinAll',
  'runs.loadingDetail',
  'runs.resume',
  'runs.resumeConfirm',
  'runs.resumeConfirmTitle',
  'runs.resumeError.notFound',
  'runs.resumeError.alreadyResumed',
  'runs.resumeError.ruleChanged',
  'runs.resumeError.ruleMissingOrDisabled',
  'runs.resumeError.recordGone',
  'runs.resumeError.sheetDeleted',
  'runs.resumeError.executionGone',
  'runs.resumeError.suspensionCursorInvalid',
  'runs.resumeError.generic',
  'runs.rerun',
  'runs.rerunConfirmTitle',
  'runs.rerunConfirmRuleLabel',
  'runs.rerunConfirmSheetLabel',
  'runs.rerunConfirmActionsLabel',
  'runs.rerunConfirmFooter',
  'runs.rerunConfirmNoSheet',
  'runs.rerunConfirmUnknownActions',
  'runs.rerunUnknownActionsAckTitle',
  'runs.rerunUnknownActionsAckMessage',
  'runs.rerunUnknownActionsAckConfirm',
  'runs.rerunSuccessPrefix',
  'runs.rerunSuccessGeneric',
  'runs.rerunError.notFound',
  'runs.rerunError.notRetryable',
  'runs.rerunError.testRunNotRetryable',
  'runs.rerunError.missingTriggerEvent',
  'runs.rerunError.retryWindowExpired',
  'runs.rerunError.approvalAlreadyCreated',
  'runs.rerunError.ruleMissingOrDisabled',
  'runs.rerunError.ruleChanged',
  'runs.rerunError.ledgerEvidenceMissing',
  'runs.rerunError.sheetDeleted',
  'runs.rerunError.targetRecordMissing',
  'runs.rerunError.integrationRunEventDisabled',
  'runs.rerunError.integrationRunFinishedCreatorUnauthorized',
  'runs.rerunError.integrationRunFinishedRetryUnauthorized',
  'runs.rerunError.runIntegrationJobRetryUnauthorized',
  'runs.rerunError.callConnectionDisabled',
  'runs.rerunError.callConnectionScheduleDisabled',
  'runs.rerunError.callConnectionUserUnauthorized',
  'runs.rerunError.callConnectionRuleNotRunnable',
  'runs.rerunError.adminRequired',
  'runs.rerunError.generic',
  'resultWriteback.title',
  'resultWriteback.hint',
  'resultWriteback.statusField',
  'resultWriteback.approverField',
  'resultWriteback.completedAtField',
  'resultWriteback.none',
  'resultWriteback.markUnknown',
  'resultWriteback.markIncompatible',
  'resultWriteback.outcomeValuesTitle',
  'resultWriteback.outcomeValuesHint',
  'resultWriteback.onNonApproved',
  'resultWriteback.rawValuePrefix',
  'resultWriteback.outcome.approved',
  'resultWriteback.outcome.rejected',
  'resultWriteback.outcome.revoked',
  'resultWriteback.outcome.cancelled',
  'resultWriteback.markUnknownOption',
  'resultWriteback.optionMissingBlocker',
]

const LABELS: Record<AutomationLabelKey, { en: string; zh: string }> = {
  'log.title': { en: 'Execution Logs', zh: '执行日志' },
  'log.total': { en: 'Total', zh: '总计' },
  'log.success': { en: 'Success', zh: '成功' },
  'log.failed': { en: 'Failed', zh: '失败' },
  'log.avgDuration': { en: 'Avg duration', zh: '平均耗时' },
  'log.refresh': { en: 'Refresh', zh: '刷新' },
  'log.errorPrefix': { en: 'Failed to load logs:', zh: '加载日志失败：' },
  'log.retry': { en: 'Retry', zh: '重试' },
  'log.loading': { en: 'Loading logs...', zh: '正在加载日志...' },
  'log.empty': { en: 'No execution logs found.', zh: '暂无执行日志。' },
  // Stats-bar column (capitalised like Total / Success / Failed) and the run/step badge + filter wording.
  'log.skipped': { en: 'Skipped', zh: '已跳过' },
  'log.statusSkipped': { en: 'skipped', zh: '已跳过' },
  // Values-free reason codes (automation-executor.ts TARGET_RECORD_MISSING_SKIP_REASON). The skipped step:
  'log.reason.targetRecordMissing': {
    en: 'The trigger record no longer exists; skipped (nothing was changed).',
    zh: '触发记录已不存在，已跳过（未做任何修改）',
  },
  // …the update_record no-op, which keeps its `success` status (so it does not say "skipped"):
  'log.reason.targetRecordMissingNoop': {
    en: 'The trigger record no longer exists; nothing was changed.',
    zh: '触发记录已不存在，未做任何修改',
  },
  // …and a same-base approval-result writeback whose record was gone (`backwriteSkipped`):
  'log.reason.backwriteTargetRecordMissing': {
    en: 'Approval result not written back: the trigger record no longer exists (nothing was changed).',
    zh: '审批结果未写回：触发记录已不存在（未做任何修改）',
  },
  // 客户反馈 2026-10-21 (a): the fixed "what to do" after a DingTalk person-message recipient count.
  'log.reason.dingtalkLinkHint': {
    en: 'Each member must be linked to DingTalk in the directory and sign in with DingTalk once.',
    zh: '成员需要先在目录中绑定钉钉账号，并用钉钉登录一次。',
  },
  // 客户反馈 2026-10-21 item 1 follow-up: replaces the pre-#6481 step error that listed the raw user ids.
  'log.reason.dingtalkLegacyNotLinked': {
    en: 'Some recipients were not linked to DingTalk (older record; the users are not listed).',
    zh: '有收件人未绑定钉钉（旧记录，未列出具体用户）。',
  },
  // Delivery-result truthfulness (automation-executor send_email, reason tokens from
  // notification-delivery-outcome.ts): the step made NO send, so it is skipped — not success, not a failure.
  'log.reason.emailTransportSimulated': {
    en: 'Email not sent: the email transport is in simulation mode (development); nothing was delivered.',
    zh: '邮件未发送：邮件通道处于模拟模式（开发环境），未实际投递。',
  },
  'log.reason.emailTransportDisabled': {
    en: 'Email not sent: the email transport is disabled.',
    zh: '邮件未发送：邮件通道已禁用。',
  },
  'log.reason.emailNoRecipients': {
    en: 'Email not sent: no email recipient to deliver to.',
    zh: '邮件未发送：没有可投递的邮件收件人。',
  },
  'support.copyPacket': { en: 'Copy redacted packet', zh: '复制脱敏包' },
  'support.downloadJson': { en: 'Download JSON', zh: '下载 JSON' },
  'support.clipboardUnavailable': { en: 'Clipboard unavailable', zh: '剪贴板不可用' },
  'support.copied': { en: 'Redacted packet copied.', zh: '已复制脱敏包。' },
  'support.downloaded': { en: 'Redacted JSON downloaded.', zh: '已下载脱敏 JSON。' },
  'delivery.groupTitle': { en: 'DingTalk Group Deliveries', zh: '钉钉群投递记录' },
  'delivery.personTitle': { en: 'DingTalk Person Deliveries', zh: '钉钉个人投递记录' },
  'delivery.loading': { en: 'Loading deliveries...', zh: '正在加载投递记录...' },
  'delivery.emptyGroup': { en: 'No DingTalk group deliveries found.', zh: '暂无钉钉群投递记录。' },
  'delivery.emptyPerson': { en: 'No DingTalk person deliveries found.', zh: '暂无钉钉个人投递记录。' },
  'delivery.inactiveUser': { en: 'Inactive user', zh: '已停用用户' },
  'delivery.dingtalkPrefix': { en: 'DingTalk', zh: '钉钉' },
  'delivery.statusSkippedUnbound': { en: 'Skipped / unbound', zh: '跳过 / 未绑定' },
  'delivery.unboundReason': { en: 'DingTalk account is not linked or user is inactive', zh: '钉钉账号未绑定或用户已停用' },
  // Review round 2: identity text in the person delivery viewer describes the user record NOW.
  'delivery.userNotFound': { en: 'No user with this ID', zh: '未找到该用户' },
  'delivery.unnamedUser': { en: 'Unnamed user', zh: '未命名用户' },
  // Codex review P2: a skipped row keeps its stored (historical) reason; the user's state today is a separate,
  // explicitly labelled line — never presented as the cause at send time.
  'delivery.currentStatePrefix': { en: 'Current state: ', zh: '当前状态：' },
  'delivery.currentUserNotFound': { en: 'no user with this ID', zh: '找不到该用户' },
  'delivery.currentInactive': { en: 'inactive', zh: '已停用' },
  'delivery.currentNotLinked': { en: 'not linked to DingTalk', zh: '未绑定钉钉' },
  'delivery.currentReachable': { en: 'active and linked to DingTalk', zh: '已启用且已绑定钉钉' },
  'editor.titleEdit': { en: 'Edit Automation Rule', zh: '编辑自动化规则' },
  'editor.titleNew': { en: 'New Automation Rule', zh: '新建自动化规则' },
  'editor.name': { en: 'Name', zh: '名称' },
  'editor.namePlaceholder': { en: 'Automation name', zh: '自动化名称' },
  'editor.value': { en: 'Value', zh: '值' },
  'editor.save': { en: 'Save', zh: '保存' },
  'editor.saving': { en: 'Saving...', zh: '正在保存...' },
  'editor.cancel': { en: 'Cancel', zh: '取消' },
  'editor.discardConfirm': {
    en: 'You have unsaved changes; closing will discard them. Continue?',
    zh: '有未保存的更改，关闭将丢弃这些更改。是否继续？',
  },
  'editor.discardConfirmTitle': { en: 'Discard changes?', zh: '放弃更改？' },
  'editor.discardConfirmButton': { en: 'Discard', zh: '放弃' },
  'editor.actions': { en: 'Actions', zh: '动作' },
  'editor.actionStepHint': { en: '(1-3 steps)', zh: '（1-3 步）' },
  'editor.addField': { en: '+ Field', zh: '+ 字段' },
  'editor.addAction': { en: '+ Add action', zh: '+ 添加动作' },
  'editor.moveUpTitle': { en: 'Move up', zh: '上移' },
  'editor.moveDownTitle': { en: 'Move down', zh: '下移' },
  'editor.removeActionTitle': { en: 'Remove action', zh: '移除动作' },
  'editor.modeForm': { en: 'Form', zh: '表单' },
  'editor.modeFlow': { en: 'Flow', zh: '流程' },
  'editor.flowHint': { en: 'Steps run top-down. Reorder or remove them here; use Configure to edit a step.', zh: '按执行顺序自上而下显示。可在此调整顺序或删除；点「配置」编辑步骤。' },
  'editor.flowTriggerBadge': { en: 'Trigger', zh: '触发' },
  'editor.flowTriggerEditTitle': { en: 'Edit the trigger in Form', zh: '在表单中编辑触发' },
  'editor.flowConditionsGate': { en: 'Continues only when the rule conditions match', zh: '满足规则条件才继续' },
  'editor.flowEmpty': { en: 'No steps yet', zh: '还没有步骤' },
  'editor.flowConfigure': { en: 'Configure', zh: '配置' },
  'editor.flowAddStep': { en: '+ Add step', zh: '+ 添加步骤' },
  'editor.flowAddStepMaxReached': { en: 'A rule has at most 3 steps', zh: '一条规则最多 3 个步骤' },
  'editor.flowAddStepIntegrationOnly': { en: 'Run integration job must be the rule\'s only step', zh: '「运行集成任务」必须是规则唯一的步骤' },
  'editor.libraryTab': { en: 'Node library', zh: '节点库' },
  'editor.gatesTab': { en: 'Go-live gates', zh: '上线门' },
  'editor.libraryHint': { en: 'Pick a type to add a step, the same as adding an action in Form and choosing that type. Locked entries say why.', zh: '点选一个类型即添加一步，等同于在表单里「添加动作」后选这个类型。锁着的写明原因。' },
  'editor.libraryLockedBadge': { en: 'Locked', zh: '未开放' },
  'editor.libraryComingSoon': { en: 'Coming later', zh: '即将开放' },
  'editor.libraryDescUpdateRecord': { en: 'Write values into record fields', zh: '把值写进记录的字段' },
  'editor.libraryDescCreateRecord': { en: 'Create a record in a sheet', zh: '在表里新建一条记录' },
  'editor.libraryDescDeleteRecord': { en: 'Delete the trigger record', zh: '删除触发记录' },
  'editor.libraryDescLockRecord': { en: 'Lock the record against edits', zh: '锁定记录，禁止再编辑' },
  'editor.libraryDescSendWebhook': { en: 'Send an HTTP request to an external address', zh: '向外部地址发 HTTP 请求' },
  'editor.libraryDescSendNotification': { en: 'Send an in-app notification to members', zh: '给成员发站内通知' },
  'editor.libraryDescSendEmail': { en: 'Send an email', zh: '发送邮件' },
  'editor.libraryDescDingTalkGroup': { en: 'Post a message to a DingTalk group', zh: '发消息到钉钉群' },
  'editor.libraryDescDingTalkPerson': { en: 'Send a DingTalk work notice to people', zh: '给个人发钉钉工作通知' },
  'editor.libraryDescDingTalkApprovalCard': { en: 'Push the approval task as a DingTalk card', zh: '把审批待办推成钉钉卡片' },
  'editor.libraryDescWaitForCallback': { en: 'Suspend until an external callback arrives', zh: '挂起，等外部回调后继续' },
  'editor.libraryDescConditionBranch': { en: 'Take one branch by condition', zh: '按条件走其中一个分支' },
  'editor.libraryDescParallelBranch': { en: 'Run several branches side by side', zh: '多个分支同时执行' },
  'editor.libraryDescStartApproval': { en: 'Start an approval from a template', zh: '用审批模板发起审批' },
  'editor.libraryDescFwb': { en: 'Create a record from approved form values', zh: '把审批通过的表单值写成新记录' },
  'editor.libraryDescRunIntegrationJob': { en: 'Run an integration job (dry run only)', zh: '运行集成作业（只试算）' },
  'editor.libraryDescCallConnection': { en: 'Read one approved external source on a schedule, for later steps to use', zh: '按计划读取一份已批准的外部数据，供后面的步骤使用' },
  'editor.libraryComingConnectionCall': { en: 'Call a connection (approved named operations only)', zh: '调用连接（只调已批准的具名操作）' },
  'editor.libraryComingFieldTransform': { en: 'Field transform', zh: '字段转换' },
  'editor.libraryComingCode': { en: 'Code node', zh: '代码节点' },
  'editor.libraryComingK3Write': { en: 'K3 write-back', zh: 'K3 写回' },
  'editor.libraryComingReasonSLine': { en: 'S line (ADR #6914) not merged yet', zh: 'S 线（ADR #6914）未合入' },
  'editor.libraryComingReasonCode': { en: 'Not in this phase (frozen baseline v2.3 :738)', zh: '不在本期（冻结基线 v2.3 :738）' },
  'editor.libraryComingReasonK3Write': { en: 'Permanently forbidden', zh: '永久禁止' },
  'editor.libraryLockUnsupported': { en: 'This type cannot be newly chosen', zh: '该类型当前不可新选' },
  'editor.libraryLockUnavailable': { en: 'Not available for this rule', zh: '当前规则不可选此类型' },
  'editor.libraryLockFwbFlagOff': { en: 'The approval writeback switch is off (approvalFwbWriteback)', zh: '审批回写开关未开（approvalFwbWriteback）' },
  'editor.libraryLockFwbTrigger': { en: 'Only on the approval.completed trigger', zh: '只能用于「审批完成」触发' },
  'editor.libraryLockFwbOutcome': { en: 'Supports the approved outcome only: set completion outcomes to approved only', zh: '只支持「通过」结果：把完成结果改为仅通过' },
  'editor.libraryLockRunJobSwitchOff': { en: 'The run-integration-job switch is off (integrationAutomationRunAction)', zh: '运行集成任务开关未开（integrationAutomationRunAction）' },
  'editor.libraryLockRunJobTrigger': { en: 'Only on a scheduled (cron) trigger', zh: '只能用于「定时（cron）」触发' },
  'editor.libraryLockRunJobSole': { en: 'Must be the rule\'s only step: remove the other steps first', zh: '必须是规则唯一的步骤：先删除其他步骤' },
  'editor.libraryLockCallConnectionSwitchOff': { en: 'Read an external connection is switched off (integrationAutomationCallConnection)', zh: '本部署没有开启「读取外部连接」（integrationAutomationCallConnection）' },
  'editor.libraryLockCallConnectionTrigger': { en: 'Only on a clock schedule or a timed interval', zh: '只能用在按钟点或按间隔的定时触发上' },
  'editor.libraryLockCallConnectionSuspending': { en: 'Cannot share a rule with start approval or wait for callback', zh: '不能和发起审批或等待回调放在同一条规则里' },
  'editor.libraryDescTransformRecords': { en: 'Turn the rows an earlier step read into the columns you name', zh: '把前面读到的数据整理成你指定的列' },
  'editor.libraryLockTransformSwitchOff': { en: 'Reading an external connection is switched off, so reshaping those rows is not offered (integrationAutomationCallConnection)', zh: '本部署没有开启「读取外部连接」，所以不能加「转换读到的数据」（integrationAutomationCallConnection）' },
  'editor.libraryLockTransformStepOutputsOff': { en: 'Step results are off, so reshaping those rows is not offered (automationStepOutputs)', zh: '本部署没有开步骤结果，所以不能加「转换读到的数据」（automationStepOutputs）' },
  'editor.libraryLockTransformNeedsEarlier': { en: 'Choose an earlier named read or conversion. This cannot be the first action or run in a parallel branch.', zh: '前面要有起了名的读取或转换。不能是第一个动作，也不能放进并行分支。' },
  'callConnection.sheetHint': { en: 'A rule with a read step can only be on a registered, active project sheet of this organization.', zh: '带读取步骤的规则只能放在本组织已登记、在用的项目表上。' },
  'callConnection.disabled': { en: 'This deployment has not enabled reading an external connection. The action stays as it was, and the rule cannot be saved.', zh: '本部署没有开启「读取外部连接」。这条规则里的动作会原样显示，但不能保存。' },
  'callConnection.stepOutputsOff': { en: 'Step results are off on this deployment. The step name and any number taken from an earlier step stay as they are, and the rule cannot be saved.', zh: '本部署没有开步骤结果。步骤名和用前面步骤填的编号都先留着，但不能保存。' },
  'callConnection.readLabel': { en: 'Approved read', zh: '已批准的读取' },
  'callConnection.readPlaceholder': { en: 'Choose an approved read', zh: '请选择一个已批准的读取' },
  'callConnection.choose': { en: 'Choose', zh: '请选择' },
  'callConnection.forbidden': { en: 'You cannot see read configurations. Ask an integration administrator.', zh: '你看不到读取配置，请联系集成管理员。' },
  'callConnection.listEmpty': {
    en: 'This workspace has no approved read of a database yet. Add one in the data workbench and approve it first.',
    zh: '这个工作区还没有已批准的数据库读取。请先在数据工厂里新建并批准一个。',
  },
  'callConnection.listError': { en: 'The list of reads did not load. Try again.', zh: '读取列表暂时没取到，可以再试一次。' },
  'callConnection.retry': { en: 'Try again', zh: '再试一次' },
  'callConnection.selectedKept': { en: 'The selected read', zh: '已选择的读取' },
  'callConnection.groupOwn': { en: 'My connections', zh: '我的连接' },
  'callConnection.groupShared': { en: 'Shared by others', zh: '他人共享' },
  'callConnection.sharedReadNote': {
    en: 'Reads use the connection owner\'s database account. If the rule was created by someone else, it stops when the owner stops sharing the connection.',
    zh: '读取时使用连接所有者的数据库账号。规则的创建人不是连接所有者时，对方取消共享后这条规则会停止。',
  },
  'callConnection.keyLabel': { en: 'Number', zh: '编号' },
  'callConnection.keyModeLiteral': { en: 'Type it in', zh: '直接填写' },
  'callConnection.keyModeReference': { en: 'Use an earlier step\'s result', zh: '用前面步骤的结果' },
  'callConnection.stepNameLabel': { en: 'Step name', zh: '步骤名' },
  'callConnection.stepNameHint': { en: 'Later steps can use this name to take this step\'s result. Start with a letter; at most 32 letters, digits or underscores.', zh: '后面的步骤可以用这个名字取这一步的结果。以字母开头，最长 32 位，只含字母、数字和下划线。' },
  'callConnection.stepNameRemove': { en: 'Remove the name', zh: '去掉名称' },
  'callConnection.intervalHint': { en: 'Read an external connection waits at least 15 minutes between runs. A shorter gap cannot be saved.', zh: '读取外部连接两次运行至少隔 15 分钟。间隔更短时不能保存。' },
  'callConnection.cronHint': { en: 'On a clock schedule, runs must be at least 15 minutes apart. Once an hour is fine; every 5 minutes is not.', zh: '按钟点运行时，相邻两次至少隔 15 分钟。例如每小时一次可以，每 5 分钟一次不行。' },
  'callConnection.modeSingle': { en: 'One record', zh: '单条' },
  'callConnection.modeList': { en: 'A list', zh: '列表' },
  'callConnection.rowCount': { en: 'Row count', zh: '行数' },
  'callConnection.unnamedRead': { en: 'Unnamed read', zh: '未命名的读取' },
  'callConnection.keyModeRow': { en: 'Use the picked row', zh: '用点选的那一行' },
  'callConnection.rowSection': { en: 'For a preview, use the picked row', zh: '预览时用点选的那一行' },
  'callConnection.rowName': { en: 'Name', zh: '名称' },
  'callConnection.rowField': { en: 'Field on this sheet', zh: '本表字段' },
  'callConnection.rowAdd': { en: 'Add a column', zh: '加一列' },
  'callConnection.rowRemove': { en: 'Remove', zh: '去掉' },
  'callConnection.rowFieldUnavailable': { en: 'Unavailable field', zh: '不可用的字段' },
  'callConnection.scheduleOff': { en: 'Scheduled reads are turned off on this deployment. The rule is saved switched off; use the preview to read.', zh: '本部署没有开启定时读取。规则会存为停用，请用预览来读取。' },
  'callConnection.scheduleAndPreviewOff': { en: 'Scheduled reads are off on this deployment, and so are step results, which a preview needs. For now this rule can neither run nor be previewed. Ask an administrator.', zh: '本部署没有开启定时读取，也没有开启预览要用的步骤结果。这条规则暂时既不能定时运行，也不能预览。请联系管理员。' },
  'callConnection.writeBackFieldLocked': { en: 'This field cannot be written', zh: '这个字段不能写' },
  'callConnection.rowPreviewOnly': { en: 'A rule like this can only be previewed. It cannot be switched on.', zh: '这样的规则只能预览，不能启用。' },
  'callConnection.rowInputOff': { en: 'The picked row stays as it was. Both switches have to be on before it can be edited, and the rule cannot be saved while they are off.', zh: '点选行先原样留着。两个开关都打开才能改，没打开时不能保存。' },
  'callConnection.writeBackSection': { en: 'After a preview, write the result to that row', zh: '预览后，把结果写回这一行' },
  'callConnection.writeBackNote': { en: 'Nothing is written until someone looks at the preview and confirms.', zh: '看过预览并点确认后才会写入。' },
  'callConnection.writeBackColumn': { en: 'Result column', zh: '结果列' },
  'callConnection.writeBackField': { en: 'Write to field', zh: '写到本表字段' },
  'callConnection.writeBackAdd': { en: 'Add a field to write', zh: '加一个要写的字段' },
  'callConnection.writeBackOff': { en: 'Writing back is turned off on this deployment. Remove these fields to save the rule.', zh: '本部署没有开启写回。去掉这些字段才能保存规则。' },
  'callConnection.forEditors': { zh: '让能改这张表的同事也能用', en: 'Let colleagues who can edit this sheet use this rule' },
  'callConnection.forEditorsNote': {
    zh: '勾选后，能改某一行的同事，可以在那一行的菜单里点“从外部填入”。读取用的是建规则的人的账号和连接；同事只看得到规则名称和要写入的这几列，写入按同事自己的权限。编号取自那一行，改了编号就能查到别的编号的这几列。规则显示为停用时也能用；要停止，由建规则的人取消勾选，或者删除规则。',
    en: 'Colleagues can choose “Fill from external source” on rows they can edit. The read uses the account and connection of the person who made the rule. Colleagues see only the rule name and the fields to fill, and write with their own permissions. Changing the ID in the row lets them look up those fields for another ID. This works even when the rule says Disabled. To stop it, the person who made the rule clears this box, or someone deletes the rule.',
  },
  'callConnection.continueOnError': { en: 'If this step fails, keep reading', zh: '这一步失败后，继续后面的读取' },
  'callConnection.continueOnErrorNote': { en: 'Only the reads and conversions after it still run. Nothing is written or sent after a failure, and the run counts as failed. Steps that use this step\'s result fail too. The rule still stops when a connection is disabled, unshared or busy. After a timeout the same connection may still be busy, so a later read on it can stop the rule.', zh: '只继续后面的读取和转换。失败之后不会再写入或发送，这次运行仍算失败；用到这一步结果的步骤也会失败。连接被停用、取消共享或正忙时，规则仍会停下。超时之后，同一个连接可能还在忙，后面用它的读取可能让规则停下。' },
  'callConnection.continueOnErrorOff': { en: 'Turned off on this deployment. Clear the box to save the rule.', zh: '本部署没有开启。取消勾选才能保存规则。' },
  'conditionBranch.stepRowCount': { en: 'number of rows', zh: '行数' },
  'conditionBranch.stepOff': { en: "Conditions on a step's result are turned off on this deployment. Choose another field to save the rule.", zh: '本部署没有开启「按步骤结果判断」。换一个字段才能保存规则。' },
  'conditionBranch.continueNote': { en: 'Only later reads and conversions in this branch will run. The rule still fails. The rule still stops when a connection is disabled, unshared or busy. After a timeout the same connection may still be busy, so a later read on it can stop the rule.', zh: '只继续本分支后面的读取和转换。规则仍算失败。连接被停用、取消共享或正忙时，规则仍会停下。超时之后，同一个连接可能还在忙，后面用它的读取可能让规则停下。' },
  'conditionBranch.stepsOff': { en: 'Reads and conversions in branches are off. Remove those steps to save.', zh: '本部署没有开启分支内的读取和转换。请先移除这些步骤。' },
  'conditionBranch.stepMissing': { en: 'This step, or its column, is not among the steps before this branch.', zh: '这个分支前面没有这一步，或者这一步没有这一列。' },
  'reshape.disabledCall': { en: 'This deployment has not enabled reading an external connection. This step stays as it was, and the rule cannot be saved.', zh: '本部署没有开启「读取外部连接」。这一步会原样显示，但不能保存。' },
  'reshape.disabledStepOutputs': { en: 'Step results are off on this deployment. This step stays as it was, and the rule cannot be saved.', zh: '本部署没有开步骤结果。这一步会原样显示，但不能保存。' },
  'reshape.fromLabel': { en: 'Which step the rows come from', zh: '数据来自哪一步' },
  'reshape.fromPlaceholder': { en: 'Choose an earlier step', zh: '请选择更前面的一步' },
  'reshape.stepNameLabel': { en: 'Name of this step', zh: '这一步的名字' },
  'reshape.stepNameHint': { en: 'Later steps can use this name. Start with a letter; at most 32 letters, digits or underscores.', zh: '后面的步骤可以用这个名字。以字母开头，最长 32 位，只含字母、数字和下划线。' },
  'reshape.withRow': { en: 'Also use the picked row', zh: '并入点选的那一行' },
  'reshape.fill': { en: 'Fill one row per source column', zh: '按源列填好' },
  'reshape.sourceLabel': { en: 'Source column', zh: '来源列' },
  'reshape.sourceNone': { en: 'No source column', zh: '不用来源列' },
  'reshape.targetLabel': { en: 'Target column name', zh: '目标列名' },
  'reshape.fnAdd': { en: 'Add a processing step', zh: '加一种处理' },
  'reshape.fnUp': { en: 'Move up', zh: '上移' },
  'reshape.fnDown': { en: 'Move down', zh: '下移' },
  'reshape.fnRemove': { en: 'Remove', zh: '删除' },
  'reshape.fnUnknown': { en: 'Processing that cannot be used', zh: '不能用的处理' },
  'reshape.defaultLabel': { en: 'When there is no value', zh: '没有值时用什么' },
  'reshape.defaultOmit': { en: 'Leave unset', zh: '不另填' },
  'reshape.literalText': { en: 'Text', zh: '文字' },
  'reshape.literalNumber': { en: 'Number', zh: '数字' },
  'reshape.literalYes': { en: 'Yes', zh: '是' },
  'reshape.literalNo': { en: 'No', zh: '否' },
  'reshape.literalEmpty': { en: 'Empty', zh: '空' },
  'reshape.dateFormat': { en: 'Date kind', zh: '日期样式' },
  'reshape.date': { en: 'Date', zh: '日期' },
  'reshape.dateTime': { en: 'Date and time', zh: '日期时间' },
  'reshape.dateHint': { en: 'Reads for example 2026-12-25, 2026/12/25, 2026年12月25日 and 20261225, each also with a time (20261225163005), and 12 or 13 digits of milliseconds since 1970. Blank stays blank. A spelling it does not know fails the step.', zh: '认得的写法例如 2026-12-25、2026/12/25、2026年12月25日、20261225，都可以带时间（如 20261225163005），还有 12 或 13 位的毫秒时间戳；空的还是空的；认不出的会让这一步失败。' },
  'reshape.dictFrom': { en: 'Original value', zh: '原值' },
  'reshape.dictTo': { en: 'New value', zh: '新值' },
  'reshape.dictAdd': { en: 'Add a pair', zh: '加一对' },
  'reshape.dictRemove': { en: 'Remove this pair', zh: '去掉这对' },
  'reshape.dictFallback': { en: 'When nothing matches', zh: '对不上时用什么' },
  'reshape.dictFallbackOmit': { en: 'Leave unset', zh: '不另填' },
  'reshape.concatFields': { en: 'Columns to join', zh: '要拼接的列' },
  'reshape.concatSeparator': { en: 'Separator', zh: '分隔符' },
  'reshape.concatCurrent': { en: 'Include the current value', zh: '含当前值' },
  'reshape.concatValues': { en: 'Fixed text to join as well', zh: '再拼上这些固定内容' },
  'reshape.concatValueAdd': { en: 'Add a fixed value', zh: '加一个固定值' },
  'reshape.rowAdd': { en: 'Add a column', zh: '再加一列' },
  'reshape.rowRemove': { en: 'Remove this column', zh: '删除这一列' },
  'reshape.needsEarlier': { en: 'This step has to follow a named read, or a named reshape step.', zh: '这一步要放在已经起了名的读取或转换后面。' },
  'editor.gatesHint': { en: 'Read only: the switches and gates this draft touches.', zh: '只读：列出当前草稿涉及的开关与门。' },
  'editor.gatesStateOn': { en: 'On', zh: '开' },
  'editor.gatesStateOff': { en: 'Off', zh: '关' },
  'editor.gatesRunAction': { en: 'Run integration job switch', zh: '「运行集成任务」动作开关' },
  'editor.gatesRunActionNote': { en: 'Dry run only; the real-write switch is approved separately (owner layer)', zh: '只试算；真写开关另批（O 层）' },
  'editor.gatesRunEvent': { en: 'Integration run finished trigger switch', zh: '「集成运行完成」触发开关' },
  'editor.gatesFwb': { en: 'Approval writeback switch', zh: '审批回写开关' },
  'editor.gatesOutbound': { en: 'Outbound sends (webhook / DingTalk / email)', zh: '对外发送（Webhook / 钉钉 / 邮件）' },
  'editor.gatesOutboundNote': { en: 'Follow the existing delivery switches; this page does not read their state', zh: '按既有的发送开关执行；本页不读取其状态' },
  'editor.gatesRuleState': { en: 'Rule state', zh: '规则状态' },
  'editor.gatesRuleNew': { en: 'New rule', zh: '新规则' },
  'editor.gatesRuleStateNote': { en: 'Switched on or off in the rule list; saving here does not change it', zh: '在规则列表里开关；在这里保存不改变它' },
  'editor.gatesSave': { en: 'Save', zh: '保存' },
  'editor.gatesSaveNote': { en: 'Saving goes through the one save gate; this page changes no switch', zh: '保存只经同一个保存门；本页不改任何开关' },
  'editor.advancedSection': {
    en: 'Advanced',
    zh: '高级设置',
  },
  'editor.executionModeLabel': {
    en: 'Persist a per-action run record (advanced)',
    zh: '持久化每步运行记录（高级）',
  },
  'editor.executionModeHint': {
    en: 'When on, each action run for this rule is saved as a durable WorkflowJob record. Leave off for the default lightweight log.',
    zh: '开启后，本规则每个动作的运行都会保存为持久的 WorkflowJob 记录；关闭则使用默认的轻量日志。',
  },
  'editor.executionModeRequiredHint': {
    en: 'Required and locked on: this rule has an action that requires durable WorkflowJob records (wait for callback, condition branch, or parallel branch).',
    zh: '已强制开启并锁定：本规则包含需要持久 WorkflowJob 记录的动作（等待回调、条件分支或并行分支），无法关闭。',
  },
  // G-B2-22: title above the save-block reasons list — shown only while Save is disabled by a
  // validation guard, never while merely mid-save.
  'editor.saveBlockedTitle': {
    en: "Can't save yet — fix the following:",
    zh: '暂时无法保存，请先解决以下问题：',
  },
  'trigger.title': { en: 'Trigger', zh: '触发器' },
  'trigger.watchField': { en: 'Watch field', zh: '监听字段' },
  'trigger.selectField': { en: '-- select field --', zh: '-- 选择字段 --' },
  'trigger.condition': { en: 'Condition', zh: '条件' },
  'trigger.preset': { en: 'Preset', zh: '预设' },
  'trigger.cronExpression': { en: 'Cron expression', zh: 'Cron 表达式' },
  'trigger.intervalMinutes': { en: 'Interval (minutes)', zh: '间隔（分钟）' },
  'condition.title': { en: 'Conditions', zh: '条件' },
  'condition.optional': { en: '(optional)', zh: '（可选）' },
  'condition.and': { en: 'AND', zh: '且' },
  'condition.or': { en: 'OR', zh: '或' },
  'condition.group': { en: 'Group', zh: '条件组' },
  'condition.addNestedCondition': { en: '+ Condition', zh: '+ 条件' },
  'condition.addNestedGroup': { en: '+ Group', zh: '+ 条件组' },
  'condition.removeGroupTitle': { en: 'Remove group', zh: '移除条件组' },
  'condition.selectField': { en: '-- field --', zh: '-- 字段 --' },
  'condition.selectValue': { en: '-- value --', zh: '-- 值 --' },
  'condition.addCondition': { en: '+ Add condition', zh: '+ 添加条件' },
  'condition.addGroup': { en: '+ Add group', zh: '+ 添加条件组' },
  'condition.removeConditionTitle': { en: 'Remove condition', zh: '移除条件' },
  // 客户反馈 2026-09-24 #4b: typed condition values (ConditionValueInput.vue). A checkbox value reads 是 / 否,
  // never the raw `true` / `false`; a row with no field yet asks for one instead of showing an operator.
  'condition.selectFieldFirst': { en: 'Select a field first', zh: '请先选择字段' },
  'condition.booleanTrue': { en: 'Yes', zh: '是' },
  'condition.booleanFalse': { en: 'No', zh: '否' },
  'condition.pickDate': { en: 'Pick a date', zh: '选择日期' },
  'condition.pickPeople': { en: 'Choose people', zh: '选择人员' },
  'condition.pickRecords': { en: 'Choose records', zh: '选择记录' },
  'condition.removeValueTitle': { en: 'Remove', zh: '移除' },
  // A condition_branch row whose field the sheet no longer has (the backend refuses it on every save).
  'condition.fieldMissing': {
    en: 'This condition uses a field that was deleted (or hidden). Choose another field or remove this condition.',
    zh: '该条件引用的字段已删除（或已被隐藏），请重新选择字段或删除此条件。',
  },
  // W1 G-10: '工作表' was a fifth term (neither old nor ratified) that visually collides with
  // '工作区' (Base) — the label noun follows the dictionary; the ID value itself stays raw.
  'actionConfig.targetSheetId': { en: 'Target sheet ID', zh: '目标数据表 ID' },
  'actionConfig.sheetIdPlaceholder': { en: 'Sheet ID', zh: '数据表 ID' },
  // G-B2-27: escape hatch next to the target-sheet dropdown — listSheets() may omit
  // cross-base/future sheets, so typing the ID directly stays available on demand.
  'actionConfig.targetSheetManualToggle': { en: 'Enter ID manually', zh: '手动输入 ID' },
  'actionConfig.targetSheetUseListToggle': { en: 'Choose from list', zh: '从列表选择' },
  'actionConfig.fieldIdPlaceholder': { en: 'Field ID', zh: '字段 ID' },
  'actionConfig.url': { en: 'URL', zh: 'URL' },
  'actionConfig.method': { en: 'Method', zh: '方法' },
  'actionConfig.userId': { en: 'User ID', zh: '用户 ID' },
  'actionConfig.message': { en: 'Message', zh: '消息' },
  'actionConfig.notificationMessagePlaceholder': { en: 'Notification message', zh: '通知内容' },
  'actionConfig.recipients': { en: 'Recipients', zh: '收件人' },
  'actionConfig.recipientsPlaceholder': { en: 'User IDs, comma or newline separated', zh: '用户 ID，逗号或换行分隔' },
  // Notification recipient picker (send_notification): the author searches sheet members by name or
  // email and picks them; only the user id is stored (actionConfig.userIds), never the name/email.
  'actionConfig.recipientSearch': { en: 'Search users by name or email', zh: '按姓名或邮箱搜索用户' },
  'actionConfig.recipientSearchPlaceholder': { en: 'Type a name or email to search', zh: '输入姓名或邮箱搜索' },
  'actionConfig.recipientSearching': { en: 'Searching users…', zh: '正在搜索用户…' },
  'actionConfig.recipientNoMatch': { en: 'No matching users', zh: '没有匹配的用户' },
  'actionConfig.recipientUnresolved': { en: 'No matching user for this ID', zh: '未匹配到用户' },
  'actionConfig.recipientRemove': { en: 'Remove', zh: '移除' },
  'actionConfig.recipientInactive': { en: 'Inactive users cannot be added', zh: '不能添加已停用用户' },
  'actionConfig.recipientIdsManual': { en: 'User IDs (manual entry, optional)', zh: '手动填写用户 ID（可选）' },
  'actionConfig.recipientIdsManualPlaceholder': { en: 'Comma or newline separated user IDs, for users the search cannot find', zh: '搜索不到时可直接填写用户 ID，逗号或换行分隔' },
  'actionConfig.emailRecipientsHint': { en: 'Use comma or newline separated email addresses. Delivery uses the NotificationService email channel.', zh: '使用逗号或换行分隔邮箱地址。投递使用 NotificationService 邮件通道。' },
  'actionConfig.subjectTemplate': { en: 'Subject template', zh: '主题模板' },
  'actionConfig.emailSubjectPlaceholder': { en: '{{record.title}} needs attention', zh: '{{record.title}} 需要处理' },
  'actionConfig.bodyTemplate': { en: 'Body template', zh: '正文模板' },
  'actionConfig.emailBodyPlaceholder': { en: 'Record {{recordId}} changed. Status: {{record.status}}', zh: '记录 {{recordId}} 已变更。状态：{{record.status}}' },
  'actionConfig.lockRecord': { en: 'Lock record', zh: '锁定记录' },
  'actionConfig.waitForCallbackHint': {
    en: 'Suspends the run until an admin resumes it from the runs view. No parameters in v1 (no external webhook/timer).',
    zh: '挂起执行，直到管理员在运行视图中手动恢复。v1 无参数（暂无外部 webhook/定时器）。',
  },
  'conditionBranch.readOnly': {
    en: 'This branch rule uses constructs not editable in this version — read-only (save is disabled to avoid flattening it).',
    zh: '该分支规则包含本版本不可编辑的结构 —— 只读（已禁用保存以避免压扁丢失）。',
  },
  'conditionBranch.hint': {
    en: 'Run different action chains by condition: exactly one matching branch (or the default) runs. Branches support updating records, sending notifications and other actions.',
    zh: '按条件走不同动作链：仅命中其一分支（或默认分支）执行。分支支持更新记录、发送通知等动作。',
  },
  'conditionBranch.hintRead': {
    en: 'Run different action chains by condition: exactly one matching branch (or the default) runs. Branches support updating records, sending notifications and other actions. They can also read an external connection; enable step results to convert data.',
    zh: '按条件走不同动作链：仅命中其一分支（或默认分支）执行。分支支持更新记录、发送通知等动作，当前还可读取外部连接；开启「步骤结果」后可转换数据。',
  },
  'conditionBranch.hintReadAndTransform': {
    en: 'Run different action chains by condition: exactly one matching branch (or the default) runs. Branches support updating records, sending notifications and other actions. They can also read an external connection and convert data.',
    zh: '按条件走不同动作链：仅命中其一分支（或默认分支）执行。分支支持更新记录、发送通知等动作，当前还可读取外部连接和转换数据。',
  },
  'conditionBranch.key': { en: 'Branch key', zh: '分支 key' },
  'conditionBranch.label': { en: 'Label (optional)', zh: '标签（可选）' },
  'conditionBranch.value': { en: 'Value', zh: '值' },
  'conditionBranch.userIds': { en: 'User IDs (comma-separated)', zh: '用户 ID（逗号分隔）' },
  'conditionBranch.message': { en: 'Message', zh: '消息' },
  'conditionBranch.addField': { en: '+ Field', zh: '+ 字段' },
  'conditionBranch.addAction': { en: '+ Action', zh: '+ 动作' },
  'conditionBranch.addBranch': { en: '+ Branch', zh: '+ 分支' },
  'conditionBranch.default': { en: 'Default branch (no condition)', zh: '默认分支（无条件）' },
  'conditionBranch.addDefault': { en: '+ Default branch', zh: '+ 默认分支' },
  // W1 G-10 terminology dictionary (ratified 2026-07-13, display layer only): Sheet = 数据表 in
  // every zh string below (was bare '表'). Raw-ID / admin-only surfaces (targetSheetId manual-entry
  // escape hatch, Automation Runs admin panel, DingTalk template tokens) are intentionally left —
  // see the PR body's intentional-leave list.
  'actionConfig.deleteRecordWarning': {
    en: 'Deletes the trigger record in this table. This is permanent and cannot be undone.',
    zh: '将删除本数据表中的触发记录。该操作是永久性的，无法撤销。',
  },
  'actionConfig.deleteRecordAck': {
    en: 'I understand this permanently deletes the trigger record.',
    zh: '我确认此动作会永久删除触发记录。',
  },
  // #5739 泛化 round-2 — a loaded delete_record/update_record/lock_record may carry the cross-base target
  // triple (targetBaseId/targetSheetId/targetRecordId). The editor does not author it but now PRESERVES it
  // on save, so the screen must stop claiming the action hits "the trigger record in this table".
  'actionConfig.deleteRecordWarningCrossBase': {
    en: 'Deletes the TARGET record in another base — not the trigger record in this table. This is permanent and cannot be undone.',
    zh: '将删除另一个 base 中的目标记录，而不是本表的触发记录。该操作是永久性的，无法撤销。',
  },
  'actionConfig.deleteRecordAckCrossBase': {
    en: 'I understand this permanently deletes the target record in another base.',
    zh: '我确认此动作会永久删除另一个 base 中的目标记录。',
  },
  // 客户反馈 2026-09-24 #3 (裁定 PR #6074): under a `record.deleted` trigger the trigger record is already gone,
  // so a same-base update/delete/lock of it can only no-op (and used to self-chain into three execution logs).
  // The zh sentence is byte-identical to the backend refusal message (automation-service.ts
  // DELETED_TRIGGER_SELF_MUTATION_MESSAGE) so the inline hint and the 400 read the same.
  'actionConfig.deletedTriggerSelfMutation': {
    en: 'When a record is deleted its trigger record no longer exists, so it cannot be updated, deleted or locked. Pick another action, or another trigger.',
    zh: '记录删除时触发记录已不存在，不能再修改/删除/锁定它。请改用其他动作，或换一个触发条件。',
  },
  'actionConfig.crossBaseTargetWarning': {
    en: 'This action targets a record in ANOTHER base, not the trigger record in this table. The target below is kept exactly as loaded — this editor cannot change it.',
    zh: '此动作指向另一个 base 中的记录，而不是本表的触发记录。下方目标按加载时原样保留——本编辑器无法修改。',
  },
  'actionConfig.crossBaseTargetIncomplete': {
    en: 'This cross-base target is incomplete: targetSheetId and targetRecordId are both required once targetBaseId is set. The server refuses to save it and a run would fail — fix the rule through the API.',
    zh: '跨 base 目标不完整：设置 targetBaseId 后必须同时有 targetSheetId 与 targetRecordId。服务端会拒绝保存、运行也会失败——请通过 API 修复该规则。',
  },
  // create_record opts into a cross-base write with `targetBaseId` ALONE (automation-actions.ts
  // CreateRecordConfig; automation-service.ts validateCrossBaseWriteConfig deliberately skips
  // create_record), and the target sheet is its own `sheetId`, not a `targetSheetId` sibling — so the
  // mutate wording above ("a record in ANOTHER base", "kept exactly as loaded") is wrong twice for it:
  // there is no target RECORD yet, and the sheet id IS editable here.
  // round-3 (refuter R1/R2): this copy states what the EXECUTOR does, which is NOT "targetBaseId decides
  // the destination". automation-executor.ts executeCreateRecord: `targetSheetId = config.sheetId ||
  // context.sheetId`, then evaluateCrossBaseWriteGate resolves the REAL base of that sheet and returns
  // `{crossBase:false}` as soon as it equals the trigger base - BEFORE the declared claim is looked at.
  // So a blank/local sheet id creates the record HERE and SUCCEEDS (pinned by
  // multitable-cross-base-automation-write.test.ts XW-3b: same-base create carrying targetBaseId, run by
  // an actor with base-write nowhere, asserts success); only a sheet whose real base differs reaches the
  // claim==truth + base-write checks. "The run fails" / "creates in ANOTHER base" would be a false
  // promise in the dominant case, and would also mis-describe the legal same-base shape XW-3b pins.
  'actionConfig.crossBaseCreateTargetWarning': {
    en: 'This action carries a cross-base declaration (targetBaseId below), kept exactly as loaded — this editor cannot change it. It does not by itself send the record to that base: the executor creates the record in the sheet named by the target sheet id, and only gates the write when that sheet really lives in another base (then targetBaseId must equal that base and the rule owner needs write access there). A target sheet in THIS base is created here and the declaration is ignored.',
    zh: '此动作带有跨 base 声明（下方 targetBaseId），按加载时原样保留——本编辑器无法修改。它本身并不会把记录写到那个 base：执行器按“目标数据表 ID”指向的数据表创建记录，只有当该数据表确实属于另一个 base 时才会走跨 base 写入门（此时 targetBaseId 必须与之一致，且规则所有者需要对该 base 有写权限）。若目标数据表就在本 base，记录会创建在本 base，该声明被忽略。',
  },
  'actionConfig.crossBaseCreateTargetIncomplete': {
    en: 'This cross-base create has no target sheet id, so it does not say WHERE to create the record. The server accepts the save (it only validates the update/delete/lock triple) and the run does NOT fail: the executor falls back to the trigger sheet in THIS table, the record is created here and targetBaseId is never checked. Set the target sheet id if the record belongs in another base.',
    zh: '此跨 base 创建没有目标数据表 ID，等于没说明在哪里创建记录。服务端仍会接受保存（它只校验 update/delete/lock 三元组），运行也不会失败：执行器会退回本表的触发数据表，记录创建在本 base，targetBaseId 根本不会被校验。若记录应落在另一个 base，请填写目标数据表 ID。',
  },
  // round-3 (refuter R2/R3): the dropdown is no longer WITHHELD for a cross-base create - the roster rows
  // do carry a base (GET /api/multitable/sheets returns `baseId`, MetaSheet.baseId), only
  // automationTargetSheetOptions drops it - so the editor scopes the list to the declared base instead of
  // taking the control away. Withholding it also broke the legal "targetBaseId == this base" shape.
  'actionConfig.crossBaseCreateSheetScoped': {
    en: 'This list is scoped to the declared target base: only sheets you can read whose base equals targetBaseId above are offered, so a pick is provably in that base. If none of your readable sheets are in it, the field stays a text box — type the id.',
    zh: '此列表已按声明的目标 base 筛选：只提供你可读且 base 等于上方 targetBaseId 的数据表，因此所选项可证属于那个 base。若你可读的数据表里没有属于它的，该字段保持为文本框——请直接输入 ID。',
  },
  'actionConfig.deleteRecordTestRunHint': {
    en: 'Test Run uses a synthetic record and will not delete a real record.',
    zh: '测试运行使用合成记录，不会删除真实记录。',
  },
  'parallelBranch.readOnly': {
    en: 'This parallel branch rule uses constructs not editable in this version — read-only (save is disabled to avoid flattening it).',
    zh: '该并行分支规则包含本版本不可编辑的结构 —— 只读（已禁用保存以避免压扁丢失）。',
  },
  'parallelBranch.hint': {
    en: 'Run all branches and join after every branch finishes. Branch actions are limited to update-record / send-notification in v1.',
    zh: '同时运行所有分支，并在所有分支结束后汇合。v1 分支内动作限更新记录 / 发送通知。',
  },
  'parallelBranch.key': { en: 'Branch key', zh: '分支 key' },
  'parallelBranch.label': { en: 'Label (optional)', zh: '标签（可选）' },
  'parallelBranch.value': { en: 'Value', zh: '值' },
  'parallelBranch.userIds': { en: 'User IDs (comma-separated)', zh: '用户 ID（逗号分隔）' },
  'parallelBranch.message': { en: 'Message', zh: '消息' },
  'parallelBranch.addField': { en: '+ Field', zh: '+ 字段' },
  'parallelBranch.addAction': { en: '+ Action', zh: '+ 动作' },
  'parallelBranch.addBranch': { en: '+ Branch', zh: '+ 分支' },
  'mergeRows.label': { en: 'Merge rows', zh: '合并多行' },
  'mergeRows.hint': {
    en: 'Rows triggered close together share one message. Opening it shows only that batch. Conditions are still checked for each row.',
    zh: '短时间内触发的多行合成一条消息，点开只看这一批。条件仍逐行判断。',
  },
  'mergeRows.title': { en: 'Message title', zh: '消息标题' },
  'mergeRows.titlePlaceholder': { en: 'Leave blank to use the rule name', zh: '留空使用规则名称' },
  'mergeRows.defaultTitle': { en: 'Automation notification', zh: '自动化通知' },
  'mergeRows.titleTemplateError': {
    en: 'Use fixed text for the merged title. Remove {{...}} references.',
    zh: '合并消息的标题只能使用固定文字，请删除 {{...}} 变量。',
  },
  'mergeRows.titleLengthError': { en: 'Use at most 200 characters for the title.', zh: '合并消息的标题不能超过 200 个字符。' },
  'mergeRows.view': { en: 'View to open', zh: '打开的视图' },
  'mergeRows.missingView': { en: 'The original view is unavailable. Choose another view.', zh: '原视图不可用，请重新选择' },
  'mergeRows.needView': { en: 'Select a grid view on this sheet.', zh: '请选择本表的网格视图。' },
  'mergeRows.needMessage': { en: 'Enter a notification message to send for each row.', zh: '取消合并后，请填写逐行发送的通知内容。' },
  'mergeRows.quiet': { en: 'Wait after the last row (seconds)', zh: '最后一行后等待（秒）' },
  'mergeRows.maxWait': { en: 'Maximum wait (seconds)', zh: '最长等待（秒）' },
  'mergeRows.quietError': { en: 'Enter a whole number from 2 to 60 seconds.', zh: '等待时间须为 2 到 60 秒之间的整数。' },
  'mergeRows.maxWaitError': {
    en: 'Enter whole seconds, at least the wait after the last row and at most 300.',
    zh: '最长等待时间须为整数，不能短于最后一行后的等待时间，也不能超过 300 秒。',
  },
  'mergeRows.triggerError': {
    en: 'This trigger cannot merge rows. Choose a record creation, record update, field change, form submission or date field trigger, or turn off Merge rows.',
    zh: '当前触发器不支持合并多行。请选择新增记录、更新记录、字段值变更、提交表单或日期字段触发，或取消勾选「合并多行」。',
  },
  'mergeRows.stepError': {
    en: 'Remove step output references and any step key on the merged message, or turn off Merge rows.',
    zh: '请移除步骤结果引用和合并消息的步骤标识，或取消勾选「合并多行」。',
  },
  'mergeRows.configError': {
    en: 'This merge configuration is unsupported. Turn Merge rows off and on to set it up again.',
    zh: '合并设置不受支持，请取消勾选「合并多行」后重新设置。',
  },
  'mergeRows.preview': { en: '{title}: 20 rows need attention', zh: '{title}：有 20 行待处理' },
  'mergeRows.groupPreview': { en: '{title}: A batch of records needs attention', zh: '{title}：有一批记录待处理' },
  'mergeRows.groupVisibility': {
    en: 'Each reader sees only the rows they have permission to read.',
    zh: '每位群成员打开消息后，只能看到自己有权查看的行。',
  },
  'mergeApproval.short': { en: 'Batch approval', zh: '整批审批' },
  'mergeApproval.label': { en: 'Start one approval per batch', zh: '整批发起一个审批' },
  'mergeApproval.hint': {
    en: 'Rows triggered close together start one approval, just like a manual batch push.',
    zh: '短时间内触发的多行合成一个审批，和手工"批量下推"一样。',
  },
  'mergeApproval.only': { en: 'Batch approval must be the only action in this rule.', zh: '整批审批必须是规则中唯一的动作。' },
  'mergeApproval.creator': {
    en: 'Only the rule creator can change or enable this rule.',
    zh: '只有规则创建人可以修改或启用这条规则。',
  },
  'mergeApproval.repeat': {
    en: 'A row that triggers again while its approval in this workflow is still open is skipped. After that approval ends, it can start a new one.',
    zh: '同一行在这个流程里的审批还没结束时再次触发，会跳过；审批结束后再触发，照常发起。',
  },
  'mergeApproval.workflow': { en: 'Batch workflow for this sheet', zh: '本表批量下推流程' },
  'mergeApproval.reselect': { en: 'Select workflow again', zh: '重新选择流程' },
  'mergeApproval.limit': {
    en: 'Workflows that require form input, manual assignee selection, post entry or assignment by owner column cannot run automatically.',
    zh: '需要填写表单、手选办理人、岗位填写或按负责人列分派的流程不支持整批审批。',
  },
  'mergeApproval.unavailable': {
    en: 'The selected workflow is unavailable. Select another workflow.',
    zh: '原流程不可用，请重新选择流程。',
  },
  'mergeApproval.noWorkflow': {
    en: 'Set up a linked or default batch workflow for this sheet first.',
    zh: '请先为本表关联批量下推流程或设置默认流程。',
  },
  'mergeApproval.loadError': {
    en: 'Could not load batch workflows for this sheet. Check your access and try again.',
    zh: '无法读取本表批量下推流程，请检查权限后重试。',
  },
  'mergeApproval.triggerError': {
    en: 'Batch approval requires a record creation, record update, field change, form submission or date field trigger.',
    zh: '整批审批只支持新增记录、更新记录、字段值变更、提交表单或日期字段触发。',
  },
  'mergeApproval.configError': {
    en: 'Unsupported batch approval settings. Turn batch approval off and on to configure it again.',
    zh: '整批审批设置不受支持，请取消勾选「整批发起一个审批」后重新设置。',
  },
  'mergeApproval.simulated': {
    en: 'A test run only simulates batch approval. No approval is created.',
    zh: '试运行只模拟整批审批，不会创建审批。',
  },
  'mergeRows.simulated': {
    en: 'Test Run only simulates merged messages. No rows are batched and no message is sent.',
    zh: '测试运行只模拟合并消息，不会将行加入批次，也不会发送消息。',
  },
  // 客户反馈 2026-10-21 item 1 follow-up: the UI test run is always a simulation (client.testAutomationRule
  // posts no mode, so the route runs `simulate`); the copy says so instead of warning about real sends.
  'testRun.warning': {
    en: 'Test Run simulates the saved rule: it sends no DingTalk messages and does not check whether recipients are linked to DingTalk. Real delivery is only checked when the rule actually fires.',
    zh: '测试运行是对已保存规则的模拟：不会发送任何钉钉消息，也不会检查接收人是否已绑定钉钉；实际能否送达只在规则真实触发时才会检查。',
  },
  'testRun.confirmSuffix': { en: 'Unsaved changes are not included. Continue?', zh: '未保存的更改不会包含在内。是否继续？' },
  'testRun.confirmTitle': { en: 'Run test?', zh: '运行测试？' },
  'testRun.unsavedHint': { en: 'Save this automation before running a test.', zh: '请先保存此自动化，再运行测试。' },
  'testRun.savedDirtyHint': { en: 'Test Run uses the last saved version. Save your changes first.', zh: '测试运行使用的是最后一次保存的版本，请先保存当前改动。' },
  'testRun.button': { en: 'Test Run', zh: '测试运行' },
  'testRun.running': { en: 'Running...', zh: '正在运行...' },
  'manager.title': { en: 'Automations', zh: '自动化' },
  'manager.quickEditTitle': { en: 'Edit Automation', zh: '编辑自动化' },
  'manager.quickNewTitle': { en: 'New Automation', zh: '新建自动化' },
  'manager.action': { en: 'Action', zh: '动作' },
  'manager.targetField': { en: 'Target field', zh: '目标字段' },
  'manager.newValuePlaceholder': { en: 'New value', zh: '新值' },
  'manager.update': { en: 'Update', zh: '更新' },
  'manager.create': { en: 'Create', zh: '创建' },
  'manager.newAutomation': { en: '+ New Automation', zh: '+ 新建自动化' },
  'manager.quickLegacyForm': { en: 'Quick legacy form', zh: '快速旧版表单' },
  'manager.loading': { en: 'Loading automations...', zh: '正在加载自动化...' },
  'manager.empty': { en: 'No automations yet. Create your first automation rule.', zh: '暂无自动化。创建第一条自动化规则。' },
  'manager.recipeSectionTitle': { en: 'Start from a recipe', zh: '从配方开始' },
  'manager.recipeOrBlank': { en: 'or start from blank', zh: '或从空白开始' },
  'recipe.createdNotifyTitle': { en: 'Notify on new record', zh: '新记录时通知' },
  'recipe.createdNotifyDesc': { en: 'When a record is created, send an in-app notification.', zh: '记录创建时，发送站内通知。' },
  'recipe.updatedNotifyTitle': { en: 'Notify on record update', zh: '记录更新时通知' },
  'recipe.updatedNotifyDesc': { en: 'When a record is updated, send an in-app notification.', zh: '记录更新时，发送站内通知。' },
  'recipe.fieldChangedUpdateTitle': { en: 'Update a field on change', zh: '字段变更时回填' },
  'recipe.fieldChangedUpdateDesc': { en: 'When a field changes, write a value into another field.', zh: '字段变更时，向另一字段写入值。' },
  'recipe.stockPrepDailyPullTitle': { en: 'Stock-prep BOM daily pull', zh: '备料 BOM 每日拉取' },
  'recipe.stockPrepDailyPullDesc': { en: 'Every day at 06:00 (Asia/Shanghai), run a stock-prep pull for one project — dry run only. You fill in the project number.', zh: '每天 06:00（Asia/Shanghai）对一个项目做备料拉取，只试算。项目号由你填写。' },
  'recipe.stockPrepDailyPullLocked': { en: 'Not available: the run-integration-job switch (integrationAutomationRunAction) is off.', zh: '暂不可用：运行集成任务的开关（integrationAutomationRunAction）未开。' },
  'recipe.stockPrepPullFailedAlertTitle': { en: 'Pull failure alert', zh: '拉取失败告警' },
  'recipe.stockPrepPullFailedAlertDesc': { en: 'When a stock-prep pull job ends as failed, send an in-app notification. You pick the recipients.', zh: '备料拉取作业以「失败」结束时，发站内通知。收件人由你选择。' },
  'recipe.stockPrepPullFailedAlertLocked': { en: 'Not available: the integration-run event switch (integrationAutomationRunEvent) is off.', zh: '暂不可用：集成作业完成事件的开关（integrationAutomationRunEvent）未开。' },
  'recipe.stockPrepPullFailedAlertMessage': { en: 'A stock-prep BOM pull failed. See the rule\'s recent runs.', zh: '备料 BOM 拉取失败，请查看该规则的最近执行。' },
  'recipe.externalLookupFillTitle': { en: 'Look up by number and fill in', zh: '按编号查询并填入' },
  'recipe.externalLookupFillDesc': { en: 'You still choose the connection, the read, the sheet column used as the number, and the columns to write back.', zh: '连接、读取、用作编号的本表列，以及要写回的列，都还要由你填写。' },
  'recipe.scheduledReadNotifyTitle': { en: 'On a schedule, look up and notify when there are rows', zh: '定时查询，有数据就通知' },
  'recipe.scheduledReadNotifyDesc': { en: 'You still choose the connection and who is notified; the message is fixed and contains no record values.', zh: '连接和通知对象还要由你填写；通知文字是固定的，不含记录里的值。' },
  'recipe.scheduledReadNotifyMessage': { en: 'The scheduled lookup returned rows.', zh: '定时查询有结果。' },
  'recipe.dateReminderTitle': { en: 'Date reminder', zh: '到期提醒' },
  'recipe.dateReminderDesc': { en: 'You still choose the date column and who is notified.', zh: '日期列和通知对象还要由你填写。' },
  'recipe.dateReminderMessage': { en: 'A date on this sheet is due.', zh: '本表有一个日期到期了。' },
  'recipe.templateLockedMissing': { en: 'Not available: the switch is off ({features}).', zh: '暂不可用：开关未开（{features}）。' },
  'manager.enabled': { en: 'Enabled', zh: '已启用' },
  'manager.disabled': { en: 'Disabled', zh: '已停用' },
  'manager.forEditors': { zh: '同事可用', en: 'Available to editors' },
  // #6155: shown (never blocking) on the automation panel card of a rule that is on or being switched on while its
  // trigger is record.deleted and its action updates/deletes/locks the trigger record — the same shape the editor
  // refuses to save ('actionConfig.deletedTriggerSelfMutation'). An existing rule of it runs, and each such action
  // changes no table record: a delete_record step ends as skipped, an update_record / lock_record step as success,
  // and the rule's other actions still run — so the sentence names no run status, and it reads the same for one
  // such action or several.
  'manager.deletedTriggerSkipNotice': {
    en: 'This rule runs when a record is deleted, so any update, delete or lock action in it aimed at that deleted record has no effect. If that is not intended, change the action or the trigger.',
    zh: '此规则在记录删除时运行，所以其中针对这条已删除记录的修改、删除或锁定动作不会生效。如非预期，请改用其他动作，或换一个触发条件。',
  },
  'manager.allowedAudiencePrefix': { en: 'Allowed audience:', zh: '允许范围：' },
  'manager.statOk': { en: 'ok', zh: '成功' },
  'manager.statFail': { en: 'fail', zh: '失败' },
  'manager.lastRunNone': { en: 'Not run yet', zh: '尚未运行' },
  'manager.edit': { en: 'Edit', zh: '编辑' },
  'manager.viewLogs': { en: 'View Logs', zh: '查看日志' },
  'manager.viewFlow': { en: 'Flow view', zh: '流程视图' },
  'manager.templatesOpen': { en: 'From a template', zh: '从模板新建' },
  'manager.trainingTitle': { en: 'New hire training', zh: '新人培训' },
  'manager.trainingDescription': { en: 'Learning admins can assign courses, schedule reminders and allow exam retakes for new hires across the organization.', zh: '学习管理员可为本组织新人自动指派课程，设置催办和补考。' },
  'manager.templatesTitle': { en: 'Templates', zh: '模板' },
  'manager.templatesHint': { en: 'A template only fills a new draft in the editor. Nothing is saved or enabled until you save it yourself.', zh: '模板只在编辑器里生成一份新草稿；你自己保存之前，什么都不会保存或启用。' },
  'manager.templateLockedBadge': { en: 'Locked', zh: '未开放' },
  'flowHistory.title': { en: 'Recent runs', zh: '最近执行' },
  'flowHistory.hint': { en: 'Status, source and step counts only — step output is not shown here. Pick a run to see each step\'s result on the cards.', zh: '只显示状态、触发来源与步数，不显示步骤输出。点选一次执行，可在步骤卡上看每一步的结果。' },
  'flowHistory.loading': { en: 'Loading runs…', zh: '正在加载执行记录…' },
  'flowHistory.empty': { en: 'This rule has not run yet.', zh: '这条规则还没有执行记录。' },
  'flowHistory.loadFailed': { en: 'Could not load the runs.', zh: '执行记录加载失败。' },
  'flowHistory.retry': { en: 'Retry', zh: '重试' },
  'flowHistory.triggeredBy': { en: 'Source', zh: '来源' },
  'flowHistory.stepTotal': { en: '{n} steps', zh: '{n} 步' },
  'flowHistory.stepStatus.success': { en: 'succeeded', zh: '成功' },
  'flowHistory.stepStatus.failed': { en: 'failed', zh: '失败' },
  'flowHistory.stepStatus.skipped': { en: 'skipped', zh: '已跳过' },
  'flowHistory.stepStatus.simulated': { en: 'simulated', zh: '模拟' },
  'flowHistory.overlayShown': { en: 'The step cards show the selected run\'s result per step.', zh: '步骤卡上显示的是所选这次执行的逐步结果。' },
  'flowHistory.ruleChanged': { en: 'The rule may have changed since this run (its steps no longer line up), so results cannot be matched step by step.', zh: '规则可能已改动（步骤数或类型与这次执行对不上），无法逐步对应。' },
  'flowHistory.noSteps': { en: 'This run recorded no step results (for example, the conditions did not match).', zh: '这次执行没有逐步记录（例如条件未满足）。' },
  'flowHistory.clear': { en: 'Clear selection', zh: '取消选择' },
  'manager.viewDeliveries': { en: 'View Deliveries', zh: '查看投递记录' },
  'manager.delete': { en: 'Delete', zh: '删除' },
  'manager.deleteConfirmTitle': { en: 'Delete rule', zh: '删除规则' },
  'manager.cardPublicForm': { en: 'Public form', zh: '公开表单' },
  'manager.cardInternalProcessing': { en: 'Internal processing', zh: '内部处理' },
  'manager.cardOpenPublicForm': { en: 'Open public form', zh: '打开公开表单' },
  'manager.cardOpenInternalView': { en: 'Open internal view', zh: '打开内部处理视图' },
  'manager.testRunning': { en: 'Running test.', zh: '正在运行测试。' },
  'manager.testRunningDingTalkWarning': { en: 'Running a simulated test. No DingTalk messages are sent.', zh: '正在模拟运行测试，不会发送钉钉消息。' },
  'manager.testRunBranchNeedsRead': {
    en: 'The test run stopped at the condition branch: it decides by what a read returns, and a test run reads no external data. The steps after it were not tried.',
    zh: '测试运行停在条件分支：它按读取结果判断，而测试运行不会真正读取外部数据，所以不知道走哪一支。后面的步骤没有试到。',
  },
  'manager.testRunAtLeastOneActionFailed': { en: 'At least one action failed.', zh: '至少一个动作失败。' },
  // 客户反馈 2026-10-21 (a): a simulated test run never resolves DingTalk recipients (the dry run reads no data).
  'manager.testRunDingTalkSimulatedNote': {
    en: 'This was a simulated run: no DingTalk person message was sent and recipients were not checked for a DingTalk link. Members who are not linked will not receive the message when the rule fires.',
    zh: '这是模拟运行：没有实际发送钉钉个人消息，也没有检查接收人是否已绑定钉钉；未绑定钉钉的成员在规则真实触发时收不到消息。',
  },
  'manager.testRunError.forbidden': { en: 'You do not have permission to test-run automations on this sheet.', zh: '你没有在此表上测试运行自动化的权限。' },
  'manager.testRunError.unauthenticated': { en: 'Your session has expired. Sign in again and retry.', zh: '登录已失效，请重新登录后重试。' },
  'manager.testRunError.sheetDeleted': { en: 'This sheet has been deleted, so the test did not run. Restore the sheet and try again.', zh: '该表已被删除，测试未运行。请先恢复该表后重试。' },
  'manager.testRunError.notFound': { en: 'The sheet or the sample record was not found.', zh: '表或样例记录不存在。' },
  'manager.testRunError.ruleNotFound': { en: 'The rule was not found or is disabled. Enable it, or refresh and try again.', zh: '规则不存在或已停用。请确认规则已启用，或刷新后重试。' },
  'manager.testRunError.serviceUnavailable': { en: 'The service is temporarily unavailable. Try again later.', zh: '服务暂时不可用，请稍后重试。' },
  'manager.testRunError.permissionCheckFailed': { en: 'Your permissions could not be verified. Try again later.', zh: '无法校验你的权限，请稍后重试。' },
  'manager.testRunError.invalidMode': { en: 'The test run mode is invalid.', zh: '测试运行模式无效。' },
  'manager.testRunError.confirmSideEffectsRequired': { en: 'A real test run requires confirming its side effects.', zh: '真实测试运行需要先确认其副作用。' },
  'manager.testRunError.sampleRecordRequired': { en: 'A real test run requires a readable sample record.', zh: '真实测试运行需要一条可读的样例记录。' },
  'manager.testRunError.invalidRecordId': { en: 'The sample record ID is invalid.', zh: '样例记录 ID 无效。' },
  'manager.testRunError.sampleRecordReadFailed': { en: 'The sample record could not be read. Try again later.', zh: '读取样例记录失败，请稍后重试。' },
  'manager.testRunError.sampleRecordDataInvalid': { en: 'The sample record data is unavailable.', zh: '样例记录数据不可用。' },
  'manager.testRunError.invalidOperationId': { en: 'The test run request is invalid. Refresh and try again.', zh: '测试运行请求无效，请刷新后重试。' },
  'manager.testRunError.actionUnsupported': { en: 'This rule has actions that cannot run in a real test run.', zh: '该规则包含不支持真实测试运行的动作。' },
  'manager.testRunError.recordWriteProtectionDisabled': { en: 'Real test runs of record-changing actions are off until duplicate-write protection is enabled.', zh: '记录写入类动作的重复执行保护未开启，暂不能真实测试运行。' },
  'manager.testRunError.outboundProtectionDisabled': { en: 'Real test runs of outbound message actions are off until duplicate-send protection is enabled.', zh: '外发消息类动作的重复发送保护未开启，暂不能真实测试运行。' },
  'manager.testRunError.failed': { en: 'The test run failed on the server. Try again later.', zh: '测试运行在服务端失败，请稍后重试。' },
  'manager.testRunError.generic': { en: 'Test run request failed. Try again later.', zh: '测试运行请求失败，请稍后重试。' },
  'dingtalk.preset': { en: 'Message preset', zh: '消息预设' },
  'dingtalk.addGroups': { en: 'Add DingTalk groups', zh: '添加钉钉群' },
  'dingtalk.addGroupOption': { en: '-- add DingTalk group --', zh: '-- 添加钉钉群 --' },
  'dingtalk.groupsRegisteredHint': { en: 'DingTalk groups registered for this table or shared from the organization catalog are listed here.', zh: '此处列出为本数据表注册或从组织目录共享的钉钉群。' },
  // 客户反馈 2026-10-21 (c): name the place exactly as the table toolbar shows it (API & Webhooks button, DingTalk Groups tab).
  'dingtalk.noGroupsAvailable': { en: 'No DingTalk groups are available for this table yet. Add one in the table toolbar under API & Webhooks > DingTalk Groups, ask an admin to share an organization catalog group, or use a record group field path below.', zh: '此数据表暂无可用钉钉群。请在数据表工具栏「API 与 Webhook」的「钉钉群」页签中添加，或让管理员共享组织目录群，也可使用下方记录群字段路径。' },
  'dingtalk.openGroupSettings': { en: 'Open API & Webhooks > DingTalk Groups', zh: '打开「API 与 Webhook > 钉钉群」' },
  'dingtalk.reloadGroups': { en: 'Reload DingTalk groups', zh: '重新加载钉钉群' },
  'dingtalk.remove': { en: 'Remove', zh: '移除' },
  'dingtalk.recordGroupFieldPaths': { en: 'Record group field paths (optional)', zh: '记录群字段路径（可选）' },
  'dingtalk.recordGroupFieldPathHint': { en: 'Use record fields whose value is a DingTalk group destination ID, not a local user, member group, or DingTalk group name.', zh: '使用值为钉钉群目标 ID 的记录字段，不要使用本地用户、成员组或钉钉群名称。' },
  'dingtalk.pickGroupField': { en: 'Pick group field', zh: '选择群字段' },
  'dingtalk.pickFieldOption': { en: '-- pick field --', zh: '-- 选择字段 --' },
  'dingtalk.searchUsersOrGroups': { en: 'Search and add users or member groups', zh: '搜索并添加用户或成员组' },
  'dingtalk.searchUsersOrGroupsPlaceholder': { en: 'Search by name, login name, email, member group, or subject ID', zh: '按姓名、登录名、邮箱、成员组或主体 ID 搜索' },
  'dingtalk.searchingUsersOrGroups': { en: 'Searching users and member groups...', zh: '正在搜索用户和成员组...' },
  'dingtalk.noMatchingUsersOrGroups': { en: 'No matching users or member groups', zh: '没有匹配的用户或成员组' },
  // 客户反馈 2026-10-21 (b): say who the picker lists, so a missing user is explainable rather than a dead end.
  'dingtalk.recipientSearchScopeHint': { en: 'Only active users with access to this table (a multitable read or write role) are listed. Users without access can still be entered under Local user IDs below.', zh: '这里只列出对此表有访问权限（多维表读/写角色）的启用用户；没有访问权限的用户可在下方「本地用户 ID」中直接填写。' },
  'dingtalk.inactiveUsersCannotBeAdded': { en: 'Inactive users cannot be added', zh: '不能添加已停用用户' },
  // 客户反馈 2026-10-21 item 1 (review round 1): a recipient's state from the sender-side preflight.
  'dingtalk.recipientMissing': { en: 'No user with this ID', zh: '未找到该用户' },
  'dingtalk.recipientInactive': { en: 'Inactive', zh: '已停用' },
  'dingtalk.recipientNotLinked': { en: 'Not linked to DingTalk', zh: '未绑定钉钉' },
  'dingtalk.recipientChecking': { en: 'Checking DingTalk link…', zh: '正在检查钉钉绑定…' },
  // Review round 1c: the user exists (the sender sees it) but holds no multitable role, so the member search
  // cannot name it — say so instead of leaving a bare id that reads like a typo.
  'dingtalk.recipientOutsideMemberList': {
    en: 'User exists, but is not in this table’s member list',
    zh: '用户存在，但不在多维表成员列表中',
  },
  'dingtalk.saveNoticeChecking': {
    en: 'Some DingTalk recipients were still being checked — reopen the rule to see whether they can receive the message.',
    zh: '部分钉钉收件人仍在检查中，可重新打开规则查看他们能否收到消息。',
  },
  'dingtalk.saveNoticeSaved': { en: 'Saved.', zh: '已保存。' },
  // Review round 2: a preflight outage must not read as "all fine" (that was the "0 reached, no warning" field case).
  'dingtalk.recipientCheckFailed': { en: 'Could not check DingTalk link', zh: '无法检查钉钉绑定' },
  'dingtalk.saveNoticeUnchecked': {
    en: '{count} recipient(s) could not be checked for a DingTalk link — after saving, check this rule’s DingTalk person delivery records.',
    zh: '{count} 位收件人无法检查钉钉绑定，保存后请在「钉钉个人消息投递记录」中确认。',
  },
  'log.openPersonDeliveries': { en: 'View DingTalk person delivery records', zh: '查看钉钉个人消息投递记录' },
  'dingtalk.localUserIds': { en: 'Local user IDs', zh: '本地用户 ID' },
  'dingtalk.localUserIdsPlaceholder': { en: 'Use comma or newline separated local user IDs', zh: '使用逗号或换行分隔本地 userId' },
  'dingtalk.memberGroupIds': { en: 'Member group IDs (optional)', zh: '成员组 ID（可选）' },
  'dingtalk.memberGroupIdsPlaceholder': { en: 'Use comma or newline separated member group IDs', zh: '使用逗号或换行分隔成员组 ID' },
  'dingtalk.recordRecipientFieldPaths': { en: 'Record recipient field paths (optional)', zh: '记录收件人字段路径（可选）' },
  'dingtalk.recordRecipientFieldPathPlaceholder': { en: 'Example: record.assigneeUserIds, record.reviewerUserId', zh: '例如：record.assigneeUserIds, record.reviewerUserId' },
  'dingtalk.pickRecipientField': { en: 'Pick recipient field', zh: '选择收件人字段' },
  'dingtalk.chooseUserFieldOption': { en: '-- choose a user field --', zh: '-- 选择用户字段 --' },
  'dingtalk.recordRecipientFieldPathHint': { en: 'Record data is keyed by field ID. Use comma or newline separated record.<fieldId> paths. The picker only lists user fields.', zh: '记录数据以字段 ID 为键。请使用逗号或换行分隔的 record.<fieldId> 路径。选择器仅列出用户字段。' },
  'dingtalk.recordMemberGroupFieldPaths': { en: 'Record member group field paths (optional)', zh: '记录成员组字段路径（可选）' },
  'dingtalk.recordMemberGroupFieldPathPlaceholder': { en: 'Example: record.watcherGroupIds, record.escalationGroupId', zh: '例如：record.watcherGroupIds, record.escalationGroupId' },
  'dingtalk.pickMemberGroupField': { en: 'Pick member group field', zh: '选择成员组字段' },
  'dingtalk.chooseMemberGroupFieldOption': { en: '-- choose a member group field --', zh: '-- 选择成员组字段 --' },
  'dingtalk.recordMemberGroupFieldPathHint': { en: 'Use comma or newline separated record.<fieldId> paths whose values resolve to member group IDs. The picker only lists explicit member group fields.', zh: '使用逗号或换行分隔的 record.<fieldId> 路径，字段值应解析为成员组 ID。选择器仅列出显式成员组字段。' },
  'dingtalk.titleTemplate': { en: 'Title template', zh: '标题模板' },
  'dingtalk.titleTemplatePlaceholder': { en: 'Example: {{record.title}} needs attention', zh: '例如：{{record.title}} 待处理' },
  'dingtalk.bodyTemplate': { en: 'Body template', zh: '正文模板' },
  'dingtalk.bodyTemplatePlaceholder': { en: 'Supports {{record.xxx}}, {{recordId}}, {{sheetId}}, and {{actorId}}', zh: '支持 {{record.xxx}}、{{recordId}}、{{sheetId}}、{{actorId}}' },
  'dingtalk.templateTokens': { en: 'Template tokens', zh: '模板令牌' },
  'dingtalk.publicFormView': { en: 'Public form view (optional)', zh: '公开表单视图（可选）' },
  'dingtalk.noPublicFormLinkOption': { en: '-- no public form link --', zh: '-- 无公开表单链接 --' },
  'dingtalk.internalProcessingView': { en: 'Internal processing view (optional)', zh: '内部处理视图（可选）' },
  'dingtalk.noInternalLinkOption': { en: '-- no internal link --', zh: '-- 无内部链接 --' },
  'dingtalk.noInternalLink': { en: 'No internal link', zh: '无内部链接' },
  'dingtalk.messageSummary': { en: 'Message summary', zh: '消息摘要' },
  'dingtalk.groups': { en: 'Groups', zh: '群' },
  'dingtalk.recordGroups': { en: 'Record groups', zh: '记录群' },
  'dingtalk.recipients': { en: 'Recipients', zh: '收件人' },
  'dingtalk.recordRecipients': { en: 'Record recipients', zh: '记录收件人' },
  'dingtalk.recordMemberGroups': { en: 'Record member groups', zh: '记录成员组' },
  'dingtalk.noGroupsSelected': { en: 'No groups selected', zh: '未选择群' },
  'dingtalk.noRecipientsSelected': { en: 'No recipients selected', zh: '未选择收件人' },
  'dingtalk.noDynamicGroupField': { en: 'No dynamic group field', zh: '无动态群字段' },
  'dingtalk.noDynamicRecipientField': { en: 'No dynamic recipient field', zh: '无动态收件人字段' },
  'dingtalk.noDynamicMemberGroupField': { en: 'No dynamic member group field', zh: '无动态成员组字段' },
  'dingtalk.renderedTitle': { en: 'Rendered title', zh: '渲染标题' },
  'dingtalk.renderedBody': { en: 'Rendered body', zh: '渲染正文' },
  'dingtalk.noTitleTemplate': { en: 'No title template', zh: '无标题模板' },
  'dingtalk.noBodyTemplate': { en: 'No body template', zh: '无正文模板' },
  'dingtalk.noRenderedTitle': { en: 'No rendered title', zh: '无渲染标题' },
  'dingtalk.noRenderedBody': { en: 'No rendered body', zh: '无渲染正文' },
  'dingtalk.copy': { en: 'Copy', zh: '复制' },
  'dingtalk.copied': { en: 'Copied', zh: '已复制' },
  'dingtalk.publicForm': { en: 'Public form', zh: '公开表单' },
  'dingtalk.publicFormAccess': { en: 'Public form access', zh: '公开表单访问' },
  'dingtalk.allowedAudience': { en: 'Allowed audience', zh: '允许范围' },
  'dingtalk.internalProcessing': { en: 'Internal processing', zh: '内部处理' },
  'dingtalk.noPublicFormLink': { en: 'No public form link', zh: '无公开表单链接' },
  'dingtalk.allowedAudienceUnavailable': { en: 'Allowed audience unavailable', zh: '允许范围不可用' },
  'dingtalk.viewUnavailable': { en: 'View unavailable in this sheet', zh: '此数据表中不可用的视图' },
  'dingtalk.selectedViewNotForm': { en: 'Selected view is not a form', zh: '所选视图不是表单视图' },
  'dingtalk.publicFormNotConfigured': { en: 'Public form sharing is not configured', zh: '未配置公开表单分享' },
  'dingtalk.publicFormDisabled': { en: 'Public form sharing is disabled', zh: '公开表单分享已停用' },
  'dingtalk.publicFormMissingToken': { en: 'Public form sharing is missing a public token', zh: '公开表单分享缺少公开令牌' },
  'dingtalk.publicFormExpired': { en: 'Public form sharing has expired', zh: '公开表单分享已过期' },
  'error.loadGroupDeliveries': { en: 'Failed to load DingTalk group deliveries.', zh: '加载钉钉群投递记录失败。' },
  'error.loadPersonDeliveries': { en: 'Failed to load DingTalk person deliveries.', zh: '加载钉钉个人投递记录失败。' },
  'error.loadRules': { en: 'Failed to load automation rules', zh: '加载自动化规则失败' },
  'error.createRule': { en: 'Failed to create automation rule', zh: '创建自动化规则失败' },
  'error.updateRule': { en: 'Failed to update automation rule', zh: '更新自动化规则失败' },
  'error.ruleChanged': {
    en: 'This rule was changed after you opened it, so nothing was saved. Close it, open it again and repeat your change.',
    zh: '这条规则在你打开之后被改过，这次没有保存。请关掉重新打开，再改一遍。',
  },
  'error.deleteRule': { en: 'Failed to delete automation rule', zh: '删除自动化规则失败' },
  'error.saveFailed': { en: 'Save failed', zh: '保存失败' },
  'error.unknown': { en: 'Unknown error', zh: '未知错误' },
  'status.all': { en: 'All statuses', zh: '全部状态' },
  'status.success': { en: 'success', zh: '成功' },
  'status.failed': { en: 'failed', zh: '失败' },
  'status.skipped': { en: 'skipped', zh: '跳过' },
  'status.outcomeUnknown': { en: 'outcome unknown', zh: '结果未知' },
  'status.running': { en: 'running', zh: '运行中' },
  'status.resolved': { en: 'resolved', zh: '已完成' },
  'status.queued': { en: 'queued', zh: '排队中' },
  'status.suspended': { en: 'suspended', zh: '已挂起' },
  'status.rejected': { en: 'rejected', zh: '已拒绝' },
  'status.errored': { en: 'errored', zh: '异常' },
  'runs.title': { en: 'Automation Runs', zh: '自动化运行记录' },
  'runs.subtitle': { en: 'Cross-sheet · admin only · read-only', zh: '跨表 · 仅管理员 · 只读' },
  'runs.adminOnly': { en: 'Admin access required', zh: '需要管理员权限' },
  'runs.sheetFilter': { en: 'Sheet ID', zh: '表 ID' },
  'runs.triggerEvent': { en: 'Trigger event', zh: '触发事件' },
  'runs.ruleSnapshot': { en: 'Rule snapshot', zh: '规则快照' },
  'runs.steps': { en: 'Steps', zh: '步骤' },
  'runs.branchStep': { en: 'branch', zh: '分支' },
  'runs.parallelBranchStep': { en: 'parallel branch', zh: '并行分支' },
  'runs.selectedBranch': { en: 'Selected branch:', zh: '命中分支：' },
  'runs.branchNoMatch': { en: 'No branch matched (no default)', zh: '无分支命中（无默认分支）' },
  'runs.parallelJoinAll': { en: 'Parallel join-all:', zh: '并行全部汇合：' },
  'runs.loadingDetail': { en: 'Loading detail…', zh: '加载详情…' },
  'runs.resume': { en: 'Resume', zh: '恢复执行' },
  'runs.resumeConfirm': {
    en: 'Resume this run? It continues the remaining actions and may cause external side effects.',
    zh: '恢复这条执行？将继续执行剩余动作，可能产生外部副作用。',
  },
  'runs.resumeConfirmTitle': { en: 'Resume run?', zh: '恢复执行？' },
  'runs.resumeError.notFound': { en: 'Resume token not found.', zh: '恢复令牌不存在。' },
  'runs.resumeError.alreadyResumed': { en: 'This run was already resumed.', zh: '该执行已被恢复。' },
  'runs.resumeError.ruleChanged': { en: 'The rule changed since it was suspended; cannot resume safely.', zh: '规则在挂起后已变更，无法安全恢复。' },
  'runs.resumeError.ruleMissingOrDisabled': { en: 'The rule is missing or disabled; cannot resume.', zh: '规则缺失或已停用，无法恢复。' },
  'runs.resumeError.recordGone': { en: 'The record no longer exists; cannot resume.', zh: '记录已不存在，无法恢复。' },
  'runs.resumeError.sheetDeleted': { en: "The rule's sheet has been deleted, so nothing was resumed. Restore the sheet and try again.", zh: '规则所在的表已被删除，未恢复执行。请先恢复该表后重试。' },
  'runs.resumeError.executionGone': { en: 'The suspended execution record no longer exists; cannot resume.', zh: '挂起的执行记录已不存在，无法恢复。' },
  'runs.resumeError.suspensionCursorInvalid': { en: 'The suspension resume cursor is invalid; cannot resume safely. Trigger the rule again.', zh: '挂起游标无效，无法安全恢复，请重新触发该规则。' },
  'runs.resumeError.generic': { en: 'Resume failed.', zh: '恢复失败。' },
  // P3-4 — whole-execution re-run. Textually distinct from the load-error "Retry" (log.retry, which
  // only reloads the list) and from Resume above (which continues one suspended step).
  'runs.rerun': { en: 'Re-run execution', zh: '重新执行整条流程' },
  'runs.rerunConfirmTitle': { en: 'Re-run this execution?', zh: '重新执行该执行？' },
  'runs.rerunConfirmRuleLabel': { en: 'Rule:', zh: '规则：' },
  'runs.rerunConfirmSheetLabel': { en: 'Target sheet:', zh: '目标表：' },
  'runs.rerunConfirmActionsLabel': { en: 'Actions that will run again:', zh: '将重新执行的动作：' },
  'runs.rerunConfirmFooter': {
    en: 'This creates a NEW execution and runs these actions again with live data, using the current rule and the original trigger.',
    zh: '这将创建一次新的执行，并使用当前规则和原始触发数据重新执行以上动作。',
  },
  'runs.rerunConfirmNoSheet': { en: '(no target sheet)', zh: '（无目标表）' },
  // Round-2 B3 — honest "cannot enumerate", not a boilerplate stand-in that reads like a list.
  'runs.rerunConfirmUnknownActions': {
    en: 'CANNOT BE LISTED — this execution has no usable rule snapshot.',
    zh: '无法列出 —— 该执行没有可用的规则快照。',
  },
  'runs.rerunUnknownActionsAckTitle': {
    en: 'Re-run without knowing which actions will run?',
    zh: '在无法确认动作的情况下重新执行？',
  },
  'runs.rerunUnknownActionsAckMessage': {
    en: "This execution's actions cannot be listed, so you cannot preview what re-running does. It may write records, call webhooks, or send emails and notifications again. Confirm only if you accept running side effects you cannot see.",
    zh: '无法列出该执行的动作，因此无法预览重新执行的后果。它可能会再次写入记录、调用 Webhook，或再次发送邮件与通知。仅在你接受执行无法预览的副作用时确认。',
  },
  'runs.rerunUnknownActionsAckConfirm': { en: 'Run unlisted actions', zh: '执行无法列出的动作' },
  'runs.rerunSuccessPrefix': { en: 'Re-run started as new execution:', zh: '重新执行已发起，新执行 ID：' },
  'runs.rerunSuccessGeneric': { en: 'Re-run started.', zh: '重新执行已发起。' },
  'runs.rerunError.notFound': { en: 'Execution not found.', zh: '执行不存在。' },
  'runs.rerunError.notRetryable': { en: 'Only failed or skipped executions can be re-run.', zh: '只有失败或已跳过的执行才能重新执行。' },
  'runs.rerunError.testRunNotRetryable': { en: 'Manual test runs cannot be re-run.', zh: '手动测试运行不能重新执行。' },
  'runs.rerunError.missingTriggerEvent': { en: 'The original trigger data is unavailable; cannot re-run.', zh: '原始触发数据不可用，无法重新执行。' },
  'runs.rerunError.retryWindowExpired': { en: 'This execution is outside the retry evidence window.', zh: '该执行已超出重试证据保留窗口。' },
  'runs.rerunError.approvalAlreadyCreated': { en: 'This execution already created an approval; it cannot be re-run.', zh: '该执行已创建审批，无法重新执行。' },
  'runs.rerunError.ruleMissingOrDisabled': { en: 'The rule is missing or disabled; cannot re-run.', zh: '规则缺失或已停用，无法重新执行。' },
  'runs.rerunError.ruleChanged': { en: "The rule's actions changed since this run; cannot re-run safely.", zh: '规则动作在此次运行后已变更，无法安全重新执行。' },
  'runs.rerunError.ledgerEvidenceMissing': { en: 'Retry evidence for this execution is missing.', zh: '该执行的重试证据缺失。' },
  'runs.rerunError.sheetDeleted': { en: "The rule's sheet has been deleted, so nothing was re-run. Restore the sheet and try again.", zh: '规则所在的表已被删除，未重新执行。请先恢复该表后重试。' },
  'runs.rerunError.targetRecordMissing': {
    en: 'Every step was skipped because the trigger record no longer exists; re-running cannot change that.',
    zh: '触发记录已不存在，该执行的所有步骤均已跳过，重新执行也不会有任何变化。',
  },
  'runs.rerunError.integrationRunEventDisabled': { en: 'Integration run-finished triggers are turned off on this deployment; nothing was re-run.', zh: '本部署未开启集成运行完成触发，未重新执行。' },
  'runs.rerunError.integrationRunFinishedCreatorUnauthorized': {
    en: "The rule's creator no longer holds the integration read permission, or the rule's binding changed; nothing was re-run.",
    zh: '规则创建人已无集成读取权限，或规则绑定已变更，未重新执行。',
  },
  'runs.rerunError.integrationRunFinishedRetryUnauthorized': { en: "Re-running this execution needs the integration read permission in the rule's tenant.", zh: '重新执行此执行需要你在规则所属租户内具备集成读取权限。' },
  'runs.rerunError.runIntegrationJobRetryUnauthorized': { en: "Re-running this execution needs the job permission in the rule's tenant, or it could not be checked.", zh: '重新执行此执行需要你在规则所属租户内具备运行任务的权限，或权限无法校验。' },
  'runs.rerunError.callConnectionDisabled': { en: 'Calling a connection from an automation is turned off on this deployment, so this execution cannot be re-run.', zh: '本部署未开启自动化调用连接，无法重新执行此执行。' },
  'runs.rerunError.callConnectionScheduleDisabled': { en: 'Scheduled reads are turned off on this deployment, so this execution cannot be re-run. Use the manual preview.', zh: '本部署没有开启定时读取，无法重新执行此执行。请用手动预览。' },
  'runs.rerunError.callConnectionUserUnauthorized': { en: "Re-running this execution needs your own access to the rule's connection operations, or it could not be checked.", zh: '重新执行此执行需要你本人有权使用该规则调用的连接操作，或者暂时无法核实。' },
  'runs.rerunError.callConnectionRuleNotRunnable': { en: 'This rule uses a step option that is turned off on this deployment, its sheet no longer qualifies, or a connection it reads changed after the rule was saved, so this execution cannot be re-run. In the last case, saving the rule again helps its next runs, not this one.', zh: '该规则用到的某项步骤功能在本部署未开启，所在表格已不符合条件，或规则保存后用到的连接有变化，无法重新执行此执行。如果是连接有变化，重新保存规则后，以后的运行会恢复，这一次仍不能重新执行。' },
  'runs.rerunError.adminRequired': { en: 'Re-running an execution requires admin privileges.', zh: '重新执行需要管理员权限。' },
  'runs.rerunError.generic': { en: 'Re-run failed.', zh: '重新执行失败。' },
  'resultWriteback.title': { en: 'Approval-result writeback (optional)', zh: '审批结果写回（可选）' },
  'resultWriteback.hint': {
    en: 'On approval, write the outcome back onto the source record. Each field is optional.',
    zh: '审批通过后，将审批结果写回到来源记录。每个字段均为可选。',
  },
  'resultWriteback.statusField': { en: 'Status field', zh: '状态字段' },
  'resultWriteback.approverField': { en: 'Approver field', zh: '审批人字段' },
  'resultWriteback.completedAtField': { en: 'Completed-at field', zh: '完成时间字段' },
  'resultWriteback.none': { en: '(not written)', zh: '（不写回）' },
  'resultWriteback.markUnknown': { en: 'unknown field', zh: '未知字段' },
  'resultWriteback.markIncompatible': { en: 'incompatible', zh: '不兼容' },
  'resultWriteback.outcomeValuesTitle': { en: 'Approval outcome → written value', zh: '审批结果 → 写入值' },
  'resultWriteback.outcomeValuesHint': {
    en: 'Optional. Leave a row empty to write the raw outcome (approved / rejected / …). Pick a value so a single-select status field keeps its own options.',
    zh: '可选。留空则写入英文原文（approved / rejected / …）。选择写入值后，单选状态字段就不必再新增名为 approved 的选项。',
  },
  'resultWriteback.onNonApproved': { en: 'Also write non-approved outcomes', zh: '非通过结果也写回' },
  'resultWriteback.rawValuePrefix': { en: 'Write the raw value', zh: '写入原文' },
  'resultWriteback.outcome.approved': { en: 'Approved', zh: '通过' },
  'resultWriteback.outcome.rejected': { en: 'Rejected', zh: '拒绝' },
  'resultWriteback.outcome.revoked': { en: 'Revoked', zh: '撤销' },
  'resultWriteback.outcome.cancelled': { en: 'Cancelled', zh: '取消' },
  // The marked entry in an OUTCOME-value picker is a written VALUE, not a field — 'markUnknown' above
  // ("unknown field") belongs to the three FIELD pickers and would mislabel it.
  'resultWriteback.markUnknownOption': { en: 'not an option', zh: '不在选项中' },
  // #5742 save blocker — the client mirror of the backend's select-option check. Placeholders are filled by
  // automationResultWritebackOptionMissingMessage below (field name / written value / outcome label).
  'resultWriteback.optionMissingBlocker': {
    en: 'Status field "{field}" has no option "{value}" ({outcome}) — pick the value to write below.',
    zh: '状态字段「{field}」的选项不含「{value}」（{outcome}），请在下方选择要写入的选项',
  },
}

type UnknownAutomationString = string & Record<never, never>

export function automationLabel(key: AutomationLabelKey, isZh: boolean): string {
  const entry = LABELS[key]
  return isZh ? entry.zh : entry.en
}

/** #5742: the four terminal approval outcomes a result-writeback can carry, in editor order. */
export const AUTOMATION_RESULT_WRITEBACK_OUTCOMES = ['approved', 'rejected', 'revoked', 'cancelled'] as const
export type AutomationResultWritebackOutcome = typeof AUTOMATION_RESULT_WRITEBACK_OUTCOMES[number]

export function automationResultWritebackOutcomeLabel(
  outcome: AutomationResultWritebackOutcome | UnknownAutomationString,
  isZh: boolean,
): string {
  if (outcome === 'approved') return automationLabel('resultWriteback.outcome.approved', isZh)
  if (outcome === 'rejected') return automationLabel('resultWriteback.outcome.rejected', isZh)
  if (outcome === 'revoked') return automationLabel('resultWriteback.outcome.revoked', isZh)
  if (outcome === 'cancelled') return automationLabel('resultWriteback.outcome.cancelled', isZh)
  return String(outcome)
}

/**
 * #5742 save blocker text: the client mirror of the backend select-option check
 * (resultWritebackFieldTypeError). Names the field, the value that WOULD be written (the resolved
 * outcomeValues mapping, or the raw outcome when no mapping is declared) and which outcome it is for.
 */
export function automationResultWritebackOptionMissingMessage(
  params: { fieldName: string; value: string; outcome: AutomationResultWritebackOutcome | UnknownAutomationString },
  isZh: boolean,
): string {
  return automationLabel('resultWriteback.optionMissingBlocker', isZh)
    .replace('{field}', params.fieldName)
    .replace('{value}', params.value)
    .replace('{outcome}', automationResultWritebackOutcomeLabel(params.outcome, isZh))
}

export function automationStatusLabel(status: AutomationStatus | UnknownAutomationString, isZh: boolean): string {
  if (status === 'success') return automationLabel('status.success', isZh)
  if (status === 'failed') return automationLabel('status.failed', isZh)
  if (status === 'skipped') return automationLabel('status.skipped', isZh)
  if (status === 'outcome_unknown') return automationLabel('status.outcomeUnknown', isZh)
  if (status === 'running') return automationLabel('status.running', isZh)
  if (status === 'resolved') return automationLabel('status.resolved', isZh)
  if (status === 'queued') return automationLabel('status.queued', isZh)
  if (status === 'suspended') return automationLabel('status.suspended', isZh)
  if (status === 'rejected') return automationLabel('status.rejected', isZh)
  if (status === 'errored') return automationLabel('status.errored', isZh)
  return String(status)
}

/** The backend's values-free "trigger record is gone" code (automation-executor.ts TARGET_RECORD_MISSING_SKIP_REASON). */
const TARGET_RECORD_MISSING_REASON = 'target_record_missing'

/**
 * The backend's values-free send_email "nothing was sent" step output (automation-executor.ts legacy and
 * two-phase paths, tokens from notification-delivery-outcome.ts SEND_EMAIL_OUTCOME_REASONS): the step is
 * `skipped` and carries `{ outcome: 'not_sent', reason: <token>, notificationStatus: <channel status> }`.
 * The three marker keys are rendered as one sentence and dropped from the JSON; ids and counts stay raw.
 */
const SEND_EMAIL_NOT_SENT_OUTCOME = 'not_sent'
const SEND_EMAIL_NOT_SENT_REASON_KEYS: Readonly<Record<string, AutomationLabelKey>> = {
  email_transport_simulated: 'log.reason.emailTransportSimulated',
  email_transport_disabled: 'log.reason.emailTransportDisabled',
  email_no_recipients: 'log.reason.emailNoRecipients',
}
const SEND_EMAIL_NOT_SENT_STRIP = ['outcome', 'reason', 'notificationStatus']

export interface AutomationStepOutputView {
  /** Localised sentence for a recognised values-free reason code in the step output, else null. */
  reason: string | null
  /** The output with the recognised marker keys removed (null when nothing is left), else the output as-is. */
  output: unknown
}

/**
 * 客户反馈 2026-09-24 #3 final review F1 — a step's `output` is rendered as one-line JSON, so the backend's
 * internal reason codes reached a zh customer verbatim ("reason":"target_record_missing"). This recognises the
 * three values-free markers the #3 fix writes and returns a sentence for each, plus the output WITHOUT those
 * keys (ids and any other keys stay raw — this module's scope keeps ids raw). Anything else is untouched:
 *   { reason: 'target_record_missing', noop: true } → update_record no-op (status stays success)
 *   { reason: 'target_record_missing' }             → skipped same-base delete of a vanished trigger record
 *   { backwriteSkipped: 'target_record_missing' }   → same-base approval-result writeback found its record gone
 * A cross-base `backwriteSkipped` carries an error sentence, not this code, and is left raw on purpose.
 * Delivery-result truthfulness adds the send_email "nothing was sent" markers (see SEND_EMAIL_NOT_SENT_REASON_KEYS):
 *   { outcome: 'not_sent', reason: 'email_transport_simulated' | 'email_transport_disabled' | 'email_no_recipients',
 *     notificationStatus } → one sentence; those three keys are dropped, notificationId / recipientCount stay raw.
 */
export function automationStepOutputView(output: unknown, isZh: boolean): AutomationStepOutputView {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return { reason: null, output }
  const record = output as Record<string, unknown>
  // 客户反馈 2026-10-21 (a): a DingTalk person message that skipped recipients reads as a count sentence
  // ("0 人收到：N 人未绑定钉钉"), never as ids. The reason code and the per-cause counts are dropped from
  // the JSON below. Item 1 follow-up: the stored skipped user ids (skippedUserIds) are dropped too, so the
  // run log says how many were skipped, never who.
  const dingTalkOutcome = readDingTalkRecipientOutcome(output)
  if (dingTalkOutcome) {
    const strip = ['skippedReasonCounts', 'skippedUserIds', ...(record.reason === DINGTALK_RECIPIENTS_UNREACHABLE_REASON ? ['reason'] : [])]
    const rest = Object.fromEntries(Object.entries(record).filter(([k]) => !strip.includes(k)))
    return {
      reason: automationDingTalkRecipientOutcomeText(dingTalkOutcome, isZh),
      output: Object.keys(rest).length > 0 ? rest : null,
    }
  }
  let key: AutomationLabelKey | null = null
  let strip: string[] = []
  const notSentKey = record.outcome === SEND_EMAIL_NOT_SENT_OUTCOME && typeof record.reason === 'string'
    ? SEND_EMAIL_NOT_SENT_REASON_KEYS[record.reason] ?? null
    : null
  if (notSentKey) {
    key = notSentKey
    strip = SEND_EMAIL_NOT_SENT_STRIP
  } else if (record.reason === TARGET_RECORD_MISSING_REASON) {
    if (record.noop === true) {
      key = 'log.reason.targetRecordMissingNoop'
      strip = ['reason', 'noop']
    } else {
      key = 'log.reason.targetRecordMissing'
      strip = ['reason']
    }
  } else if (record.backwriteSkipped === TARGET_RECORD_MISSING_REASON) {
    key = 'log.reason.backwriteTargetRecordMissing'
    strip = ['backwriteSkipped']
  }
  if (!key) return { reason: null, output }
  const rest = Object.fromEntries(Object.entries(record).filter(([k]) => !strip.includes(k)))
  return { reason: automationLabel(key, isZh), output: Object.keys(rest).length > 0 ? rest : null }
}

export function callConnectionUnlistedText(count: number, isZh: boolean): string {
  return isZh
    ? `有 ${count} 条已批准的读取找不到对应连接，没有列出来。`
    : `${count} approved reads did not match a connection and are not listed.`
}

export function callConnectionInactiveText(count: number, isZh: boolean): string {
  return isZh
    ? `有 ${count} 条读取的连接已停用，没有列出来。`
    : `${count} reads use a connection that is switched off and are not listed.`
}

export function callConnectionUnsharedText(count: number, isZh: boolean): string {
  return isZh
    ? `有 ${count} 条读取用的是他人的连接，目前没有可用的共享，没有列出来。`
    : `${count} reads use another person's connection that is not shared at present and are not listed.`
}

export function callConnectionReferenceChoiceLabel(stepName: string, column: string | null, isZh: boolean): string {
  if (column === null) {
    const rows = automationLabel('callConnection.rowCount', isZh)
    return isZh ? `${stepName} 的${rows}` : `${rows} of ${stepName}`
  }
  return isZh ? `${stepName} 的「${column}」` : `${stepName}: ${column}`
}

const RESHAPE_FN_LABELS: Readonly<Record<string, { zh: string; en: string }>> = Object.freeze({
  trim: { zh: '去掉两端空白', en: 'Trim spaces' },
  upper: { zh: '转成大写', en: 'Upper case' },
  lower: { zh: '转成小写', en: 'Lower case' },
  toNumber: { zh: '转成数字', en: 'Make a number' },
  toDate: { zh: '转成日期', en: 'Make a date' },
  defaultValue: { zh: '缺了就填', en: 'Fill when empty' },
  concat: { zh: '拼接', en: 'Join text' },
  dictMap: { zh: '对照表', en: 'Lookup table' },
})

export function reshapeFunctionLabel(fn: string, isZh: boolean): string {
  const row = RESHAPE_FN_LABELS[fn]
  if (!row) return automationLabel('reshape.fnUnknown', isZh)
  return isZh ? row.zh : row.en
}

/** One line for a reshape step: the action name and how many columns it writes. */
export function transformRecordsSummaryText(columnCount: number, isZh: boolean): string {
  const label = automationActionTypeLabel('transform_records', isZh)
  if (isZh) return `${label}：${columnCount} 列`
  const noun = columnCount === 1 ? 'column' : 'columns'
  return `${label}: ${columnCount} ${noun}`
}

/** Everyday save-block copy for a reshape step. `detail` is a step name or a column name. */
export function transformBlockText(code: string, index: number | null, isZh: boolean, detail?: string): string {
  const step = index === null ? '' : (isZh ? `动作 ${index + 1}：` : `Action ${index + 1}: `)
  const zh = isZh
  const named = detail ? (zh ? `「${detail}」` : `"${detail}"`) : ''
  switch (code) {
    case 'switch_off':
      return zh
        ? '本部署没有开启「读取外部连接」，带「转换读到的数据」的规则不能保存。这一步会原样留着。'
        : 'This deployment has not enabled reading an external connection, so a rule that reshapes rows cannot be saved. This step stays as it was.'
    case 'step_outputs':
      return zh
        ? '本部署没有开步骤结果，带「转换读到的数据」的规则不能保存。这一步会原样留着。'
        : 'Step results are off on this deployment, so a rule that reshapes rows cannot be saved. This step stays as it was.'
    case 'forward':
      return step + (zh ? `数据来自的步骤${named}还在这一步后面。` : `the step this one reads ${named} is still later in the rule.`)
    case 'ref_unknown':
      return step + (zh ? `数据来自的步骤${named}不存在。` : `the step this one reads ${named} does not exist.`)
    case 'ref_self':
      return step + (zh ? '不能用来自自己这一步的数据。' : 'this step cannot read its own rows.')
    case 'column_missing':
      return step + (zh ? `来源里没有${named}这一列。` : `the source has no column ${named}.`)
    case 'column_clash':
      return step + (zh ? `点选的那一行和来源步骤都有${named}这一列。` : `the picked row and the source step both have the column ${named}.`)
    case 'dict_duplicate':
      return step + (zh ? `对照表里原值「${detail ?? ''}」写了两行。` : `the table lists "${detail ?? ''}" twice.`)
    case 'with_row':
      return step + (zh ? '并入点选的那一行之前，要先在第一个读取上设好点选行。' : 'merging the picked row needs that row set on the first read.')
    case 'duplicate_target':
      return step + (zh ? `目标列名${named}用了两次。` : `the target column ${named} is used twice.`)
    case 'target_field':
      return step + (zh ? '目标列名要以字母或下划线开头，最长 64 位。' : 'a target column name must start with a letter or underscore, at most 64 characters.')
    case 'step_key':
      return step + (zh ? '步骤名要以字母开头，后面只含字母、数字和下划线，最长 32 位。' : 'the step name must start with a letter, then only letters, digits or underscores, at most 32 characters.')
    case 'needs_call':
      return zh
        ? '「转换读到的数据」前面要有一个「读取外部连接」。'
        : 'Reshaping rows needs an earlier Read an external connection in the same rule.'
    case 'transform_first':
      return zh
        ? '「转换读到的数据」不能是第一个动作。'
        : 'Reshaping rows cannot be the first action.'
    default:
      return step + (zh
        ? '这一步的填写无法保存，请检查来源、列名和处理方式。'
        : 'this step cannot be saved. Check the source, the column names and the processing.')
  }
}

/** One line for a step. No internal ids. The fallback is the action name alone. */
export function callConnectionSummaryText(objectLabel: string, isZh: boolean): string {
  const label = automationActionTypeLabel('call_connection', isZh)
  const name = objectLabel.trim()
  if (!name) return label
  return isZh ? `${label}：${name}` : `${label}: ${name}`
}

/** Everyday save-block copy. `index` is 0-based; null for a reason about the whole rule. `detail` names the step or column when the block is about one. */
export function callConnectionBlockText(code: string, index: number | null, isZh: boolean, detail?: string): string {
  const step = index === null ? '' : (isZh ? `动作 ${index + 1}：` : `Action ${index + 1}: `)
  const zh = isZh
  switch (code) {
    case 'switch_off':
      return zh
        ? '本部署没有开启「读取外部连接」，带这个动作的规则不能保存。'
        : 'This deployment has not enabled reading an external connection, so a rule that has it cannot be saved.'
    case 'step_outputs':
      return zh
        ? '本部署没有开步骤结果。请去掉步骤名，也不要用前面步骤的结果当编号。'
        : 'Step results are off on this deployment. Remove the step name, and do not fill the number from an earlier step.'
    case 'trigger_type':
      return zh
        ? '「读取外部连接」只能用在按钟点或按间隔的定时触发上。'
        : 'Read an external connection only runs on a clock schedule or a timed interval.'
    case 'too_often_interval':
      return zh
        ? '读取外部连接两次运行至少隔 15 分钟。请把间隔改到 15 分钟或更长。'
        : 'Read an external connection must wait at least 15 minutes between runs. Set the interval to 15 minutes or more.'
    case 'too_often_cron':
      return zh
        ? '按钟点运行时，相邻两次至少隔 15 分钟。请改成更疏的钟点。'
        : 'On a clock schedule, runs must be at least 15 minutes apart. Choose a sparser clock.'
    case 'cron':
      return zh
        ? '钟点需要写成 5 段，现在这组不能用。'
        : 'The clock needs five fields. This one cannot be used.'
    case 'timezone':
      return zh
        ? '按钟点运行需要一个有效的时区。'
        : 'A clock schedule needs a valid time zone.'
    case 'conditions':
      return zh
        ? '带「读取外部连接」的规则不能设置条件。定时触发没有记录可判断，请去掉所有条件。'
        : 'A rule that reads an external connection cannot have conditions. A schedule has no record to test, so remove every condition.'
    case 'nested':
      return zh ? '读取和转换只能放在最外层或条件分支里。' : 'Reads and conversions belong at the top level or inside a condition branch.'
    case 'branch_off':
      return automationLabel('conditionBranch.stepsOff', zh)
    case 'branch_key':
      return zh ? '分支键必须唯一。请使用字母、数字、下划线或短横线。' : 'Use a unique branch key with letters, digits, underscores or hyphens.'
    case 'branch_row_input':
      return zh ? '点选行只能设在第一个顶层读取上。' : 'Set the picked row on the first top-level read.'
    case 'ambiguous_write_back':
      return zh ? '写回结果取决于分支。请在分支后加一个读取或转换。' : 'The result depends on the branch. Add a read or conversion after it to write back.'
    case 'pair':
      return zh
        ? '规则的第一个动作也必须是「读取外部连接」。'
        : 'The first action of the rule must also be Read an external connection.'
    case 'max':
      return zh
        ? '一条规则最多 8 个「读取外部连接」。'
        : 'A rule can have at most 8 Read an external connection actions.'
    case 'suspending':
      return zh
        ? '「读取外部连接」不能和发起审批、等待回调放在同一条规则里。'
        : 'Read an external connection cannot share a rule with start approval or wait for callback.'
    case 'foreign_steps':
      return step + (zh
        ? '这里不能用前面步骤的结果，请去掉这种引用。只有「读取外部连接」的编号和分支的条件能用。'
        : 'the result of an earlier step cannot be used here. Remove it. Only the number on Read an external connection and the conditions of a branch can use it.')
    case 'foreign_row':
      return step + (zh
        ? '这里不能用点选的那一行，请去掉这种引用。只有「读取外部连接」的编号能用。'
        : 'the picked row cannot be used here. Remove it. Only the number on Read an external connection can use it.')
    case 'step_condition':
      return zh ? '有分支条件引用的步骤结果写法不对，请重新选择。' : 'A branch condition names a step result the wrong way. Choose it again.'
    case 'key_required':
      return step + (zh ? '单条读取必须填写编号。' : 'a single-record read must have a number.')
    case 'key_unused':
      return step + (zh ? '这个读取不用填编号，请留空。' : 'this read does not use a number. Leave it empty.')
    case 'key_plain':
      return step + (zh ? '编号请填 1 到 128 个字，不要带控制字符。' : 'the number must be 1 to 128 characters, with no control characters.')
    case 'key_reference':
    case 'key_type':
      return step + (zh ? '用前面步骤的结果时，整段必须是那一步的某一列，或那一步的行数。' : 'a value taken from an earlier step must be exactly one column of that step, or that step\'s row count.')
    case 'step_key':
      return step + (zh ? '步骤名要以字母开头，后面只含字母、数字和下划线，最长 32 位。' : 'the step name must start with a letter, then only letters, digits or underscores, at most 32 characters.')
    case 'step_key_duplicate':
      return step + (zh ? '这个步骤名和规则里另一个步骤重了。' : 'this step name is already used by another step in the rule.')
    case 'step_key_invalid':
      return step + (zh ? '这个步骤名不能用。请换一个以字母开头的名字。' : 'this step name cannot be used. Pick another name that starts with a letter.')
    case 'forward':
      return step + (zh
        ? `编号只能用更前面步骤的结果${detail ? `（用到的步骤：${detail}）` : ''}。`
        : `the number can only use the result of an earlier step${detail ? ` (step: ${detail})` : ''}.`)
    case 'ref_unknown':
      return step + (zh
        ? `编号用到的步骤或列不存在${detail ? `（用到的步骤：${detail}）` : ''}。`
        : `the number names a step or a column that does not exist${detail ? ` (step: ${detail})` : ''}.`)
    case 'ref_self':
      return step + (zh ? '不能用自己这一步的结果。' : 'a step cannot use its own result.')
    case 'step_key_many':
      return step + (zh ? '一条规则最多 8 个有步骤名的动作。' : 'a rule can have at most 8 actions with a step name.')
    case 'foreign_step_key':
      return step + (zh
        ? '只有「读取外部连接」和「转换读到的数据」可以填写步骤名。'
        : 'only Read an external connection, and reshaping the rows that were read, can have a step name.')
    case 'preview_only':
      return zh
        ? '这样的规则只能预览，不能启用。请先关闭这里，在规则列表里停用它，再回来修改。'
        : 'A rule like this can only be previewed. It cannot be switched on. Close this, switch it off in the rule list, then come back to change it.'
    case 'schedule_off':
      return zh
        ? '本部署没有开启定时读取，这条规则只能预览。请先停用再保存。'
        : 'Scheduled reads are turned off on this deployment, so this rule can only be previewed. Switch it off before saving.'
    case 'row_duplicate':
      return step + (zh ? '点选行里的名称不能重复。' : 'a picked-row name is used twice.')
    case 'row_field':
      return step + (zh
        ? `点选行的${detail ? `「${detail}」` : '这一列'}要用本表的文本、数字、日期或选项。`
        : `the picked-row column ${detail ? `"${detail}"` : ''} must be a text, number, date or choice field of this sheet.`)
    case 'row_late':
      return step + (zh ? '点选行只能设在第一个「读取外部连接」上。' : 'the picked row belongs on the first Read an external connection.')
    case 'row_checkbox':
      return step + (zh ? '编号不能用勾选框：是或否没法当编号去查。' : 'the number cannot use a checkbox: yes or no is not a key to look up.')
    case 'row_undeclared':
      return step + (zh ? '编号用了点选行里没有的名称。' : 'the number names a picked-row column that was not declared.')
    case 'row_input':
      return step + (zh
        ? '点选行要有 1 到 16 个名称，每个名称用字母或下划线开头。'
        : 'the picked row needs 1 to 16 names, each starting with a letter or underscore.')
    case 'write_back_incomplete':
      return step + (zh
        ? '有一行写回还没填完。请补齐，或删掉这一行。'
        : 'A write-back row is unfinished. Complete it, or remove that row.')
    case 'write_back_field':
      return step + (detail
        ? (zh ? `「${detail}」不能写回，请换一个字段。` : `"${detail}" cannot be written back to. Choose another field.`)
        : (zh ? '写回到的字段已不在本表，请换一个字段。' : 'a field it writes back to is no longer on this sheet. Choose another field.'))
    case 'write_back_column':
      return step + (zh
        ? '写回用了最后一步没有的列。请重新选择写回的来源列。'
        : 'The write-back uses a column the last step does not have. Choose the source column again.')
    case 'choose_read':
    case 'config_id':
    case 'not_object':
    case 'kind':
    case 'operation_required':
      return step + (zh ? '请选择一个已批准的读取。' : 'choose an approved read.')
    default:
      return step + (zh ? '这一步的填写无法保存，请重新选择读取并检查编号。' : 'this step cannot be saved. Choose the read again and check the number.')
  }
}

export function automationActionTypeLabel(type: AutomationActionType | UnknownAutomationString, isZh: boolean): string {
  switch (type) {
    case 'update_record':
      return isZh ? '更新记录' : 'Update record'
    case 'create_record':
      return isZh ? '创建记录' : 'Create record'
    case 'send_webhook':
      return isZh ? '发送 Webhook' : 'Send webhook'
    case 'send_notification':
    case 'notify':
      return isZh ? '发送通知' : 'Send notification'
    case 'start_approval':
      return isZh ? '发起审批' : 'Start approval'
    case 'send_email':
      return isZh ? '发送邮件' : 'Send email'
    case 'send_dingtalk_group_message':
      return isZh ? '发送钉钉群消息' : 'Send DingTalk group message'
    case 'send_dingtalk_person_message':
      return isZh ? '发送钉钉个人消息' : 'Send DingTalk person message'
    case 'send_dingtalk_approval_card':
      return isZh ? '发送审批卡片（钉钉）' : 'Send approval card (DingTalk)'
    case 'delete_record':
      return isZh ? '删除记录' : 'Delete record'
    case 'lock_record':
      return isZh ? '锁定记录' : 'Lock record'
    case 'wait_for_callback':
      return isZh ? '等待回调（挂起）' : 'Wait for callback (suspend)'
    case 'condition_branch':
      return isZh ? '条件分支' : 'Condition branch'
    case 'parallel_branch':
      return isZh ? '并行分支' : 'Parallel branch'
    case 'write_approval_form_values':
      // Product copy: create-from-approval (FWB-1). Technical action id remains write_approval_form_values.
      return isZh ? '审批数据回写' : 'Write back approval data'
    case 'run_integration_job':
      // R-69 1b-iii: dry run only (the save refuses any apply mode).
      return isZh ? '运行集成任务（仅预演）' : 'Run integration job (dry run)'
    case 'call_connection':
      return isZh ? '读取外部连接' : 'Read an external connection'
    case 'transform_records':
      return isZh ? '转换读到的数据' : 'Reshape the rows that were read'
    case 'update_field':
      return isZh ? '更新字段值' : 'Update field value'
    default:
      return String(type)
  }
}

export function automationTriggerTypeLabel(type: AutomationTriggerType | UnknownAutomationString, isZh: boolean): string {
  switch (type) {
    case 'record.created':
      return isZh ? '当记录创建时' : 'When record created'
    case 'record.updated':
      return isZh ? '当记录更新时' : 'When record updated'
    case 'record.deleted':
      return isZh ? '当记录删除时' : 'When record deleted'
    case 'field.value_changed':
      return isZh ? '当字段值变化时' : 'When field value changed'
    case 'schedule.cron':
      return isZh ? '定时计划（cron）' : 'Schedule (cron)'
    case 'schedule.interval':
      return isZh ? '定时计划（间隔）' : 'Schedule (interval)'
    case 'schedule.date_field':
      return isZh ? '日期提醒（按日期字段）' : 'Date reminder (by date field)'
    case 'webhook.received':
      return isZh ? '收到 Webhook 时' : 'Webhook received'
    case 'form.submitted':
      return isZh ? '当表单提交时' : 'When form submitted'
    case 'approval.completed':
      return isZh ? '当审批完成时' : 'When approval completes'
    case 'approval.task_created':
      return isZh ? '当产生新审批待办时' : 'When an approval task is created'
    case 'integration.run_finished':
      return isZh ? '当集成作业运行完成时' : 'When an integration job run finishes'
    case 'field.changed':
      return isZh ? '当字段变化时' : 'When field changed'
    default:
      return String(type)
  }
}

export function automationTriggerConditionLabel(condition: AutomationTriggerCondition | UnknownAutomationString, isZh: boolean): string {
  switch (condition) {
    case 'any':
      return isZh ? '任意变化' : 'Any change'
    case 'equals':
      return isZh ? '等于' : 'Equals'
    case 'changed_to':
      return isZh ? '变更为' : 'Changed to'
    default:
      return String(condition)
  }
}

// ---------------------------------------------------------------------------------------------------------
// A7a (客户反馈 2026-09-24 #4c): schedule-trigger time copy. Every string that names a time says WHICH
// clock it is on. A rule on the business timezone never mentions UTC; a legacy rule still on UTC says so
// and shows the business-time equivalent. The time math lives in automation-trigger-timezone.ts.
// ---------------------------------------------------------------------------------------------------------

/** Human name of a trigger timezone: Asia/Shanghai → 北京时间 / Beijing time; UTC → UTC; else the IANA id. */
export function automationTimezoneDisplayName(timezone: string, isZh: boolean): string {
  if (timezone === 'Asia/Shanghai') return isZh ? '北京时间' : 'Beijing time'
  if (isUtcTriggerTimezone(timezone)) return 'UTC'
  return timezone
}

function dayShiftPrefix(dayShift: number, isZh: boolean): string {
  if (dayShift > 0) return isZh ? '次日 ' : 'next day '
  if (dayShift < 0) return isZh ? '前一天 ' : 'previous day '
  return ''
}

/** "00:00 (北京时间)" / "00:00 UTC (北京时间 08:00)" — a wall-clock time labelled with its clock. */
function automationClockTimeLabel(time: string, timezone: string, isZh: boolean): string {
  const business = automationBusinessTimezone()
  const businessName = automationTimezoneDisplayName(business, isZh)
  if (timezone === business) return isZh ? `${time}（${businessName}）` : `${time} (${businessName})`
  if (isUtcTriggerTimezone(timezone) && !isUtcTriggerTimezone(business)) {
    const inBusiness = utcTimeOfDayInZone(time, business)
    const prefix = dayShiftPrefix(inBusiness.dayShift, isZh)
    return isZh
      ? `${time} UTC（${businessName} ${prefix}${inBusiness.time}）`
      : `${time} UTC (${prefix}${inBusiness.time} ${businessName})`
  }
  const name = automationTimezoneDisplayName(timezone, isZh)
  return isZh ? `${time}（${name}）` : `${time} (${name})`
}

/**
 * Cron preset labels. The two wall-clock presets name their clock (A7a: the old "每天午夜 / Daily at
 * midnight" was untrue for the UTC rules the editor used to save — `0 0 * * *` fired at 08:00 Beijing).
 * `timezone` = the rule's effective timezone; omitted = the business timezone new rules are saved with.
 */
export function automationCronPresetLabel(
  value: AutomationCronPresetValue | UnknownAutomationString,
  isZh: boolean,
  timezone: string = automationBusinessTimezone(),
): string {
  switch (value) {
    case '*/5 * * * *':
      return isZh ? '每 5 分钟' : 'Every 5 minutes'
    case '0 * * * *':
      return isZh ? '每小时' : 'Every hour'
    case '0 0 * * *': {
      const at = automationClockTimeLabel('00:00', timezone, isZh)
      return isZh ? `每天 ${at}` : `Daily at ${at}`
    }
    case '0 0 * * 1': {
      const at = automationClockTimeLabel('00:00', timezone, isZh)
      return isZh ? `每周一 ${at}` : `Weekly, Monday ${at}`
    }
    case 'custom':
      return isZh ? '自定义' : 'Custom'
    default:
      return String(value)
  }
}

/** The cron section's clock line. */
export function automationCronTimezoneHint(timezone: string, isZh: boolean): string {
  const name = automationTimezoneDisplayName(timezone, isZh)
  return isZh ? `执行时间按${name}计算（24 小时制）。` : `Run times are on ${name} (24-hour clock).`
}

/** Label above the reminder-time picker: plain "提醒时间" on the business timezone, else names the clock. */
export function automationReminderTimeLabel(timezone: string, isZh: boolean): string {
  if (timezone === automationBusinessTimezone()) return isZh ? '提醒时间' : 'Reminder time'
  const name = automationTimezoneDisplayName(timezone, isZh)
  return isZh ? `提醒时间（${name}）` : `Reminder time (${name})`
}

/** Placeholder of the reminder-time picker (an empty value = the backend's 09:00 default). */
export function automationReminderTimePlaceholder(isZh: boolean): string {
  return isZh ? '09:00（默认）' : '09:00 (default)'
}

export function automationReminderTimeHint(timezone: string, isZh: boolean): string {
  const name = automationTimezoneDisplayName(timezone, isZh)
  return isZh
    ? `每天到这个时间（${name}）检查一次，到期的记录会收到提醒；系统重启错过了，当天会补发。`
    : `Checked once a day at this time (${name}); records that are due get their reminder. If a restart misses it, it is sent later the same day.`
}

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function exampleDay(day: { year: number; month: number; day: number }, anchorYear: number, isZh: boolean): string {
  if (isZh) return day.year === anchorYear ? `${day.month}月${day.day}日` : `${day.year}年${day.month}月${day.day}日`
  const base = `${EN_MONTHS[day.month - 1]} ${day.day}`
  return day.year === anchorYear ? base : `${base}, ${day.year}`
}

/** The live example line: "例：日期为 9月30日、提前 3 天 → 9月27日 09:00 提醒". */
export function automationDateReminderExampleText(
  example: DateReminderExample,
  timezone: string,
  isZh: boolean,
): string {
  const business = automationBusinessTimezone()
  const anchorYear = example.anchor.year
  const anchor = exampleDay(example.anchor, anchorYear, isZh)
  const reminderDay = exampleDay(example.reminder, anchorYear, isZh)
  const offset = example.offsetDays === 0
    ? (isZh ? '当天' : 'same day')
    : example.direction === 'after'
      ? (isZh ? `延后 ${example.offsetDays} 天` : `${example.offsetDays} day${example.offsetDays === 1 ? '' : 's'} after`)
      : (isZh ? `提前 ${example.offsetDays} 天` : `${example.offsetDays} day${example.offsetDays === 1 ? '' : 's'} before`)
  if (timezone === business) {
    return isZh
      ? `例：日期为 ${anchor}、${offset} → ${reminderDay} ${example.time} 提醒`
      : `e.g. date ${anchor}, ${offset} → reminder on ${reminderDay} at ${example.time}`
  }
  if (isUtcTriggerTimezone(timezone) && !isUtcTriggerTimezone(business)) {
    const businessName = automationTimezoneDisplayName(business, isZh)
    const businessDay = exampleDay(example.business, anchorYear, isZh)
    return isZh
      ? `例：日期为 ${anchor}、${offset} → ${reminderDay} ${example.time} UTC 提醒（即${businessName} ${businessDay} ${example.business.time}）`
      : `e.g. date ${anchor}, ${offset} → reminder on ${reminderDay} at ${example.time} UTC (${businessDay} ${example.business.time} ${businessName})`
  }
  const name = automationTimezoneDisplayName(timezone, isZh)
  return isZh
    ? `例：日期为 ${anchor}、${offset} → ${reminderDay} ${example.time}（${name}）提醒`
    : `e.g. date ${anchor}, ${offset} → reminder on ${reminderDay} at ${example.time} (${name})`
}

function offsetDurationText(offsetMinutes: number, isZh: boolean): string {
  const abs = Math.abs(offsetMinutes)
  const hours = Math.floor(abs / 60)
  const minutes = abs % 60
  if (isZh) return minutes ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`
  const h = `${hours} hour${hours === 1 ? '' : 's'}`
  return minutes ? `${h} ${minutes} minutes` : h
}

/** Business-clock run times of a cron rule, "次日 " / "next day " marked only when the expression restricts days. */
function cronRunTimesText(
  runs: Array<{ time: string; dayShift: number }>,
  restrictsDays: boolean,
  isZh: boolean,
): { text: string; marked: boolean } {
  // A daily expression has no "day" to be relative to: clock order. A day-restricted one: same-day runs first.
  const sorted = [...runs].sort((a, b) =>
    (restrictsDays ? a.dayShift - b.dayShift : 0) || a.time.localeCompare(b.time))
  let marked = false
  const items = sorted.map((run) => {
    if (!restrictsDays || run.dayShift === 0) return run.time
    marked = true
    return `${dayShiftPrefix(run.dayShift, isZh)}${run.time}`
  })
  return { text: items.join(isZh ? '、' : ', '), marked }
}

function cronDayMarkNote(isZh: boolean): string {
  return isZh ? '（“次日”指表达式所写日期的第二天）' : ' ("next day" = the day after the date the expression names)'
}

/** Notice on a legacy rule that is still on UTC (saved before the editor wrote a timezone). */
export function automationLegacyUtcScheduleNotice(
  input:
    | { triggerType: 'schedule.date_field'; timeOfDay: string }
    | { triggerType: 'schedule.cron'; cron: CronSwitchImpact },
  isZh: boolean,
): string {
  const business = automationBusinessTimezone()
  const businessName = automationTimezoneDisplayName(business, isZh)
  if (input.triggerType === 'schedule.date_field') {
    const at = automationClockTimeLabel(input.timeOfDay, 'UTC', isZh)
    return isZh
      ? `这条规则创建较早，按 UTC 计时：当前提醒时间 ${at}。可一键改为${businessName}。`
      : `This rule was created earlier and runs on UTC: the reminder time is ${at}. You can switch it to ${businessName}.`
  }
  const { cron } = input
  const quoted = cron.expression ? (isZh ? `“${cron.expression}”` : ` "${cron.expression}"`) : ''
  if (cron.runs) {
    const before = cronRunTimesText(cron.runs.map((run) => ({ time: run.before, dayShift: run.beforeDayShift })), cron.restrictsDays, isZh)
    const note = before.marked ? cronDayMarkNote(isZh) : ''
    return isZh
      ? `这条规则创建较早，cron 表达式${quoted}按 UTC 计时，实际在${businessName} ${before.text} 执行${note}。可一键改为${businessName}。`
      : `This rule was created earlier and its cron expression${quoted} runs on UTC, i.e. at ${before.text} ${businessName}${note}. You can switch it to ${businessName}.`
  }
  const duration = offsetDurationText(cron.offsetMinutes, isZh)
  const sign = cron.offsetMinutes >= 0
  return isZh
    ? `这条规则创建较早，cron 表达式${quoted}按 UTC 计时，表达式里的时间${sign ? '加' : '减'} ${duration}才是${businessName}。可一键改为${businessName}。`
    : `This rule was created earlier and its cron expression${quoted} runs on UTC: ${sign ? 'add' : 'subtract'} ${duration} to the times in it to get ${businessName}. You can switch it to ${businessName}.`
}

export function automationSwitchToBusinessTimezoneLabel(isZh: boolean): string {
  const name = automationTimezoneDisplayName(automationBusinessTimezone(), isZh)
  return isZh ? `改为${name}` : `Switch to ${name}`
}

export function automationSwitchToBusinessTimezoneTitle(isZh: boolean): string {
  const name = automationTimezoneDisplayName(automationBusinessTimezone(), isZh)
  return isZh ? `改为${name}？` : `Switch to ${name}?`
}

const ZH_DAY_COUNT = ['零', '一', '两', '三']

/** A whole-day shift of a reminder: 0 = same moment, < 0 = earlier, > 0 = later. */
function reminderShiftText(days: number, isZh: boolean): string {
  const abs = Math.abs(days)
  if (isZh) {
    if (days === 0) return '提醒时刻不变'
    return `会比原来${days < 0 ? '早' : '晚'}${ZH_DAY_COUNT[abs] ?? String(abs)}天提醒`
  }
  if (days === 0) return 'fire at the same moment as before'
  return `fire ${abs === 1 ? 'one day' : `${abs} days`} ${days < 0 ? 'earlier' : 'later'} than before`
}

/**
 * Confirm text for the explicit UTC → business-timezone switch. Every sentence is generated from the computed
 * impact (automation-trigger-timezone.ts legacyUtcSwitchImpact / analyzeCronForBusinessSwitch), which mirrors
 * the backend's day-bucketing; the web spec cross-checks it against the backend function. `fieldType` = the
 * rule's date field type when known (the backend buckets a `date` field by its literal day and a `dateTime`
 * field by the zone's calendar day); unknown → both sentences.
 */
export function automationSwitchToBusinessTimezoneConfirm(
  input:
    | { triggerType: 'schedule.date_field'; impact: LegacyUtcSwitchImpact; fieldType?: string | null }
    | { triggerType: 'schedule.cron'; cron: CronSwitchImpact },
  isZh: boolean,
): string {
  const business = automationBusinessTimezone()
  const businessName = automationTimezoneDisplayName(business, isZh)
  if (input.triggerType === 'schedule.cron') {
    const { cron } = input
    const quoted = isZh ? `“${cron.expression}”` : `"${cron.expression}"`
    const duration = offsetDurationText(cron.offsetMinutes, isZh)
    const direction = cron.offsetMinutes >= 0 ? (isZh ? '早' : 'earlier') : (isZh ? '晚' : 'later')
    if (cron.runs) {
      const before = cronRunTimesText(cron.runs.map((run) => ({ time: run.before, dayShift: run.beforeDayShift })), cron.restrictsDays, isZh)
      const after = cronRunTimesText(cron.runs.map((run) => ({ time: run.after, dayShift: 0 })), cron.restrictsDays, isZh)
      const note = before.marked ? cronDayMarkNote(isZh) : ''
      return isZh
        ? `cron 表达式${quoted}不变，改按${businessName}计时：原来在${businessName} ${before.text} 执行${note}，改后在${businessName} ${after.text} 执行，每次都比原来${direction} ${duration}。保存后生效。`
        : `The cron expression ${quoted} stays the same but runs on ${businessName}: it used to run at ${before.text} ${businessName}${note} and will run at ${after.text} ${businessName}, ${duration} ${direction} each time. Takes effect after saving.`
    }
    return isZh
      ? `cron 表达式${quoted}不变，改按${businessName}计时，每次执行都会比原来${direction} ${duration}。保存后生效。`
      : `The cron expression ${quoted} stays the same but runs on ${businessName}, so every run moves ${duration} ${direction}. Takes effect after saving.`
  }

  const { impact } = input
  const showDate = input.fieldType !== 'dateTime'
  const showDateTime = input.fieldType !== 'date' && impact.dateTimeWindow !== null
  const parts: string[] = []
  const crossed = impact.dayShift > 0
    ? (isZh ? '（跨到次日）' : ' (the next day)')
    : impact.dayShift < 0
      ? (isZh ? '（跨到前一天）' : ' (the previous day)')
      : ''
  parts.push(isZh
    ? `提醒时间将由 ${impact.fromTimeOfDay} UTC 换算为${businessName} ${impact.toTimeOfDay}${crossed}。`
    : `The reminder time will be converted from ${impact.fromTimeOfDay} UTC to ${impact.toTimeOfDay} ${businessName}${crossed}.`)
  let anyShift = false
  if (showDate) {
    const days = impact.dateFieldShiftDays
    if (days !== 0) anyShift = true
    const abs = Math.abs(days)
    parts.push(isZh
      ? `“日期”字段：${days === 0 ? '每条提醒的时刻不变' : `每条提醒都会比原来${days < 0 ? '早' : '晚'}${ZH_DAY_COUNT[abs] ?? String(abs)}天`}。`
      : `On a "date" field, every reminder ${days === 0 ? 'fires at the same moment as before' : `fires ${abs === 1 ? 'one day' : `${abs} days`} ${days < 0 ? 'earlier' : 'later'} than before`}.`)
  }
  if (showDateTime && impact.dateTimeWindow) {
    const { start, end } = impact.dateTimeWindow
    const inside = impact.dateTimeInsideShiftDays
    const outside = impact.dateTimeOutsideShiftDays
    if (inside !== 0 || outside !== 0) anyShift = true
    const windowText = start === '00:00'
      ? (isZh ? `${start} 至 ${end} 之前` : `before ${end}`)
      : (isZh ? `${start} 及以后` : `${start} or later`)
    parts.push(isZh
      ? `“日期时间”字段：${businessName} ${windowText}的记录${reminderShiftText(inside, true)}，其余记录${reminderShiftText(outside, true)}。`
      : `On a "date & time" field, records whose ${businessName} is ${windowText} ${reminderShiftText(inside, false)}; all other records ${reminderShiftText(outside, false)}.`)
  }
  if (anyShift) {
    parts.push(isZh
      ? '提醒日变了的记录，保存后可能会多提醒一次。'
      : 'Records whose reminder day changes may get one extra reminder after you save.')
  }
  return parts.join(isZh ? '' : ' ')
}

/**
 * Operator label. With a `fieldType` of a date / date-time field (客户反馈 2026-09-24 #4b) the ordering
 * operators read in time — 晚于 / 早于 (after / before), 不早于 / 不晚于 (on or after / on or before) — instead
 * of 大于 / 小于; the stored operator CODES are unchanged. Which types are temporal is decided in ONE place,
 * automation-condition-values.ts `isTemporalConditionFieldType`, built on the same date-time type predicate the
 * value coercion uses, so the labels and the saved value shape cannot disagree on what is a date-time.
 */
export function automationConditionOperatorLabel(
  operator: ConditionOperator | UnknownAutomationString,
  isZh: boolean,
  fieldType?: string | null,
): string {
  if (fieldType && isTemporalConditionFieldType(fieldType)) {
    switch (operator) {
      case 'greater_than':
        return isZh ? '晚于' : 'After'
      case 'less_than':
        return isZh ? '早于' : 'Before'
      case 'greater_or_equal':
        return isZh ? '不早于' : 'On or after'
      case 'less_or_equal':
        return isZh ? '不晚于' : 'On or before'
      default:
        break
    }
  }
  switch (operator) {
    case 'equals':
      return isZh ? '等于' : 'Equals'
    case 'not_equals':
      return isZh ? '不等于' : 'Not equals'
    case 'contains':
      return isZh ? '包含' : 'Contains'
    case 'not_contains':
      return isZh ? '不包含' : 'Not contains'
    case 'greater_than':
      return isZh ? '大于' : 'Greater than'
    case 'less_than':
      return isZh ? '小于' : 'Less than'
    case 'greater_or_equal':
      return isZh ? '大于等于' : 'Greater or equal'
    case 'less_or_equal':
      return isZh ? '小于等于' : 'Less or equal'
    case 'is_empty':
      return isZh ? '为空' : 'Is empty'
    case 'is_not_empty':
      return isZh ? '不为空' : 'Is not empty'
    case 'in':
      return isZh ? '在列表中' : 'In list'
    case 'not_in':
      return isZh ? '不在列表中' : 'Not in list'
    default:
      return String(operator)
  }
}

export function automationConditionValuePlaceholder(widget: AutomationConditionValueWidget, isArray: boolean, isZh: boolean): string {
  if (isArray) return isZh ? '逗号分隔的值' : 'Comma-separated values'
  if (widget === 'number') return isZh ? '数字' : 'Number'
  if (widget === 'date') return 'YYYY-MM-DD'
  if (widget === 'dateTime') return isZh ? '日期和时间' : 'Date and time'
  if (widget === 'person') return isZh ? '人员' : 'People'
  if (widget === 'link') return isZh ? '关联记录' : 'Linked records'
  return isZh ? '值' : 'Value'
}

export function automationCardTriggerSummary(
  triggerType: AutomationTriggerType | UnknownAutomationString,
  fieldName: string,
  isZh: boolean,
): string {
  if (triggerType === 'field.changed' || triggerType === 'field.value_changed') {
    const rawField = fieldName.trim()
    if (!rawField) return isZh ? '当字段变化时' : 'When a field changes'
    return isZh ? `当“${rawField}”变化时` : `When "${rawField}" changes`
  }
  if (triggerType === 'record.created') return isZh ? '当记录创建时' : 'When a record is created'
  if (triggerType === 'record.updated') return isZh ? '当记录更新时' : 'When a record is updated'
  return automationTriggerTypeLabel(triggerType, isZh)
}

export function automationCardActionSummary(
  actionType: AutomationActionType | UnknownAutomationString,
  fieldName: string,
  isZh: boolean,
): string {
  // F9: `update_field` folded into `update_record`, so a single-field update still names its field
  // here instead of degrading to the bare action label. No field name ⇒ the plain label, as before.
  if (actionType === 'update_field' || actionType === 'update_record') {
    const rawField = fieldName.trim()
    if (!rawField) return automationActionTypeLabel(actionType, isZh)
    return isZh ? `更新“${rawField}”` : `Update "${rawField}"`
  }
  return automationActionTypeLabel(actionType, isZh)
}

export function automationCardLinkLabel(variant: AutomationCardLinkVariant, viewName: string, isZh: boolean): string {
  const key = variant === 'publicForm' ? 'manager.cardOpenPublicForm' : 'manager.cardOpenInternalView'
  return `${automationLabel(key, isZh)}${isZh ? '：' : ': '}${viewName}`
}

export function automationCardLinkSummary(variant: AutomationCardLinkVariant, viewName: string, isZh: boolean): string {
  const key = variant === 'publicForm' ? 'manager.cardPublicForm' : 'manager.cardInternalProcessing'
  return `${automationLabel(key, isZh)}${isZh ? '：' : ': '}${viewName}`
}

export function automationCardStats(count: number, status: AutomationCardStatType, isZh: boolean): string {
  const key = status === 'ok' ? 'manager.statOk' : 'manager.statFail'
  return `${count} ${automationLabel(key, isZh)}`
}

const LAST_RUN_MINUTE_MS = 60 * 1000
const LAST_RUN_HOUR_MS = 60 * LAST_RUN_MINUTE_MS
const LAST_RUN_DAY_MS = 24 * LAST_RUN_HOUR_MS

/**
 * G-B2-23: relative-time text for a rule card's "last run" chip, e.g. "3 分钟前" /
 * "3 minutes ago". Returns '' for an unparseable `iso` timestamp so callers can fail
 * quiet instead of rendering "NaN minutes ago". A timestamp slightly in the future
 * (clock skew between browser and backend) clamps to "just now" rather than a negative
 * duration.
 */
export function automationLastRunRelativeTime(iso: string, now: Date, isZh: boolean): string {
  const thenMs = new Date(iso).getTime()
  if (Number.isNaN(thenMs)) return ''
  const elapsedMs = Math.max(0, now.getTime() - thenMs)
  if (elapsedMs < LAST_RUN_MINUTE_MS) return isZh ? '刚刚' : 'just now'
  if (elapsedMs < LAST_RUN_HOUR_MS) {
    const minutes = Math.floor(elapsedMs / LAST_RUN_MINUTE_MS)
    return isZh ? `${minutes} 分钟前` : `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`
  }
  if (elapsedMs < LAST_RUN_DAY_MS) {
    const hours = Math.floor(elapsedMs / LAST_RUN_HOUR_MS)
    return isZh ? `${hours} 小时前` : `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`
  }
  const days = Math.floor(elapsedMs / LAST_RUN_DAY_MS)
  return isZh ? `${days} 天前` : `${days} ${days === 1 ? 'day' : 'days'} ago`
}

/** Which status color a rule card's "last run" chip keys off of; `'none'` = never run. */
export type AutomationLastRunChipStatus = AutomationExecution['status'] | 'none'

export interface AutomationLastRunChip {
  status: AutomationLastRunChipStatus
  text: string
}

/**
 * G-B2-23: rule card "last run" chip — glanceable status + relative time, without a
 * separate serial round-trip per rule (see `automation-rule-concurrent-merge.ts` for the
 * concurrent fetch/merge that feeds this).
 *
 * `executions` is the most-recent-first page from `getAutomationLogs(sheetId, ruleId, 1)`
 * (0 or 1 entries — this function only ever looks at index 0). An empty array is a
 * *confirmed* "this rule has never run" — distinct from "we haven't fetched yet", which
 * is the caller's `v-if` concern before this function is ever invoked — so it renders the
 * honest "Not run yet" copy rather than a blank chip or a fabricated timestamp.
 */
export function automationLastRunChip(
  executions: readonly AutomationExecution[],
  now: Date,
  isZh: boolean,
): AutomationLastRunChip {
  const latest = executions[0]
  if (!latest) {
    return { status: 'none', text: automationLabel('manager.lastRunNone', isZh) }
  }
  const statusText = automationStatusLabel(latest.status, isZh)
  const relative = automationLastRunRelativeTime(latest.triggeredAt, now, isZh)
  return { status: latest.status, text: relative ? `${statusText} · ${relative}` : statusText }
}

/**
 * B1-06: delete-rule confirmation copy. Deleting a rule is irreversible and takes its execution
 * history entry point with it, so the confirm names the rule and — when stats are already in
 * memory — states its cumulative run counts as the blast radius.
 */
export function automationDeleteRuleConfirmMessage(
  name: string,
  stats: { success: number; failed: number } | undefined,
  isZh: boolean,
): string {
  const title = isZh ? `确定删除规则「${name}」？` : `Delete rule "${name}"?`
  const statsLine = stats
    ? isZh
      ? `该规则累计成功 ${stats.success} 次 / 失败 ${stats.failed} 次。`
      : `This rule has ${stats.success} succeeded / ${stats.failed} failed runs. `
    : ''
  const tail = isZh ? '删除后不可恢复。' : 'This cannot be undone.'
  return `${title}\n${statsLine}${tail}`
}

/** A save refused after its editor was left. Another rule is on screen by then, so the message says which rule it was. */
export function automationLeftSaveFailedMessage(name: string | undefined, reason: string | null, isZh: boolean): string {
  const rule = name?.trim()
  const lead = isZh ? `规则${rule ? `「${rule}」` : ''}没有存下来。` : `The rule${rule ? ` "${rule}"` : ''} was not saved. `
  return `${lead}${reason ?? ''}`.trim()
}

export function automationDingTalkPresetLabel(preset: AutomationDingTalkPreset | UnknownAutomationString, isZh: boolean): string {
  switch (preset) {
    case 'form_request':
      return isZh ? '表单填写' : 'Form request'
    case 'internal_process':
      return automationLabel('dingtalk.internalProcessing', isZh)
    case 'form_and_process':
      return isZh ? '表单 + 处理' : 'Form + processing'
    default:
      return String(preset)
  }
}

export function automationDingTalkTemplateTokenLabel(token: AutomationDingTalkTemplateTokenKey | UnknownAutomationString, isZh: boolean): string {
  switch (token) {
    case 'recordId':
      return isZh ? '记录 ID' : 'Record ID'
    case 'sheetId':
      // W1 G-10: label noun follows the dictionary (数据表); the {{sheetId}} token itself is API surface.
      return isZh ? '数据表 ID' : 'Sheet ID'
    case 'actorId':
      return isZh ? '触发人 ID' : 'Actor ID'
    case 'recordField':
      return isZh ? '记录字段' : 'Record field'
    default:
      return String(token)
  }
}

export function automationDingTalkDestinationScopeLabel(scope: AutomationDingTalkDestinationScope | UnknownAutomationString, isZh: boolean): string {
  switch (scope) {
    case 'org':
      return isZh ? '组织目录' : 'Organization catalog'
    case 'sheet':
      return isZh ? '本数据表' : 'This table'
    case 'private':
      return isZh ? '私有' : 'Private'
    default:
      return String(scope)
  }
}

export function automationDingTalkDestinationSubtitle(scope: AutomationDingTalkDestinationScope, id: string, isZh: boolean): string {
  if (scope === 'org') {
    if (!id) return isZh ? '组织目录' : 'organization catalog'
    return isZh ? `组织目录：${id}` : `organization catalog: ${id}`
  }
  if (scope === 'sheet') {
    if (!id) return isZh ? '本数据表' : 'this table'
    return isZh ? `数据表：${id}` : `sheet: ${id}`
  }
  return isZh ? '私有' : 'private'
}

export function automationDingTalkPersonSubjectLabel(subject: AutomationDingTalkPersonSubject | UnknownAutomationString, isZh: boolean): string {
  switch (subject) {
    case 'member-group':
      return isZh ? '成员组' : 'Member group'
    case 'user':
      return isZh ? '用户' : 'User'
    default:
      return String(subject)
  }
}

export function automationDingTalkPersonAccessLabel(accessLevel: string, isZh: boolean): string {
  return accessLevel ? `${isZh ? '权限：' : 'Access: '}${accessLevel}` : ''
}

export function automationDingTalkPersonStatusLabel(status: AutomationDingTalkPersonStatus | UnknownAutomationString, isZh: boolean): string {
  switch (status) {
    case 'memberGroupCheckedIndividually':
      return isZh ? '成员组成员会逐个检查钉钉投递条件' : 'Member group members are checked individually for DingTalk delivery'
    case 'noDeliveryLink':
      return isZh ? '无钉钉投递关联；关联前个人消息会跳过' : 'No DingTalk delivery link; person message will skip until linked'
    case 'deliveryReadyGrantEnabled':
      return isZh ? '钉钉直接消息已就绪；表单授权已启用' : 'DingTalk direct message ready; form authorization enabled'
    case 'deliveryReadyGrantDisabled':
      return isZh ? '钉钉直接消息已就绪；表单授权未启用' : 'DingTalk direct message ready; form authorization not enabled'
    case 'notBound':
      return isZh ? '未绑定钉钉；关联前个人消息可能跳过' : 'Not bound to DingTalk; person message may skip until linked'
    case 'boundGrantEnabled':
      return isZh ? '已绑定钉钉；表单授权已启用' : 'DingTalk bound; form authorization enabled'
    case 'boundGrantDisabled':
      return isZh ? '已绑定钉钉；表单授权未启用' : 'DingTalk bound; form authorization not enabled'
    default:
      return String(status)
  }
}

export function automationDingTalkAllowlistSummary(userCount: number, memberGroupCount: number, isZh: boolean): string {
  const users = Math.max(0, userCount)
  const groups = Math.max(0, memberGroupCount)
  if (users === 0 && groups === 0) return ''
  if (isZh) {
    const parts: string[] = []
    if (users > 0) parts.push(`${users} 个本地用户`)
    if (groups > 0) parts.push(`${groups} 个本地成员组`)
    return parts.join('和 ')
  }
  const parts: string[] = []
  if (users > 0) parts.push(`${users} ${users === 1 ? 'local user' : 'local users'}`)
  if (groups > 0) parts.push(`${groups} ${groups === 1 ? 'local member group' : 'local member groups'}`)
  return parts.join(' and ')
}

export function automationTestRunRequestFailed(message: string, isZh: boolean): string {
  const detail = message.trim() || automationLabel('error.unknown', isZh)
  return isZh ? `测试运行请求失败：${detail}` : `Test run request failed: ${detail}`
}

export function automationTestRunFailed(raw: string, isZh: boolean): string {
  const detail = raw.trim() || automationLabel('manager.testRunAtLeastOneActionFailed', isZh)
  return isZh ? `测试运行失败：${detail}` : `Test run failed: ${detail}`
}

export function automationTestRunSkipped(duration: string, isZh: boolean): string {
  return isZh ? `测试运行已跳过${duration}。` : `Test run skipped${duration}.`
}

export function automationTestRunSucceeded(duration: string, isZh: boolean, simulatedReads = false): string {
  const succeeded = isZh ? `测试运行成功${duration}。` : `Test run succeeded${duration}.`
  if (!simulatedReads) return succeeded
  return isZh
    ? `${succeeded}其中的读取外部连接和转换步骤只是模拟，没有真正读取外部数据。`
    : `${succeeded} External-connection reads and conversions were simulated; no external data was read.`
}

/** The backend's values-free "nobody reachable" code (automation-executor.ts DINGTALK_RECIPIENTS_UNREACHABLE_REASON). */
export const DINGTALK_RECIPIENTS_UNREACHABLE_REASON = 'dingtalk_recipients_unreachable'

export interface DingTalkRecipientOutcome {
  notified: number
  skipped: number
  /** null when the step predates the per-cause counts (then `skipped` is all we know). */
  counts: { notLinked: number; inactive: number; notFound: number } | null
}

function nonNegativeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

// automation-log-service.ts supplies both a code and Chinese display text. The
// display text takes precedence when a pending retry overrides the usual wording.
const BATCH_STATUSES = {
  open: ['等待合并', 'Waiting to merge'],
  sealed: ['等待发送', 'Waiting to send'],
  sending: ['正在发送', 'Sending'],
  sent: ['已发送', 'Sent'],
  partly: ['部分发送', 'Partially sent'],
  failed: ['发送失败', 'Send failed'],
  cancelled: ['已取消', 'Cancelled'],
  unknown: ['发送结果待核实', 'Delivery unconfirmed'],
  retry: ['等待重试', 'Waiting to retry'],
} as const

const APPROVAL_STATUSES = {
  ...BATCH_STATUSES,
  sealed: ['等待发起审批', 'Waiting to start approval'],
  sending: ['正在发起审批', 'Starting approval'],
  sent: ['已发起审批', 'Approval started'],
  failed: ['审批发起失败', 'Failed to start approval'],
} as const

const BATCH_REASONS = {
  sheet_deleted: ['数据表已删除', 'Sheet deleted'],
  rule_deleted: ['规则已删除', 'Rule deleted'],
  rule_disabled: ['规则已停用', 'Rule disabled'],
  action_removed: ['消息动作已删除', 'Message action removed'],
  action_changed: ['消息动作已更改', 'Message action changed'],
  merge_disabled: ['已关闭合并多行', 'Row merging disabled'],
  view_unavailable: ['视图不可用', 'View unavailable'],
  records_deleted: ['记录已删除', 'Records deleted'],
  no_readable_rows: ['没有可以查看的行', 'No visible rows'],
  creator_unauthorized: ['规则创建人已无权限', 'Rule creator no longer has access'],
  no_recipients: ['没有接收人', 'No recipients'],
  member_group_missing: ['成员组不存在', 'Member group missing'],
  roster_unavailable: ['无法读取成员名单', 'Could not load members'],
  recipient_not_authorized: ['接收人不在可选人员范围内', 'Recipient is outside the allowed group'],
  dingtalk_not_linked: ['未绑定可用的钉钉账号', 'No active DingTalk account linked'],
  dingtalk_unavailable: ['钉钉暂不可用', 'DingTalk temporarily unavailable'],
  dingtalk_refused: ['钉钉拒绝发送', 'DingTalk rejected the message'],
  dingtalk_unknown: ['无法确认钉钉是否收到消息，未自动重发', 'DingTalk receipt unconfirmed. No automatic resend.'],
  internal_error: ['系统出错，多次重试仍未成功', 'System error after multiple retries'],
  approval_template_changed: ['批量下推流程或发布版本已变化或不可用，请重新选择流程', 'The workflow or its published version changed or is unavailable. Select the workflow again.'],
  approval_rule_changed: ['合并审批规则已更改', 'The batch approval rule changed.'],
  approval_rows_changed: ['本批记录已变化，请重新核对', 'The rows in this batch changed. Check them again.'],
  approval_pending: ['上一个审批还没结束，已跳过', 'Skipped: the previous approval is still open.'],
  approval_failed: ['审批未发起，请检查流程设置和发起权限', 'Approval did not start. Check the workflow settings and permission to start approvals.'],
} as const

function batchLabel(labels: Record<string, readonly [string, string]>, value: unknown, isZh: boolean): string | null {
  if (typeof value !== 'string' || !value) return null
  const pair = Object.hasOwn(labels, value) ? labels[value] : Object.values(labels).find(([zh]) => zh === value)
  return pair?.[isZh ? 0 : 1] ?? null
}

export function batchReasonLabel(reason: unknown, isZh: boolean): string | null {
  if (reason === '系统出错') return isZh ? '系统出错' : 'System error'
  return batchLabel(BATCH_REASONS, reason, isZh)
}

export function isSimulatedMerge(output: unknown): boolean {
  if (!output || typeof output !== 'object' || !('plan' in output)) return false
  const plan = output.plan
  return plan !== null && typeof plan === 'object' && 'wouldMerge' in plan && plan.wouldMerge === true
}

/** A successful step only collected the row. The live delivery result may be absent. */
export function automationBatchStepText(output: unknown, isZh: boolean, actionType?: string): string | null {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return null
  const approval = actionType === 'start_approval'
  const group = actionType === 'send_dingtalk_group_message'
  if (isSimulatedMerge(output)) return automationLabel(approval ? 'mergeApproval.simulated' : 'mergeRows.simulated', isZh)
  const { message, batchResult } = output as Record<string, unknown>
  if (message !== '已加入批次' && !batchResult) return null
  const joined = isZh ? '已加入批次' : 'Added to batch'
  if (!batchResult || typeof batchResult !== 'object' || Array.isArray(batchResult)) return joined
  const headline = [joined]
  const batch = batchResult as Record<string, unknown>
  const statuses = approval ? APPROVAL_STATUSES : BATCH_STATUSES
  const status = batchLabel(statuses, batch.label, isZh) ?? batchLabel(statuses, batch.status, isZh)
  const reason = batchReasonLabel(batch.reasonText, isZh)
    ?? batchReasonLabel(batch.label === '等待重试' && batch.reason === 'internal_error' ? '系统出错' : batch.reason, isZh)
  if (status) headline.push(status)
  if (reason) headline.push(reason)
  const counts: string[] = []
  const rows = nonNegativeCount(batch.rows)
  if (rows !== null) counts.push(isZh ? `${rows} 行` : `${rows} ${rows === 1 ? 'row' : 'rows'}`)
  // Approval counts describe the single request. Only message counts describe recipients.
  if (approval) {
    const skipped = nonNegativeCount(batch.skipped)
    // When every row was skipped the reason already says so.
    if (skipped && batch.reason !== 'approval_pending') counts.push(isZh
      ? `${skipped} 行的上一个审批还没结束，已跳过`
      : `${skipped} skipped: previous approval still open`)
    return [headline.join(' · '), counts.join(' · ')].filter(Boolean).join('\n')
  }
  for (const [key, zh, en] of [
    ['sent', '已发送', 'sent'], ['failed', '失败', 'failed'],
    ['skipped', '已跳过', 'skipped'], ['unknown', '待核实', 'unconfirmed'],
  ] as const) {
    const count = nonNegativeCount(batch[key])
    if (count === null) continue
    if (group) {
      const groups = `${count} ${count === 1 ? 'group' : 'groups'}`
      const detail = key === 'sent' ? `Sent to ${groups}` : `${groups} ${en}`
      counts.push(isZh ? `${zh} ${count} 个群` : detail)
    } else counts.push(isZh ? `${zh} ${count} 人` : `${count} ${en}`)
  }
  return [headline.join(' · '), counts.join(' · ')].filter(Boolean).join('\n')
}

/**
 * 客户反馈 2026-10-21 (a): reads a send_dingtalk_person_message step output that skipped at least one
 * recipient. Counts only — the ids in `skippedUserIds` are never read here.
 */
export function readDingTalkRecipientOutcome(output: unknown): DingTalkRecipientOutcome | null {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return null
  const record = output as Record<string, unknown>
  const notified = nonNegativeCount(record.notifiedUsers)
  const skipped = nonNegativeCount(record.skippedRecipientCount)
  if (notified === null || skipped === null || skipped === 0) return null
  const raw = record.skippedReasonCounts
  let counts: DingTalkRecipientOutcome['counts'] = null
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>
    const notLinked = nonNegativeCount(r.notLinked)
    const inactive = nonNegativeCount(r.inactive)
    const notFound = nonNegativeCount(r.notFound)
    if (notLinked !== null && inactive !== null && notFound !== null) counts = { notLinked, inactive, notFound }
  }
  return { notified, skipped, counts }
}

/** "0 人收到：N 人未绑定钉钉。" + the fixed link hint. Values-free: counts only. */
export function automationDingTalkRecipientOutcomeText(outcome: DingTalkRecipientOutcome, isZh: boolean): string {
  const parts: string[] = []
  let needsLinkHint = false
  if (outcome.counts) {
    if (outcome.counts.notLinked > 0) {
      needsLinkHint = true
      parts.push(isZh ? `${outcome.counts.notLinked} 人未绑定钉钉` : `${outcome.counts.notLinked} not linked to DingTalk`)
    }
    if (outcome.counts.inactive > 0) parts.push(isZh ? `${outcome.counts.inactive} 人已停用` : `${outcome.counts.inactive} inactive`)
    if (outcome.counts.notFound > 0) parts.push(isZh ? `${outcome.counts.notFound} 人不存在` : `${outcome.counts.notFound} not found`)
  }
  if (parts.length === 0) {
    needsLinkHint = true
    parts.push(isZh ? `${outcome.skipped} 人未绑定钉钉或已停用` : `${outcome.skipped} not linked to DingTalk or inactive`)
  }
  const head = isZh
    ? `${outcome.notified} 人收到：${parts.join('，')}。`
    : `${outcome.notified} received: ${parts.join(', ')}.`
  return needsLinkHint ? `${head}${isZh ? '' : ' '}${automationLabel('log.reason.dingtalkLinkHint', isZh)}` : head
}

/** The pre-#6481 executor wrote `DingTalk account not linked for users: <ids>` as the step error. */
const LEGACY_DINGTALK_NOT_LINKED_ERROR = /^\s*DingTalk account not linked for users\b/i

/**
 * 客户反馈 2026-10-21 item 1 follow-up: the text of a step's `error` line in the run logs ('' = no line).
 * - A legacy DingTalk person-message error (it listed the raw user ids) becomes a values-free sentence, any locale.
 * - zh: a step whose output carries the values-free unreachable reason code already reads as the Chinese
 *   count sentence (automationStepOutputView), so the English error line is not shown.
 * - en: translate the two fixed batch collector errors. Other errors stay as stored.
 */
export function automationStepErrorText(error: unknown, output: unknown, isZh: boolean): string {
  if (error === null || error === undefined || error === '') return ''
  const text = String(error)
  if (!isZh && text === '加入批次失败') return 'Failed to add the row to the batch.'
  if (!isZh && text === '当前步骤不能合并多行') return 'This step cannot merge rows.'
  if (LEGACY_DINGTALK_NOT_LINKED_ERROR.test(text)) return automationLabel('log.reason.dingtalkLegacyNotLinked', isZh)
  if (
    isZh
    && output
    && typeof output === 'object'
    && !Array.isArray(output)
    && (output as Record<string, unknown>).reason === DINGTALK_RECIPIENTS_UNREACHABLE_REASON
    && readDingTalkRecipientOutcome(output) !== null
  ) return ''
  return text
}

/** Test-run banner when a live DingTalk person message skipped recipients (never a plain "succeeded"). */
export function automationTestRunDingTalkOutcome(duration: string, outcomeText: string, isZh: boolean): string {
  return isZh
    ? `测试运行已完成${duration}。钉钉个人消息：${outcomeText}`
    : `Test run finished${duration}. DingTalk person message: ${outcomeText}`
}

export interface DingTalkSelectedRecipientCounts {
  notLinked: number
  inactive: number
  notFound: number
}

/**
 * Rule editor: selected users the sender will skip — not linked to DingTalk, inactive, or no such user
 * (review round 1: inactive and unknown ids count too). Counts only; a bare number keeps the original
 * not-linked-only sentence.
 */
export function automationDingTalkSelectedNotLinkedSummary(input: number | DingTalkSelectedRecipientCounts, isZh: boolean): string {
  const counts = typeof input === 'number' ? { notLinked: input, inactive: 0, notFound: 0 } : input
  const notLinked = Math.max(0, counts.notLinked)
  const inactive = Math.max(0, counts.inactive)
  const notFound = Math.max(0, counts.notFound)
  if (notLinked + inactive + notFound <= 0) return ''
  const hint = notLinked > 0 ? `${isZh ? '' : ' '}${automationLabel('log.reason.dingtalkLinkHint', isZh)}` : ''
  if (inactive === 0 && notFound === 0) {
    const head = isZh
      ? `${notLinked} 位已选用户未绑定钉钉，规则触发时他们收不到消息。`
      : `${notLinked} selected ${notLinked === 1 ? 'user is' : 'users are'} not linked to DingTalk and will not receive the message when the rule fires.`
    return `${head}${hint}`
  }
  const parts: string[] = []
  if (notLinked > 0) parts.push(isZh ? `${notLinked} 位未绑定钉钉` : `${notLinked} not linked to DingTalk`)
  if (inactive > 0) parts.push(isZh ? `${inactive} 位已停用` : `${inactive} inactive`)
  if (notFound > 0) parts.push(isZh ? `${notFound} 个 ID 未找到用户` : `${notFound} with no matching user`)
  const head = isZh
    ? `已选收件人中 ${parts.join('，')}，规则触发时他们收不到消息。`
    : `Selected recipients: ${parts.join(', ')} — they will not receive the message when the rule fires.`
  return `${head}${hint}`
}

/**
 * Review round 1 F7: the notice shown when a rule with DingTalk person recipients is saved while some are
 * still being checked or are known to be unreachable. Never blocks the save. '' = no notice.
 */
export function automationDingTalkSaveNotice(
  counts: DingTalkSelectedRecipientCounts & { checking: number; unchecked?: number },
  isZh: boolean,
): string {
  // Review round 2: "still checking" no longer hides the counts already known, and a failed / timed-out
  // check is said out loud (never "no warning"). Shown only AFTER the save really succeeded.
  const parts: string[] = []
  if (counts.checking > 0) parts.push(automationLabel('dingtalk.saveNoticeChecking', isZh))
  const unchecked = Math.max(0, counts.unchecked ?? 0)
  if (unchecked > 0) parts.push(automationLabel('dingtalk.saveNoticeUnchecked', isZh).replace('{count}', String(unchecked)))
  const summary = automationDingTalkSelectedNotLinkedSummary(counts, isZh)
  if (summary) parts.push(summary)
  if (parts.length === 0) return ''
  return [automationLabel('dingtalk.saveNoticeSaved', isZh), ...parts].join(isZh ? '' : ' ')
}

export function supportCopyFailed(message: string, isZh: boolean): string {
  return isZh ? `复制失败：${message}` : `Copy failed: ${message}`
}

export function supportDownloadFailed(message: string, isZh: boolean): string {
  return isZh ? `下载失败：${message}` : `Download failed: ${message}`
}
