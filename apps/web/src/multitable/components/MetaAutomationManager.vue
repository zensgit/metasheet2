<template>
  <el-drawer
    v-if="visible"
    :model-value="visible"
    class="meta-automation"
    direction="rtl"
    size="min(640px, 100vw)"
    @update:model-value="(value) => { if (!value) $emit('close') }"
  >
    <template #header>
      <h4 class="meta-automation__title">{{ l('manager.title') }}</h4>
    </template>

    <div class="meta-automation__body">
        <MetaBatchResultConfig :key="sheetId" :sheet-id="sheetId" :fields="fields" :client="client" :selected-ids="selectedRecordIds" />
        <div v-if="error" ref="managerErrorRef" class="meta-automation__error" role="alert" data-field="managerError">{{ error }}</div>

        <!-- Create / Edit form -->
        <section v-if="showForm" class="meta-automation__form">
          <div class="meta-automation__form-title">{{ editingRuleId ? l('manager.quickEditTitle') : l('manager.quickNewTitle') }}</div>

          <label class="meta-automation__label">{{ l('editor.name') }}</label>
          <el-input
            v-model="draft.name"
            type="text"
            :placeholder="l('editor.namePlaceholder')"
            data-automation-field="name"
          />

          <label class="meta-automation__label">{{ l('trigger.title') }}</label>
          <el-select v-model="draft.triggerType" class="meta-automation__select" data-automation-field="triggerType">
            <el-option value="record.created" data-value="record.created" :label="automationTriggerTypeLabel('record.created', isZh)" />
            <el-option value="record.updated" data-value="record.updated" :label="automationTriggerTypeLabel('record.updated', isZh)" />
            <el-option value="form.submitted" data-value="form.submitted" :label="automationTriggerTypeLabel('form.submitted', isZh)" />
            <el-option value="field.changed" data-value="field.changed" :label="automationTriggerTypeLabel('field.changed', isZh)" />
          </el-select>

          <template v-if="draft.triggerType === 'field.changed'">
            <label class="meta-automation__label">{{ l('trigger.watchField') }}</label>
            <el-select v-model="draft.triggerFieldId" class="meta-automation__select" :placeholder="l('trigger.selectField')" data-automation-field="triggerFieldId">
              <el-option value="" data-value="" :label="l('trigger.selectField')" />
              <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name" />
            </el-select>
          </template>

          <label class="meta-automation__label">{{ l('manager.action') }}</label>
          <el-select v-model="draft.actionType" class="meta-automation__select" data-automation-field="actionType">
            <el-option value="send_notification" data-value="send_notification" :label="automationActionTypeLabel('send_notification', isZh)" />
            <el-option value="update_record" data-value="update_record" :label="automationActionTypeLabel('update_record', isZh)" />
            <el-option value="send_dingtalk_group_message" data-value="send_dingtalk_group_message" :label="automationActionTypeLabel('send_dingtalk_group_message', isZh)" />
            <el-option value="send_dingtalk_person_message" data-value="send_dingtalk_person_message" :label="automationActionTypeLabel('send_dingtalk_person_message', isZh)" />
          </el-select>

          <template v-if="draft.actionType === 'send_notification'">
            <!-- F9: recipients FIRST — a notification without them is a rule that can never deliver. -->
            <!--
              Recipient picker: search sheet members by name/email and pick them. The draft keeps the
              comma-joined user-id string (draft.notifyUserIds) so the persisted shape stays
              actionConfig.userIds: string[]; unresolvable ids stay visible as raw chips with an
              "unmatched" badge; the manual input below remains for users the search cannot reach.
            -->
            <label class="meta-automation__label">{{ l('actionConfig.recipients') }}</label>
            <el-input
              v-model="notifyRecipientSearch"
              type="text"
              :placeholder="l('actionConfig.recipientSearchPlaceholder')"
              data-automation-field="notifyRecipientSearch"
              @input="void loadNotifyRecipientSuggestions()"
            />
            <div v-if="notifyRecipientSearchLoading" class="meta-automation__hint">{{ l('actionConfig.recipientSearching') }}</div>
            <div v-else-if="notifyRecipientSearchError" class="meta-automation__hint meta-automation__hint--error">{{ notifyRecipientSearchError }}</div>
            <div v-else-if="availableNotifyRecipientSuggestions.length" class="meta-automation__recipient-list">
              <button
                v-for="candidate in availableNotifyRecipientSuggestions"
                :key="candidate.subjectId"
                class="meta-automation__recipient-option"
                type="button"
                :disabled="isInactivePersonRecipientCandidate(candidate)"
                :data-automation-notify-suggestion="candidate.subjectId"
                @click="addNotifyRecipient(candidate)"
              >
                <strong>{{ candidate.label }}</strong>
                <span>{{ candidate.subtitle || candidate.subjectId }}</span>
                <span v-if="isInactivePersonRecipientCandidate(candidate)">{{ l('actionConfig.recipientInactive') }}</span>
              </button>
            </div>
            <div v-else-if="notifyRecipientSearch.trim()" class="meta-automation__hint">{{ l('actionConfig.recipientNoMatch') }}</div>
            <div v-if="selectedNotifyRecipients.length" class="meta-automation__recipient-list meta-automation__recipient-list--selected">
              <button
                v-for="recipient in selectedNotifyRecipients"
                :key="recipient.id"
                class="meta-automation__recipient-chip"
                :class="{ 'meta-automation__recipient-chip--unresolved': recipient.unresolved }"
                type="button"
                :data-automation-notify-recipient="recipient.id"
                :data-automation-notify-recipient-unresolved="recipient.unresolved ? 'true' : undefined"
                @click="removeNotifyRecipient(recipient.id)"
              >
                <strong>{{ recipient.label }}</strong>
                <span v-if="recipient.subtitle">{{ recipient.subtitle }}</span>
                <span v-if="recipient.unresolved" class="meta-automation__recipient-badge">{{ l('actionConfig.recipientUnresolved') }}</span>
                <em>{{ l('actionConfig.recipientRemove') }}</em>
              </button>
            </div>
            <label class="meta-automation__label">{{ l('actionConfig.recipientIdsManual') }}</label>
            <el-input
              v-model="draft.notifyUserIds"
              type="text"
              :placeholder="l('actionConfig.recipientsPlaceholder')"
              data-automation-field="notifyUserIds"
              @blur="void resolveNotifyRecipientIds(parseUserIdsText(draft.notifyUserIds))"
            />
            <label class="meta-automation__label">{{ l('actionConfig.message') }}</label>
            <el-input
              v-model="draft.notifyMessage"
              type="text"
              :placeholder="l('actionConfig.notificationMessagePlaceholder')"
              data-automation-field="notifyMessage"
            />
          </template>

          <template v-if="draft.actionType === 'update_record'">
            <label class="meta-automation__label">{{ l('manager.targetField') }}</label>
            <el-select v-model="draft.targetFieldId" class="meta-automation__select" :placeholder="l('trigger.selectField')" data-automation-field="targetFieldId">
              <el-option value="" data-value="" :label="l('trigger.selectField')" />
              <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name" />
            </el-select>
            <label class="meta-automation__label">{{ l('editor.value') }}</label>
            <el-input
              v-model="draft.targetValue"
              type="text"
              :placeholder="l('manager.newValuePlaceholder')"
              data-automation-field="targetValue"
            />
          </template>

          <template v-if="draft.actionType === 'send_dingtalk_group_message'">
            <div class="meta-automation__preset-row">
              <span class="meta-automation__preset-label">{{ l('dingtalk.preset') }}</span>
              <el-button size="small" data-automation-preset="group-form" @click="applyGroupPreset('form_request')">{{ automationDingTalkPresetLabel('form_request', isZh) }}</el-button>
              <el-button size="small" data-automation-preset="group-internal" @click="applyGroupPreset('internal_process')">{{ automationDingTalkPresetLabel('internal_process', isZh) }}</el-button>
              <el-button size="small" data-automation-preset="group-both" @click="applyGroupPreset('form_and_process')">{{ automationDingTalkPresetLabel('form_and_process', isZh) }}</el-button>
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.addGroups') }}</label>
            <el-select
              v-model="draft.dingtalkDestinationPickerId"
              class="meta-automation__select"
              :placeholder="l('dingtalk.addGroupOption')"
              data-automation-field="dingtalkDestinationPickerId"
              @change="appendDingTalkGroupDestination"
            >
              <el-option value="" data-value="" :label="l('dingtalk.addGroupOption')" />
              <el-option
                v-for="destination in availableDingTalkGroupDestinations"
                :key="destination.id"
                :value="destination.id"
                :data-value="destination.id"
                :label="`${destination.name} · ${dingTalkDestinationScopeLabel(destination)}`"
              />
            </el-select>
            <div class="meta-automation__hint" data-automation-field="dingtalkDestinationPickerHint">
              {{ l('dingtalk.groupsRegisteredHint') }}
            </div>
            <div
              v-if="!dingTalkDestinations.length"
              class="meta-automation__hint"
              data-automation-field="dingtalkDestinationEmpty"
            >
              <div>{{ l('dingtalk.noGroupsAvailable') }}</div>
              <div class="meta-automation__inline-actions">
                <el-button
                  v-if="props.canOpenDingTalkGroupSettings === true"
                  size="small"
                  data-automation-field="dingtalkOpenGroupSettings"
                  @click="emit('open-dingtalk-groups')"
                >{{ l('dingtalk.openGroupSettings') }}</el-button>
                <el-button
                  size="small"
                  data-automation-field="dingtalkReloadGroups"
                  :disabled="dingTalkDestinationsReloading"
                  @click="void reloadDingTalkDestinations()"
                >{{ l('dingtalk.reloadGroups') }}</el-button>
              </div>
            </div>
            <div
              v-if="selectedDingTalkGroupDestinations.length"
              class="meta-automation__recipient-list meta-automation__recipient-list--selected"
            >
              <button
                v-for="destination in selectedDingTalkGroupDestinations"
                :key="destination.id"
                class="meta-automation__recipient-chip"
                type="button"
                :data-automation-group-destination="destination.id"
                @click="removeDingTalkGroupDestination(destination.id)"
              >
                <strong>{{ destination.label }}</strong>
                <span>{{ destination.subtitle || destination.id }}</span>
                <em>{{ l('dingtalk.remove') }}</em>
              </button>
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.recordGroupFieldPaths') }}</label>
            <el-input
              v-model="draft.dingtalkDestinationFieldPath"
              type="text"
              placeholder="record.opsDestinationId, record.escalationDestinationIds"
              data-automation-field="dingtalkDestinationFieldPath"
            />
            <label class="meta-automation__label">{{ l('dingtalk.pickGroupField') }}</label>
            <el-select
              :model-value="''"
              class="meta-automation__select"
              :placeholder="l('dingtalk.pickFieldOption')"
              data-automation-field="dingtalkDestinationFieldSelect"
              @change="appendDingTalkGroupDestinationField"
            >
              <el-option value="" data-value="" :label="l('dingtalk.pickFieldOption')" />
              <el-option v-for="field in dingTalkGroupDestinationCandidateFields" :key="field.id" :value="field.id" :data-value="field.id" :label="field.name" />
            </el-select>
            <div
              v-if="selectedDingTalkGroupDestinationFields.length"
              class="meta-automation__recipient-list meta-automation__recipient-list--selected"
            >
              <button
                v-for="field in selectedDingTalkGroupDestinationFields"
                :key="field.id"
                class="meta-automation__recipient-chip"
                type="button"
                :data-automation-group-destination-field="field.id"
                @click="removeDingTalkGroupDestinationField(field.id)"
              >
                <strong>{{ field.label }}</strong>
                <span>{{ field.id }}</span>
                <em>{{ l('dingtalk.remove') }}</em>
              </button>
            </div>
            <div
              v-for="warning in groupDestinationFieldPathWarnings(draft.dingtalkDestinationFieldPath)"
              :key="`draft-group-destination-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.titleTemplate') }}</label>
            <el-input
              v-model="draft.dingtalkTitleTemplate"
              type="text"
              :placeholder="l('dingtalk.titleTemplatePlaceholder')"
              data-automation-field="dingtalkTitleTemplate"
            />
            <div
              v-for="warning in templateSyntaxWarnings(draft.dingtalkTitleTemplate)"
              :key="`draft-group-title-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <div class="meta-automation__preset-row">
              <span class="meta-automation__preset-label">{{ l('dingtalk.templateTokens') }}</span>
              <el-button
                v-for="token in DINGTALK_TITLE_TEMPLATE_TOKENS"
                :key="token.key"
                size="small"
                :data-automation-token="`group-title-${token.key}`"
                @click="appendGroupTemplateToken('title', token.value)"
              >
                {{ dingTalkTemplateTokenLabel(token, isZh) }}
              </el-button>
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.bodyTemplate') }}</label>
            <el-input
              v-model="draft.dingtalkBodyTemplate"
              type="textarea"
              :rows="4"
              :placeholder="l('dingtalk.bodyTemplatePlaceholder')"
              data-automation-field="dingtalkBodyTemplate"
            />
            <div
              v-for="warning in templateSyntaxWarnings(draft.dingtalkBodyTemplate)"
              :key="`draft-group-body-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <div class="meta-automation__preset-row">
              <span class="meta-automation__preset-label">{{ l('dingtalk.templateTokens') }}</span>
              <el-button
                v-for="token in DINGTALK_BODY_TEMPLATE_TOKENS"
                :key="token.key"
                size="small"
                :data-automation-token="`group-body-${token.key}`"
                @click="appendGroupTemplateToken('body', token.value)"
              >
                {{ dingTalkTemplateTokenLabel(token, isZh) }}
              </el-button>
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.publicFormView') }}</label>
            <el-select v-model="draft.publicFormViewId" class="meta-automation__select" :placeholder="l('dingtalk.noPublicFormLinkOption')" data-automation-field="publicFormViewId">
              <el-option value="" data-value="" :label="l('dingtalk.noPublicFormLinkOption')" />
              <el-option v-for="view in formViews" :key="view.id" :value="view.id" :data-value="view.id" :label="view.name" />
            </el-select>
            <div
              v-for="warning in publicFormLinkWarnings(draft.publicFormViewId, true)"
              :key="`draft-group-public-form-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.internalProcessingView') }}</label>
            <el-select v-model="draft.internalViewId" class="meta-automation__select" :placeholder="l('dingtalk.noInternalLinkOption')" data-automation-field="internalViewId">
              <el-option value="" data-value="" :label="l('dingtalk.noInternalLinkOption')" />
              <el-option v-for="view in internalViews" :key="view.id" :value="view.id" :data-value="view.id" :label="view.name" />
            </el-select>
            <div
              v-for="warning in internalViewLinkWarnings(draft.internalViewId)"
              :key="`draft-group-internal-view-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <div class="meta-automation__preview" data-automation-summary="group">
              <div class="meta-automation__preview-title">{{ l('dingtalk.messageSummary') }}</div>
              <div><strong>{{ l('dingtalk.groups') }}:</strong> {{ dingTalkGroupSummary }}</div>
              <div><strong>{{ l('dingtalk.recordGroups') }}:</strong> {{ dingTalkGroupFieldSummary }}</div>
              <div><strong>{{ l('dingtalk.titleTemplate') }}:</strong> {{ templatePreviewText(draft.dingtalkTitleTemplate, l('dingtalk.noTitleTemplate')) }}</div>
              <div class="meta-automation__preview-body"><strong>{{ l('dingtalk.bodyTemplate') }}:</strong> {{ templatePreviewText(draft.dingtalkBodyTemplate, l('dingtalk.noBodyTemplate')) }}</div>
              <div class="meta-automation__preview-line">
                <span><strong>{{ l('dingtalk.renderedTitle') }}:</strong> {{ renderedTemplateExample(draft.dingtalkTitleTemplate, l('dingtalk.noRenderedTitle')) }}</span>
                <el-button
                  size="small"
                  round
                  class="meta-automation__copy-btn"
                  data-automation-copy="group-rendered-title"
                  @click="copyPreviewText('group-title', renderedTemplateExample(draft.dingtalkTitleTemplate, ''))"
                >
                  {{ copiedPreviewKey === 'group-title' ? l('dingtalk.copied') : l('dingtalk.copy') }}
                </el-button>
              </div>
              <div class="meta-automation__preview-line meta-automation__preview-body">
                <span><strong>{{ l('dingtalk.renderedBody') }}:</strong> {{ renderedTemplateExample(draft.dingtalkBodyTemplate, l('dingtalk.noRenderedBody')) }}</span>
                <el-button
                  size="small"
                  round
                  class="meta-automation__copy-btn"
                  data-automation-copy="group-rendered-body"
                  @click="copyPreviewText('group-body', renderedTemplateExample(draft.dingtalkBodyTemplate, ''))"
                >
                  {{ copiedPreviewKey === 'group-body' ? l('dingtalk.copied') : l('dingtalk.copy') }}
                </el-button>
              </div>
              <div><strong>{{ l('dingtalk.publicForm') }}:</strong> {{ viewSummaryName(draft.publicFormViewId, l('dingtalk.noPublicFormLink')) }}</div>
              <div
                class="meta-automation__public-form-access"
                :class="`meta-automation__public-form-access--${draftGroupPublicFormAccessState.level}`"
                data-automation-public-form-access="group"
                :data-access-level="draftGroupPublicFormAccessState.level"
              >
                <strong>{{ l('dingtalk.publicFormAccess') }}:</strong> {{ draftGroupPublicFormAccessState.summary }}
              </div>
              <div data-automation-public-form-audience="group">
                <strong>{{ l('dingtalk.allowedAudience') }}:</strong> {{ draftGroupPublicFormAccessState.audienceSummary }}
              </div>
              <div><strong>{{ l('dingtalk.internalProcessing') }}:</strong> {{ viewSummaryName(draft.internalViewId, l('dingtalk.noInternalLink')) }}</div>
            </div>
          </template>

          <template v-if="draft.actionType === 'send_dingtalk_person_message'">
            <div class="meta-automation__preset-row">
              <span class="meta-automation__preset-label">{{ l('dingtalk.preset') }}</span>
              <el-button size="small" data-automation-preset="person-form" @click="applyPersonPreset('form_request')">{{ automationDingTalkPresetLabel('form_request', isZh) }}</el-button>
              <el-button size="small" data-automation-preset="person-internal" @click="applyPersonPreset('internal_process')">{{ automationDingTalkPresetLabel('internal_process', isZh) }}</el-button>
              <el-button size="small" data-automation-preset="person-both" @click="applyPersonPreset('form_and_process')">{{ automationDingTalkPresetLabel('form_and_process', isZh) }}</el-button>
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.searchUsersOrGroups') }}</label>
            <el-input
              v-model="dingtalkPersonUserSearch"
              type="text"
              :placeholder="l('dingtalk.searchUsersOrGroupsPlaceholder')"
              data-automation-field="dingtalkPersonUserSearch"
              @input="void loadDingTalkPersonSuggestions()"
            />
            <div v-if="dingtalkPersonUserSearchLoading" class="meta-automation__hint">{{ l('dingtalk.searchingUsersOrGroups') }}</div>
            <div v-else-if="dingtalkPersonUserSearchError" class="meta-automation__hint meta-automation__hint--error">{{ dingtalkPersonUserSearchError }}</div>
            <div v-else-if="availableDingTalkPersonSuggestions.length" class="meta-automation__recipient-list">
              <button
                v-for="candidate in availableDingTalkPersonSuggestions"
                :key="personRecipientCandidateKey(candidate)"
                class="meta-automation__recipient-option"
                type="button"
                :disabled="isInactivePersonRecipientCandidate(candidate)"
                :data-automation-person-suggestion="personRecipientCandidateKey(candidate)"
                @click="addDingTalkPersonRecipient(candidate)"
              >
                <strong>{{ candidate.label }}</strong>
                <span>{{ candidate.subtitle || candidate.subjectId }}</span>
                <span>{{ personRecipientSubjectLabel(candidate) }}</span>
                <span v-if="candidate.accessLevel">{{ personRecipientAccessLabel(candidate.accessLevel) }}</span>
                <span v-if="personRecipientDingTalkStatusLabel(candidate.subjectType, candidate)">{{ personRecipientDingTalkStatusLabel(candidate.subjectType, candidate) }}</span>
                <span v-if="isInactivePersonRecipientCandidate(candidate)">{{ l('dingtalk.inactiveUsersCannotBeAdded') }}</span>
              </button>
            </div>
            <div v-else-if="dingtalkPersonUserSearch.trim()" class="meta-automation__hint" data-automation-field="dingtalkPersonNoMatch">
              <div>{{ l('dingtalk.noMatchingUsersOrGroups') }}</div>
              <div data-automation-field="dingtalkPersonSearchScopeHint">{{ l('dingtalk.recipientSearchScopeHint') }}</div>
            </div>
            <div v-if="selectedDingTalkPersonRecipients.length" class="meta-automation__recipient-list meta-automation__recipient-list--selected">
              <button
                v-for="recipient in selectedDingTalkPersonRecipients"
                :key="recipient.id"
                class="meta-automation__recipient-chip"
                type="button"
                :data-automation-person-recipient="recipient.id"
                @click="removeDingTalkPersonRecipient(recipient.id)"
              >
                <strong v-if="recipient.named" data-automation-field="dingtalkPersonRecipientName">{{ recipient.label }}</strong>
                <span>{{ recipient.subtitle || recipient.id }}</span>
                <span v-if="recipient.outsideMemberList" class="meta-automation__recipient-badge" data-automation-field="dingtalkPersonRecipientOutsideMemberList">{{ l('dingtalk.recipientOutsideMemberList') }}</span>
                <span v-if="recipient.stateLabel" class="meta-automation__recipient-badge" data-automation-field="dingtalkPersonRecipientState" :data-state="recipient.state">{{ recipient.stateLabel }}</span>
                <span v-else-if="personRecipientDingTalkStatusLabel('user', recipient)">{{ personRecipientDingTalkStatusLabel('user', recipient) }}</span>
                <em>{{ l('dingtalk.remove') }}</em>
              </button>
            </div>
            <div
              v-if="selectedDingTalkPersonNotLinkedSummary"
              class="meta-automation__hint meta-automation__hint--warning"
              data-automation-field="dingtalkPersonNotLinkedSummary"
            >{{ selectedDingTalkPersonNotLinkedSummary }}</div>
            <div v-if="selectedDingTalkPersonMemberGroups.length" class="meta-automation__recipient-list meta-automation__recipient-list--selected">
              <button
                v-for="group in selectedDingTalkPersonMemberGroups"
                :key="group.id"
                class="meta-automation__recipient-chip"
                type="button"
                :data-automation-person-member-group="group.id"
                @click="removeDingTalkPersonMemberGroup(group.id)"
              >
                <strong>{{ group.label }}</strong>
                <span>{{ group.subtitle || group.id }}</span>
                <span v-if="personRecipientDingTalkStatusLabel('member-group', group)">{{ personRecipientDingTalkStatusLabel('member-group', group) }}</span>
                <em>{{ l('dingtalk.remove') }}</em>
              </button>
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.localUserIds') }}</label>
            <el-input
              v-model="draft.dingtalkPersonUserIds"
              type="textarea"
              :rows="3"
              :placeholder="l('dingtalk.localUserIdsPlaceholder')"
              data-automation-field="dingtalkPersonUserIds"
              @blur="onDingTalkPersonUserIdsBlur"
            />
            <label class="meta-automation__label">{{ l('dingtalk.memberGroupIds') }}</label>
            <el-input
              v-model="draft.dingtalkPersonMemberGroupIds"
              type="textarea"
              :rows="2"
              :placeholder="l('dingtalk.memberGroupIdsPlaceholder')"
              data-automation-field="dingtalkPersonMemberGroupIds"
            />
            <label class="meta-automation__label">{{ l('dingtalk.recordRecipientFieldPaths') }}</label>
            <el-input
              v-model="draft.dingtalkPersonRecipientFieldPath"
              type="text"
              :placeholder="l('dingtalk.recordRecipientFieldPathPlaceholder')"
              data-automation-field="dingtalkPersonRecipientFieldPath"
            />
            <label class="meta-automation__label">{{ l('dingtalk.pickRecipientField') }}</label>
            <el-select
              :model-value="''"
              class="meta-automation__select"
              :placeholder="l('dingtalk.chooseUserFieldOption')"
              data-automation-field="dingtalkPersonRecipientFieldSelect"
              @change="appendDingTalkPersonRecipientField"
            >
              <el-option value="" data-value="" :label="l('dingtalk.chooseUserFieldOption')" />
              <el-option
                v-for="field in dingTalkPersonRecipientCandidateFields"
                :key="field.id"
                :value="field.id"
                :data-value="field.id"
                :label="`${field.name} (record.${field.id})`"
              />
            </el-select>
            <div
              v-if="selectedDingTalkPersonRecipientFields.length"
              class="meta-automation__recipient-list meta-automation__recipient-list--selected"
            >
              <button
                v-for="field in selectedDingTalkPersonRecipientFields"
                :key="field.id"
                class="meta-automation__recipient-chip"
                type="button"
                :data-automation-recipient-field="field.id"
                @click="removeDingTalkPersonRecipientField(field.id)"
              >
                <strong>{{ field.label }}</strong>
                <em>{{ l('dingtalk.remove') }}</em>
              </button>
            </div>
            <div
              v-for="warning in recipientFieldPathWarnings(draft.dingtalkPersonRecipientFieldPath)"
              :key="`draft-person-recipient-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <div class="meta-automation__hint">
              {{ l('dingtalk.recordRecipientFieldPathHint') }}
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.recordMemberGroupFieldPaths') }}</label>
            <el-input
              v-model="draft.dingtalkPersonMemberGroupRecipientFieldPath"
              type="text"
              :placeholder="l('dingtalk.recordMemberGroupFieldPathPlaceholder')"
              data-automation-field="dingtalkPersonMemberGroupRecipientFieldPath"
            />
            <label class="meta-automation__label">{{ l('dingtalk.pickMemberGroupField') }}</label>
            <el-select
              :model-value="''"
              class="meta-automation__select"
              :placeholder="l('dingtalk.chooseMemberGroupFieldOption')"
              data-automation-field="dingtalkPersonMemberGroupRecipientFieldSelect"
              @change="appendDingTalkPersonMemberGroupRecipientField"
            >
              <el-option value="" data-value="" :label="l('dingtalk.chooseMemberGroupFieldOption')" />
              <el-option
                v-for="field in dingTalkPersonMemberGroupRecipientCandidateFields"
                :key="field.id"
                :value="field.id"
                :data-value="field.id"
                :label="`${field.name} (record.${field.id})`"
              />
            </el-select>
            <div
              v-if="selectedDingTalkPersonMemberGroupRecipientFields.length"
              class="meta-automation__recipient-list meta-automation__recipient-list--selected"
            >
              <button
                v-for="field in selectedDingTalkPersonMemberGroupRecipientFields"
                :key="field.id"
                class="meta-automation__recipient-chip"
                type="button"
                :data-automation-member-group-recipient-field="field.id"
                @click="removeDingTalkPersonMemberGroupRecipientField(field.id)"
              >
                <strong>{{ field.label }}</strong>
                <em>{{ l('dingtalk.remove') }}</em>
              </button>
            </div>
            <div
              v-for="warning in memberGroupRecipientFieldPathWarnings(draft.dingtalkPersonMemberGroupRecipientFieldPath)"
              :key="`draft-person-member-group-recipient-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <div class="meta-automation__hint">
              {{ l('dingtalk.recordMemberGroupFieldPathHint') }}
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.titleTemplate') }}</label>
            <el-input
              v-model="draft.dingtalkPersonTitleTemplate"
              type="text"
              :placeholder="l('dingtalk.titleTemplatePlaceholder')"
              data-automation-field="dingtalkPersonTitleTemplate"
            />
            <div
              v-for="warning in templateSyntaxWarnings(draft.dingtalkPersonTitleTemplate)"
              :key="`draft-person-title-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <div class="meta-automation__preset-row">
              <span class="meta-automation__preset-label">{{ l('dingtalk.templateTokens') }}</span>
              <el-button
                v-for="token in DINGTALK_TITLE_TEMPLATE_TOKENS"
                :key="token.key"
                size="small"
                :data-automation-token="`person-title-${token.key}`"
                @click="appendPersonTemplateToken('title', token.value)"
              >
                {{ dingTalkTemplateTokenLabel(token, isZh) }}
              </el-button>
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.bodyTemplate') }}</label>
            <el-input
              v-model="draft.dingtalkPersonBodyTemplate"
              type="textarea"
              :rows="4"
              :placeholder="l('dingtalk.bodyTemplatePlaceholder')"
              data-automation-field="dingtalkPersonBodyTemplate"
            />
            <div
              v-for="warning in templateSyntaxWarnings(draft.dingtalkPersonBodyTemplate)"
              :key="`draft-person-body-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <div class="meta-automation__preset-row">
              <span class="meta-automation__preset-label">{{ l('dingtalk.templateTokens') }}</span>
              <el-button
                v-for="token in DINGTALK_BODY_TEMPLATE_TOKENS"
                :key="token.key"
                size="small"
                :data-automation-token="`person-body-${token.key}`"
                @click="appendPersonTemplateToken('body', token.value)"
              >
                {{ dingTalkTemplateTokenLabel(token, isZh) }}
              </el-button>
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.publicFormView') }}</label>
            <el-select v-model="draft.dingtalkPersonPublicFormViewId" class="meta-automation__select" :placeholder="l('dingtalk.noPublicFormLinkOption')" data-automation-field="dingtalkPersonPublicFormViewId">
              <el-option value="" data-value="" :label="l('dingtalk.noPublicFormLinkOption')" />
              <el-option v-for="view in formViews" :key="view.id" :value="view.id" :data-value="view.id" :label="view.name" />
            </el-select>
            <div
              v-for="warning in publicFormLinkWarnings(draft.dingtalkPersonPublicFormViewId, true)"
              :key="`draft-person-public-form-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <label class="meta-automation__label">{{ l('dingtalk.internalProcessingView') }}</label>
            <el-select v-model="draft.dingtalkPersonInternalViewId" class="meta-automation__select" :placeholder="l('dingtalk.noInternalLinkOption')" data-automation-field="dingtalkPersonInternalViewId">
              <el-option value="" data-value="" :label="l('dingtalk.noInternalLinkOption')" />
              <el-option v-for="view in internalViews" :key="view.id" :value="view.id" :data-value="view.id" :label="view.name" />
            </el-select>
            <div
              v-for="warning in internalViewLinkWarnings(draft.dingtalkPersonInternalViewId)"
              :key="`draft-person-internal-view-${warning}`"
              class="meta-automation__hint meta-automation__hint--warning"
            >
              {{ warning }}
            </div>
            <div class="meta-automation__preview" data-automation-summary="person">
              <div class="meta-automation__preview-title">{{ l('dingtalk.messageSummary') }}</div>
              <div><strong>{{ l('dingtalk.recipients') }}:</strong> {{ dingTalkPersonRecipientSummary }}</div>
              <div><strong>{{ l('dingtalk.recordRecipients') }}:</strong> {{ dingTalkPersonRecipientFieldSummary }}</div>
              <div><strong>{{ l('dingtalk.recordMemberGroups') }}:</strong> {{ dingTalkPersonMemberGroupFieldSummary }}</div>
              <div><strong>{{ l('dingtalk.titleTemplate') }}:</strong> {{ templatePreviewText(draft.dingtalkPersonTitleTemplate, l('dingtalk.noTitleTemplate')) }}</div>
              <div class="meta-automation__preview-body"><strong>{{ l('dingtalk.bodyTemplate') }}:</strong> {{ templatePreviewText(draft.dingtalkPersonBodyTemplate, l('dingtalk.noBodyTemplate')) }}</div>
              <div class="meta-automation__preview-line">
                <span><strong>{{ l('dingtalk.renderedTitle') }}:</strong> {{ renderedTemplateExample(draft.dingtalkPersonTitleTemplate, l('dingtalk.noRenderedTitle')) }}</span>
                <el-button
                  size="small"
                  round
                  class="meta-automation__copy-btn"
                  data-automation-copy="person-rendered-title"
                  @click="copyPreviewText('person-title', renderedTemplateExample(draft.dingtalkPersonTitleTemplate, ''))"
                >
                  {{ copiedPreviewKey === 'person-title' ? l('dingtalk.copied') : l('dingtalk.copy') }}
                </el-button>
              </div>
              <div class="meta-automation__preview-line meta-automation__preview-body">
                <span><strong>{{ l('dingtalk.renderedBody') }}:</strong> {{ renderedTemplateExample(draft.dingtalkPersonBodyTemplate, l('dingtalk.noRenderedBody')) }}</span>
                <el-button
                  size="small"
                  round
                  class="meta-automation__copy-btn"
                  data-automation-copy="person-rendered-body"
                  @click="copyPreviewText('person-body', renderedTemplateExample(draft.dingtalkPersonBodyTemplate, ''))"
                >
                  {{ copiedPreviewKey === 'person-body' ? l('dingtalk.copied') : l('dingtalk.copy') }}
                </el-button>
              </div>
              <div><strong>{{ l('dingtalk.publicForm') }}:</strong> {{ viewSummaryName(draft.dingtalkPersonPublicFormViewId, l('dingtalk.noPublicFormLink')) }}</div>
              <div
                class="meta-automation__public-form-access"
                :class="`meta-automation__public-form-access--${draftPersonPublicFormAccessState.level}`"
                data-automation-public-form-access="person"
                :data-access-level="draftPersonPublicFormAccessState.level"
              >
                <strong>{{ l('dingtalk.publicFormAccess') }}:</strong> {{ draftPersonPublicFormAccessState.summary }}
              </div>
              <div data-automation-public-form-audience="person">
                <strong>{{ l('dingtalk.allowedAudience') }}:</strong> {{ draftPersonPublicFormAccessState.audienceSummary }}
              </div>
              <div><strong>{{ l('dingtalk.internalProcessing') }}:</strong> {{ viewSummaryName(draft.dingtalkPersonInternalViewId, l('dingtalk.noInternalLink')) }}</div>
            </div>
          </template>

          <div class="meta-automation__form-actions">
            <el-button type="primary" class="meta-automation__btn--primary" :disabled="!canSave" @click="onSave">
              {{ editingRuleId ? l('manager.update') : l('manager.create') }}
            </el-button>
            <el-button @click="cancelForm">{{ l('editor.cancel') }}</el-button>
          </div>
        </section>

        <!-- Add buttons -->
        <div v-if="!showForm && !showRuleEditor" class="meta-automation__add-row">
          <el-button
            type="primary"
            class="meta-automation__btn--primary"
            data-automation-new-rule="advanced"
            @click="openRuleEditor()"
          >
            {{ l('manager.newAutomation') }}
          </el-button>
          <el-button
            class="meta-automation__btn-add"
            data-automation-new-rule="quick"
            @click="openCreateForm"
          >
            {{ l('manager.quickLegacyForm') }}
          </el-button>
          <el-button
            class="meta-automation__btn-add"
            data-automation-new-rule="template"
            :aria-pressed="showTemplates"
            @click="showTemplates = !showTemplates"
          >
            {{ l('manager.templatesOpen') }}
          </el-button>
        </div>

        <!-- Integration assistant 1d (R-99 ③): rule templates. Each fills a NEW draft in the advanced editor
             (never saved, never enabled here). A template is listed LOCKED, with the missing feature ids, while
             any feature it needs is off — the same features the editor gates its trigger / action on. -->
        <section v-if="showTemplates && !showForm && !showRuleEditor" class="meta-automation__templates" data-automation-templates="true">
          <div class="meta-automation__recipe-title">{{ l('manager.templatesTitle') }}</div>
          <p class="meta-automation__templates-hint">{{ l('manager.templatesHint') }}</p>
          <div class="meta-automation__recipe-grid">
            <button
              v-if="hasLearning"
              type="button"
              class="meta-automation__recipe-card"
              data-automation-template="new-hire-training"
              :aria-expanded="showTraining"
              @click="showTraining = !showTraining"
            >
              <span class="meta-automation__recipe-card-title">{{ l('manager.trainingTitle') }}</span>
              <span class="meta-automation__recipe-card-desc">{{ l('manager.trainingDescription') }}</span>
            </button>
            <button
              v-for="offer in templateOffers"
              :key="offer.template.key"
              type="button"
              class="meta-automation__recipe-card"
              :class="{ 'meta-automation__recipe-card--locked': !offer.open }"
              :data-automation-template="offer.template.key"
              :data-template-locked="offer.open ? undefined : 'true'"
              :disabled="!offer.open"
              @click="openRuleEditorFromTemplate(offer)"
            >
              <span class="meta-automation__recipe-card-title">
                {{ l(offer.template.titleKey) }}
                <span v-if="!offer.open" class="meta-automation__template-badge">{{ l('manager.templateLockedBadge') }}</span>
              </span>
              <span class="meta-automation__recipe-card-desc">{{ l(offer.template.descriptionKey) }}</span>
              <span v-if="!offer.open" class="meta-automation__template-reason" data-template-locked-reason="true">{{ automationTemplateLockedReason(offer, isZh) }}</span>
            </button>
          </div>
          <component :is="trainingTemplate" v-if="hasLearning && showTraining" :key="sheetId" />
        </section>

        <!-- Rule list -->
        <div v-if="loading" class="meta-automation__empty">{{ l('manager.loading') }}</div>
        <!-- G-B2-26: the empty state guides instead of just announcing emptiness. The bare
             `manager.empty` line is kept (tests + a11y) and recipe cards sit above it — each
             pre-fills the quick-form draft with a common trigger→action pair, so the first rule is
             one click plus light editing rather than a blank form. "Start from blank" preserves the
             original empty-form path. The two raw add-buttons above are left in place (deliberately
             not removed — a demote, not a delete). -->
        <div v-else-if="!rules.length && !showForm" class="meta-automation__empty" data-automation-empty="true">
          <div class="meta-automation__recipe-title">{{ l('manager.recipeSectionTitle') }}</div>
          <div class="meta-automation__recipe-grid">
            <button
              v-for="recipe in automationRecipes"
              :key="recipe.key"
              type="button"
              class="meta-automation__recipe-card"
              :data-automation-recipe="recipe.key"
              @click="applyRecipe(recipe)"
            >
              <span class="meta-automation__recipe-card-title">{{ l(recipe.titleKey) }}</span>
              <span class="meta-automation__recipe-card-desc">{{ l(recipe.descriptionKey) }}</span>
            </button>
          </div>
          <button type="button" class="meta-automation__recipe-blank" data-automation-recipe="__blank" @click="openCreateForm">
            {{ l('manager.recipeOrBlank') }}
          </button>
          <p class="meta-automation__recipe-empty-note">{{ l('manager.empty') }}</p>
        </div>
        <div
          v-for="rule in rules"
          :key="rule.id"
          class="meta-automation__card"
          :data-automation-rule="rule.id"
        >
          <div class="meta-automation__card-header">
            <strong class="meta-automation__card-name">{{ rule.name }}</strong>
            <el-tag v-if="firstReadConfig(rule)?.rowInput?.forEditors === true" size="small">{{ l('manager.forEditors') }}</el-tag>
            <!-- #6155: keyed by toggleRenderEpoch so a failed toggle re-creates the control; otherwise the native
                 input keeps the checked state the click gave it while `rule.enabled` (and the text) did not move. -->
            <el-checkbox
              :key="`toggle-${toggleRenderEpoch}`"
              class="meta-automation__toggle"
              :model-value="rule.enabled"
              :disabled="switchingRules.has(rule.id) || isRuleBeingSaved(rule.id)"
              data-automation-toggle="true"
              @change="onToggle(rule)"
            >
              {{ rule.enabled ? l('manager.enabled') : l('manager.disabled') }}
            </el-checkbox>
          </div>
          <div class="meta-automation__card-desc">
            {{ describeTrigger(rule) }} &rarr; {{ describeAction(rule) }}
          </div>
          <div
            v-if="showsDeletedTriggerSkipNotice(rule)"
            class="meta-automation__hint meta-automation__hint--warning"
            role="note"
            data-automation-deleted-trigger-notice="true"
          >
            {{ l('manager.deletedTriggerSkipNotice') }}
          </div>
          <div v-if="dingTalkCardLinks(rule).length" class="meta-automation__card-links">
            <div
              v-for="link in dingTalkCardLinks(rule)"
              :key="link.key"
              class="meta-automation__card-link-item"
            >
              <el-button
                v-if="link.href"
                tag="a"
                class="meta-automation__btn-link"
                :href="link.href"
                target="_blank"
                rel="noopener noreferrer"
                :data-automation-card-link="link.key"
              >
                {{ link.label }}
              </el-button>
              <el-button
                v-else
                class="meta-automation__btn-link"
                :data-automation-card-link="link.key"
                @click="openInternalView(link.viewId ?? '')"
              >
                {{ link.label }}
              </el-button>
              <span
                v-if="link.accessSummary"
                class="meta-automation__card-link-access"
                :class="`meta-automation__card-link-access--${link.accessLevel ?? 'none'}`"
                :data-automation-card-link-access="link.key"
                :data-access-level="link.accessLevel"
              >
                {{ link.accessSummary }}
              </span>
              <span
                v-if="link.audienceSummary"
                class="meta-automation__card-link-audience"
                :data-automation-card-link-audience="link.key"
              >
                {{ allowedAudienceText(link.audienceSummary) }}
              </span>
            </div>
          </div>
          <div v-if="ruleStats[rule.id]" class="meta-automation__card-stats">
            <span class="meta-automation__stat meta-automation__stat--success">{{ automationCardStats(ruleStats[rule.id].success, 'ok', isZh) }}</span>
            <span class="meta-automation__stat meta-automation__stat--failed">{{ automationCardStats(ruleStats[rule.id].failed, 'fail', isZh) }}</span>
          </div>
          <div
            v-if="ruleLastRun[rule.id]"
            class="meta-automation__last-run-chip"
            :class="`meta-automation__last-run-chip--${ruleLastRunChipFor(rule.id).status}`"
            :data-automation-last-run="rule.id"
            :data-status="ruleLastRunChipFor(rule.id).status"
          >
            {{ ruleLastRunChipFor(rule.id).text }}
          </div>
          <div
            v-if="ruleTestRunStates[rule.id]"
            class="meta-automation__test-run-status"
            role="status"
            :class="`meta-automation__test-run-status--${ruleTestRunStates[rule.id].status}`"
            :data-automation-test-status="rule.id"
            :data-status="ruleTestRunStates[rule.id].status"
          >
            {{ ruleTestRunStates[rule.id].message }}
          </div>
          <div class="meta-automation__card-actions">
            <el-button data-automation-edit="true" :disabled="isRuleBeingSaved(rule.id) || switchingRules.has(rule.id)" @click="openRuleEditor(rule)">{{ l(isRuleBeingSaved(rule.id) ? 'editor.saving' : 'manager.edit') }}</el-button>
            <el-button data-automation-logs="true" @click="openLogViewer(rule)">{{ l('manager.viewLogs') }}</el-button>
            <el-button data-automation-flow-view-open="true" @click="openFlowView(rule)">{{ l('manager.viewFlow') }}</el-button>
            <el-button
              v-if="ruleHasActionType(rule, 'send_dingtalk_group_message')"
              :data-automation-group-deliveries="rule.id"
              @click="openGroupDeliveryViewer(rule)"
            >
              {{ l('manager.viewDeliveries') }}
            </el-button>
            <el-button
              v-if="ruleHasActionType(rule, 'send_dingtalk_person_message')"
              :data-automation-person-deliveries="rule.id"
              @click="openPersonDeliveryViewer(rule)"
            >
              {{ l('manager.viewDeliveries') }}
            </el-button>
            <el-button type="danger" plain data-automation-delete="true" @click="onDelete(rule)">{{ l('manager.delete') }}</el-button>
          </div>
        </div>
      </div>
    <MetaAutomationStepsPreview :visible="visible" :sheet-id="sheetId" :rules="rules" :fields="fields" :client="client" @records-changed="emit('records-changed')" />
    <MetaAutomationIntegrationPreview :visible="visible" :sheet-id="sheetId" :rules="rules" :client="client" />
    <MetaAutomationRuleEditor
      :visible="showRuleEditor"
      :sheet-id="sheetId"
      :rule="editingRule ?? undefined"
      :seed-rule="ruleEditorSeed"
      :fields="fields"
      :client="client"
      :views="views"
      :test-run-state="activeRuleTestRunState"
      :can-open-ding-talk-group-settings="props.canOpenDingTalkGroupSettings === true"
      :save-error="ruleEditorSaveError"
      :save-pending="ruleEditorSaves.some((save) => save.opening === ruleEditorOpening)"
      @close="closeRuleEditor"
      @save="onRuleEditorSave"
      @test="onTestRule"
      @open-dingtalk-groups="emit('open-dingtalk-groups')"
    />
    <MetaAutomationFlowView
      :visible="showFlowView"
      :rule="flowViewRule"
      :fields="fields"
      :sheet-id="sheetId"
      :client="client"
      @close="showFlowView = false"
    />
    <MetaAutomationLogViewer
      :visible="showLogViewer"
      :sheet-id="sheetId"
      :rule-id="logViewerRuleId"
      :rule="logViewerRule"
      :client="client"
      @close="showLogViewer = false"
      @open-person-deliveries="openPersonDeliveryViewerFromLog"
    />
    <MetaAutomationPersonDeliveryViewer
      :visible="showPersonDeliveryViewer"
      :sheet-id="sheetId"
      :rule-id="personDeliveryViewerRuleId"
      :client="client"
      :initial-status-filter="personDeliveryViewerInitialFilter"
      @close="showPersonDeliveryViewer = false"
    />
    <MetaAutomationGroupDeliveryViewer
      :visible="showGroupDeliveryViewer"
      :sheet-id="sheetId"
      :rule-id="groupDeliveryViewerRuleId"
      :client="client"
      @close="showGroupDeliveryViewer = false"
    />
  </el-drawer>
</template>

<script setup lang="ts">
import MetaBatchResultConfig from './MetaBatchResultConfig.vue'
import { copyText } from '../../utils/clipboard'
import { ref, computed, inject, watch, onBeforeUnmount } from 'vue'
import { trainingTemplateKey } from '../trainingTemplate'
import { ElButton, ElCheckbox, ElDrawer, ElInput, ElMessage, ElMessageBox, ElOption, ElSelect, ElTag } from 'element-plus'
import {
  forEachWithConcurrency,
  RECIPIENT_NAME_LOOKUP_CONCURRENCY,
  RECIPIENT_NAME_LOOKUP_RETRY_AFTER_MS,
  useDingTalkPersonRecipientStatus,
  type DingTalkPersonRecipientState,
} from '../composables/useDingTalkPersonRecipientStatus'
import { useRouter } from 'vue-router'
import type {
  AutomationExecution,
  AutomationRule,
  AutomationTriggerType,
  AutomationActionType,
  AutomationStats,
  DingTalkGroupDestination,
  MetaSheetPermissionCandidate,
  MetaView,
} from '../types'
import { AppRouteNames } from '../../router/types'
import { useLocale } from '../../composables/useLocale'
import { useMultitableAutomations } from '../composables/useMultitableAutomations'
import type { MultitableApiClient } from '../api/client'
import MetaAutomationRuleEditor from './MetaAutomationRuleEditor.vue'
import MetaAutomationLogViewer from './MetaAutomationLogViewer.vue'
import MetaAutomationFlowView from './MetaAutomationFlowView.vue'
import MetaAutomationGroupDeliveryViewer from './MetaAutomationGroupDeliveryViewer.vue'
import MetaAutomationPersonDeliveryViewer from './MetaAutomationPersonDeliveryViewer.vue'
import MetaAutomationIntegrationPreview from './MetaAutomationIntegrationPreview.vue'
import MetaAutomationStepsPreview from './MetaAutomationStepsPreview.vue'
import { applyDingTalkNotificationPreset, type DingTalkNotificationPreset } from '../utils/dingtalkNotificationPresets'
import {
  appendTemplateToken,
  DINGTALK_BODY_TEMPLATE_TOKENS,
  DINGTALK_TITLE_TEMPLATE_TOKENS,
  dingTalkTemplateTokenLabel,
} from '../utils/dingtalkNotificationTemplateTokens'
import { listDingTalkTemplateSyntaxWarnings } from '../utils/dingtalkNotificationTemplateLint'
import { renderDingTalkTemplateExample } from '../utils/dingtalkNotificationTemplateExample'
import {
  isDingTalkMemberGroupRecipientField,
  listDingTalkGroupDestinationFieldPathWarnings,
  listDingTalkPersonMemberGroupRecipientFieldPathWarnings,
  listDingTalkPersonRecipientFieldPathWarnings,
} from '../utils/dingtalkRecipientFieldWarnings'
import {
  getDingTalkPublicFormLinkAccessState,
  type DingTalkPublicFormLinkAccessLevel,
  listDingTalkPublicFormLinkBlockingErrors,
  listDingTalkPublicFormLinkWarnings,
} from '../utils/dingtalkPublicFormLinkWarnings'
import {
  listDingTalkInternalViewLinkBlockingErrors,
  listDingTalkInternalViewLinkWarnings,
} from '../utils/dingtalkInternalViewLinkWarnings'
import {
  automationActionTypeLabel,
  automationCardActionSummary,
  automationCardLinkLabel,
  automationCardLinkSummary,
  automationCardStats,
  automationCardTriggerSummary,
  automationDeleteRuleConfirmMessage,
  automationDingTalkDestinationScopeLabel,
  automationDingTalkDestinationSubtitle,
  automationDingTalkPersonAccessLabel,
  automationDingTalkPersonStatusLabel,
  automationDingTalkPersonSubjectLabel,
  automationDingTalkPresetLabel,
  automationLabel,
  automationLeftSaveFailedMessage,
  automationLastRunChip,
  automationDingTalkRecipientOutcomeText,
  automationDingTalkSaveNotice,
  automationDingTalkSelectedNotLinkedSummary,
  automationTestRunDingTalkOutcome,
  automationTestRunFailed,
  automationTestRunRequestFailed,
  automationTestRunSkipped,
  automationTestRunSucceeded,
  isSimulatedMerge,
  readDingTalkRecipientOutcome,
  automationTriggerTypeLabel,
  type AutomationLabelKey,
  type AutomationLastRunChip,
} from '../utils/meta-automation-labels'
import { loadRuleEntriesConcurrently, mergeRuleEntries } from '../utils/automation-rule-concurrent-merge'
import {
  AUTOMATION_RECIPES,
  applyRecipeToDraft,
  automationRuleTemplateOffers,
  automationTemplateLockedReason,
  buildAutomationTemplateSeed,
  type AutomationRecipe,
  type AutomationRuleTemplateOffer,
  type AutomationRuleTemplateSeed,
} from '../automationRecipes'
import { useFeatureFlags } from '../../stores/featureFlags'
import { firstReadConfig, hasMergedApproval, hasMergedMessages, isMergedApproval, ruleActions } from '../automationFlowView'
import { isMergeMessage } from '../automationMergeRows'
import { storedRuleHasDeletedTriggerSelfMutation } from '../automationSaveBlockReasons'
import { callConnectionErrorText } from '../callConnectionStepView'
import { mergeRefusalText } from '../automationMergeRefusals'
import { CALL_CONNECTION_ACTION_TYPE, TRANSFORM_RECORDS_ACTION_TYPE } from '../callConnectionAuthoring'

const props = defineProps<{
  visible: boolean
  sheetId: string
  selectedRecordIds?: string[]
  // `options` mirrors MetaField.options (types.ts): the backend-populated convenience shape for select
  // fields. Pass-through here, but the rule editor READS it (#5742 resultWriteback outcome picker + its
  // missing-option blocker), so leaving it off this declaration types the data away on the way through.
  fields: Array<{
    id: string
    name: string
    type: string
    property?: Record<string, unknown>
    options?: Array<{ value: string; color?: string }>
  }>
  client?: MultitableApiClient
  views?: MetaView[]
  /** 客户反馈 2026-10-21 (c): the host can open API & Webhooks > DingTalk Groups (the workbench can). */
  canOpenDingTalkGroupSettings?: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'updated'): void
  (e: 'records-changed'): void
  (e: 'open-dingtalk-groups'): void
}>()

const router = useRouter()
const { isZh } = useLocale()
const l = (key: AutomationLabelKey) => automationLabel(key, isZh.value)

type AutomationTestRunState = {
  status: 'running' | 'success' | 'failed' | 'skipped' | 'warning'
  message: string
  simulatedMerge?: boolean
}

const { rules, loading, error, loadRules, createRule, updateRule, deleteRule, toggleRule } =
  useMultitableAutomations(props.client)
const managerErrorRef = ref<HTMLElement | null>(null)
watch(error, (message) => {
  if (!message) return
  managerErrorRef.value?.scrollIntoView?.({ block: 'nearest' })
}, { flush: 'post' })

const showForm = ref(false)
const editingRuleId = ref<string | null>(null)
let quickRuleUpdatedAt: string | undefined

interface DraftState {
  name: string
  triggerType: AutomationTriggerType
  triggerFieldId: string
  actionType: AutomationActionType
  notifyUserIds: string
  notifyMessage: string
  targetFieldId: string
  targetValue: string
  dingtalkDestinationIds: string[]
  dingtalkDestinationPickerId: string
  dingtalkDestinationFieldPath: string
  dingtalkTitleTemplate: string
  dingtalkBodyTemplate: string
  publicFormViewId: string
  internalViewId: string
  dingtalkPersonUserIds: string
  dingtalkPersonMemberGroupIds: string
  dingtalkPersonRecipientFieldPath: string
  dingtalkPersonMemberGroupRecipientFieldPath: string
  dingtalkPersonTitleTemplate: string
  dingtalkPersonBodyTemplate: string
  dingtalkPersonPublicFormViewId: string
  dingtalkPersonInternalViewId: string
}

function emptyDraft(): DraftState {
  return {
    name: '',
    triggerType: 'record.created',
    triggerFieldId: '',
    actionType: 'send_notification',
    notifyUserIds: '',
    notifyMessage: '',
    targetFieldId: '',
    targetValue: '',
    dingtalkDestinationIds: [],
    dingtalkDestinationPickerId: '',
    dingtalkDestinationFieldPath: '',
    dingtalkTitleTemplate: '',
    dingtalkBodyTemplate: '',
    publicFormViewId: '',
    internalViewId: '',
    dingtalkPersonUserIds: '',
    dingtalkPersonMemberGroupIds: '',
    dingtalkPersonRecipientFieldPath: '',
    dingtalkPersonMemberGroupRecipientFieldPath: '',
    dingtalkPersonTitleTemplate: '',
    dingtalkPersonBodyTemplate: '',
    dingtalkPersonPublicFormViewId: '',
    dingtalkPersonInternalViewId: '',
  }
}

const draft = ref<DraftState>(emptyDraft())
const dingTalkDestinations = ref<DingTalkGroupDestination[]>([])
const dingTalkDestinationsReloading = ref(false)

// 客户反馈 2026-10-21 (c): after adding a group in API & Webhooks > DingTalk Groups, pick it up without
// closing the form.
async function reloadDingTalkDestinations() {
  if (!props.client || !props.sheetId || dingTalkDestinationsReloading.value) return
  dingTalkDestinationsReloading.value = true
  try {
    dingTalkDestinations.value = await props.client.listDingTalkGroups(props.sheetId)
  } catch {
    // keep what we had
  } finally {
    dingTalkDestinationsReloading.value = false
  }
}
const dingtalkPersonUserSearch = ref('')
const dingtalkPersonUserSearchLoading = ref(false)
const dingtalkPersonUserSearchError = ref('')
const dingtalkPersonUserSuggestions = ref<MetaSheetPermissionCandidate[]>([])

type DingTalkPersonRecipientDirectoryEntry = {
  label: string
  subtitle?: string
  dingtalkBound?: boolean | null
  dingtalkGrantEnabled?: boolean | null
  dingtalkPersonDeliveryAvailable?: boolean | null
}

const dingtalkPersonUserDirectory = ref<Record<string, DingTalkPersonRecipientDirectoryEntry>>({})
// send_notification recipient picker (quick form). Names/emails come from the shared
// dingtalkPersonUserDirectory (same candidate endpoint); ids looked up and not found are misses.
const notifyRecipientSearch = ref('')
const notifyRecipientSuggestions = ref<MetaSheetPermissionCandidate[]>([])
const notifyRecipientSearchLoading = ref(false)
const notifyRecipientSearchError = ref('')
const notifyRecipientMisses = ref<Record<string, boolean>>({})
const notifyRecipientResolveInFlight = new Set<string>()
const notifyRecipientLookupFailedAt = new Map<string, number>()
let notifyRecipientSuggestionLoadId = 0
const copiedPreviewKey = ref('')
let dingtalkPersonSuggestionLoadId = 0
let copiedPreviewResetTimer: ReturnType<typeof setTimeout> | null = null
const formViews = computed(() => (props.views ?? []).filter((view) =>
  view.type === 'form' && (!view.sheetId || view.sheetId === props.sheetId),
))
const internalViews = computed(() => (props.views ?? []).filter((view) => !view.sheetId || view.sheetId === props.sheetId))
const draftGroupPublicFormAccessState = computed(() =>
  getDingTalkPublicFormLinkAccessState(draft.value.publicFormViewId, formViews.value, { isZh: isZh.value }),
)
const draftPersonPublicFormAccessState = computed(() =>
  getDingTalkPublicFormLinkAccessState(draft.value.dingtalkPersonPublicFormViewId, formViews.value, { isZh: isZh.value }),
)

interface DingTalkCardLink {
  key: string
  label: string
  href?: string
  viewId?: string
  accessSummary?: string
  audienceSummary?: string
  accessLevel?: DingTalkPublicFormLinkAccessLevel
}

function parseUserIdsText(value: string): string[] {
  return value
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function parseMemberGroupIdsText(value: string): string[] {
  return value
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function personRecipientDirectoryKey(subjectType: 'user' | 'member-group', subjectId: string) {
  return `${subjectType}:${subjectId}`
}

function personRecipientCandidateKey(candidate: MetaSheetPermissionCandidate) {
  return personRecipientDirectoryKey(candidate.subjectType === 'member-group' ? 'member-group' : 'user', candidate.subjectId)
}

function isPersonRecipientCandidate(candidate: MetaSheetPermissionCandidate): boolean {
  return candidate.subjectType === 'user' || candidate.subjectType === 'member-group'
}

function isInactivePersonRecipientCandidate(candidate: MetaSheetPermissionCandidate): boolean {
  return candidate.subjectType === 'user' && candidate.isActive === false
}

function personRecipientSubjectLabel(candidate: MetaSheetPermissionCandidate): string {
  return automationDingTalkPersonSubjectLabel(candidate.subjectType === 'member-group' ? 'member-group' : 'user', isZh.value)
}

function personRecipientAccessLabel(accessLevel: MetaSheetPermissionCandidate['accessLevel']): string {
  return accessLevel ? automationDingTalkPersonAccessLabel(accessLevel, isZh.value) : ''
}

function personRecipientDingTalkStatusLabel(
  subjectType: MetaSheetPermissionCandidate['subjectType'],
  status: Pick<MetaSheetPermissionCandidate, 'dingtalkBound' | 'dingtalkGrantEnabled' | 'dingtalkPersonDeliveryAvailable'>,
): string {
  if (subjectType === 'member-group') return automationDingTalkPersonStatusLabel('memberGroupCheckedIndividually', isZh.value)
  if (subjectType !== 'user') return ''
  if (status.dingtalkPersonDeliveryAvailable === false) return automationDingTalkPersonStatusLabel('noDeliveryLink', isZh.value)
  if (status.dingtalkPersonDeliveryAvailable === true && status.dingtalkGrantEnabled === true) return automationDingTalkPersonStatusLabel('deliveryReadyGrantEnabled', isZh.value)
  if (status.dingtalkPersonDeliveryAvailable === true && status.dingtalkGrantEnabled === false) return automationDingTalkPersonStatusLabel('deliveryReadyGrantDisabled', isZh.value)
  if (status.dingtalkBound === false) return automationDingTalkPersonStatusLabel('notBound', isZh.value)
  if (status.dingtalkBound === true && status.dingtalkGrantEnabled === true) return automationDingTalkPersonStatusLabel('boundGrantEnabled', isZh.value)
  if (status.dingtalkBound === true && status.dingtalkGrantEnabled === false) return automationDingTalkPersonStatusLabel('boundGrantDisabled', isZh.value)
  return ''
}

function rememberDingTalkPersonSuggestions(items: MetaSheetPermissionCandidate[]) {
  const next = { ...dingtalkPersonUserDirectory.value }
  for (const item of items) {
    if (item.subjectType !== 'user' && item.subjectType !== 'member-group') continue
    next[personRecipientDirectoryKey(item.subjectType, item.subjectId)] = {
      label: item.label,
      subtitle: item.subtitle ?? undefined,
      dingtalkBound: item.dingtalkBound ?? null,
      dingtalkGrantEnabled: item.dingtalkGrantEnabled ?? null,
      dingtalkPersonDeliveryAvailable: item.dingtalkPersonDeliveryAvailable ?? null,
    }
  }
  dingtalkPersonUserDirectory.value = next
}

// 客户反馈 2026-10-21 item 1 (review round 1, F2): the quick legacy form gets the same sender-side preflight
// as the rule editor — picked or typed local user ids are checked against the sender's own query (the roster
// only lists users with a multitable role), with 未找到该用户 / 已停用 / 未绑定钉钉 badges and counts.
const dingtalkPersonRecipientStatus = useDingTalkPersonRecipientStatus({
  client: () => props.client,
  sheetId: () => props.sheetId,
})
const DINGTALK_PERSON_STATE_LABELS: Partial<Record<DingTalkPersonRecipientState, AutomationLabelKey>> = {
  missing: 'dingtalk.recipientMissing',
  inactive: 'dingtalk.recipientInactive',
  unlinked: 'dingtalk.recipientNotLinked',
  checking: 'dingtalk.recipientChecking',
  failed: 'dingtalk.recipientCheckFailed',
}

const selectedDingTalkPersonRecipients = computed(() =>
  Array.from(new Set(parseUserIdsText(draft.value.dingtalkPersonUserIds))).map((id) => {
    const directoryEntry = dingtalkPersonUserDirectory.value[personRecipientDirectoryKey('user', id)]
    const state = dingtalkPersonRecipientStatus.stateOf(id)
    const stateLabelKey = DINGTALK_PERSON_STATE_LABELS[state]
    const known = state === 'missing' || state === 'inactive' || state === 'unlinked' || state === 'ready'
    return {
      id,
      // Round 1b: a name only when the roster knows the user (see the rule editor).
      // Round 2: the roster labels an unnamed user with its id — that is not a name either.
      named: Boolean(directoryEntry?.label) && directoryEntry?.label !== id,
      // Round 1c: exists for the sender, but not a member the search can name (see the rule editor).
      outsideMemberList: !directoryEntry && notifyRecipientMisses.value[id] === true && (state === 'ready' || state === 'unlinked' || state === 'inactive'),
      label: directoryEntry?.label ?? id,
      subtitle: directoryEntry?.subtitle,
      dingtalkBound: directoryEntry?.dingtalkBound ?? null,
      dingtalkGrantEnabled: directoryEntry?.dingtalkGrantEnabled ?? null,
      dingtalkPersonDeliveryAvailable: known ? state === 'ready' : directoryEntry?.dingtalkPersonDeliveryAvailable ?? null,
      state,
      stateLabel: stateLabelKey ? l(stateLabelKey) : '',
    }
  }),
)

// Round 1b: typed ids get their name from the roster and their link/active status from the preflight.
function onDingTalkPersonUserIdsBlur() {
  const ids = parseUserIdsText(draft.value.dingtalkPersonUserIds)
  void dingtalkPersonRecipientStatus.check(ids)
  void resolveNotifyRecipientIds(ids)
}

const selectedDingTalkPersonCounts = computed(() => {
  const recipients = selectedDingTalkPersonRecipients.value
  const counts = dingtalkPersonRecipientStatus.counts(recipients.map((recipient) => recipient.id))
  counts.notLinked += recipients.filter((recipient) => recipient.state === 'unknown' && recipient.dingtalkPersonDeliveryAvailable === false).length
  return counts
})

// 客户反馈 2026-10-21 (a): visible BEFORE saving — selected users the sender will skip, as counts.
const selectedDingTalkPersonNotLinkedSummary = computed(() => automationDingTalkSelectedNotLinkedSummary(
  selectedDingTalkPersonCounts.value,
  isZh.value,
))

const selectedDingTalkPersonMemberGroups = computed(() =>
  parseMemberGroupIdsText(draft.value.dingtalkPersonMemberGroupIds).map((id) => {
    const directoryEntry = dingtalkPersonUserDirectory.value[personRecipientDirectoryKey('member-group', id)]
    return {
      id,
      label: directoryEntry?.label ?? id,
      subtitle: directoryEntry?.subtitle,
      dingtalkBound: directoryEntry?.dingtalkBound ?? null,
      dingtalkGrantEnabled: directoryEntry?.dingtalkGrantEnabled ?? null,
      dingtalkPersonDeliveryAvailable: directoryEntry?.dingtalkPersonDeliveryAvailable ?? null,
    }
  }),
)

const availableDingTalkPersonSuggestions = computed(() => {
  const selected = new Set(parseUserIdsText(draft.value.dingtalkPersonUserIds))
  const selectedGroups = new Set(parseMemberGroupIdsText(draft.value.dingtalkPersonMemberGroupIds))
  return dingtalkPersonUserSuggestions.value.filter((candidate) => {
    if (!isPersonRecipientCandidate(candidate)) return false
    if (candidate.subjectType === 'member-group') return !selectedGroups.has(candidate.subjectId)
    return !selected.has(candidate.subjectId)
  })
})

async function loadDingTalkPersonSuggestions() {
  const query = dingtalkPersonUserSearch.value.trim()
  if (!props.client || !showForm.value || draft.value.actionType !== 'send_dingtalk_person_message' || !query) {
    dingtalkPersonUserSuggestions.value = []
    dingtalkPersonUserSearchError.value = ''
    dingtalkPersonUserSearchLoading.value = false
    return
  }

  const requestId = ++dingtalkPersonSuggestionLoadId
  dingtalkPersonUserSearchLoading.value = true
  dingtalkPersonUserSearchError.value = ''
  try {
    const response = await props.client.listFormShareCandidates(props.sheetId, {
      q: query,
      limit: 8,
    })
    if (requestId !== dingtalkPersonSuggestionLoadId) return
    rememberDingTalkPersonSuggestions(response.items)
    dingtalkPersonUserSuggestions.value = response.items
  } catch (error) {
    if (requestId !== dingtalkPersonSuggestionLoadId) return
    dingtalkPersonUserSuggestions.value = []
    dingtalkPersonUserSearchError.value = error instanceof Error ? error.message : 'Failed to search users and member groups'
  } finally {
    if (requestId === dingtalkPersonSuggestionLoadId) {
      dingtalkPersonUserSearchLoading.value = false
    }
  }
}

function addDingTalkPersonRecipient(candidate: MetaSheetPermissionCandidate) {
  if (!isPersonRecipientCandidate(candidate)) return
  if (isInactivePersonRecipientCandidate(candidate)) return
  if (candidate.subjectType === 'member-group') {
    const ids = new Set(parseMemberGroupIdsText(draft.value.dingtalkPersonMemberGroupIds))
    ids.add(candidate.subjectId)
    draft.value.dingtalkPersonMemberGroupIds = Array.from(ids).join(', ')
  } else {
    const ids = new Set(parseUserIdsText(draft.value.dingtalkPersonUserIds))
    ids.add(candidate.subjectId)
    draft.value.dingtalkPersonUserIds = Array.from(ids).join(', ')
    void dingtalkPersonRecipientStatus.check([candidate.subjectId])
  }
  rememberDingTalkPersonSuggestions([candidate])
  dingtalkPersonUserSearch.value = ''
  dingtalkPersonUserSuggestions.value = []
  dingtalkPersonUserSearchError.value = ''
}

function removeDingTalkPersonRecipient(userId: string) {
  draft.value.dingtalkPersonUserIds = parseUserIdsText(draft.value.dingtalkPersonUserIds)
    .filter((id) => id !== userId)
    .join(', ')
}

function removeDingTalkPersonMemberGroup(groupId: string) {
  draft.value.dingtalkPersonMemberGroupIds = parseMemberGroupIdsText(draft.value.dingtalkPersonMemberGroupIds)
    .filter((id) => id !== groupId)
    .join(', ')
}

// ---------------------------------------------------------------------------
// send_notification recipient picker (quick form). Same data source as the DingTalk person
// picker above (form-share candidates = the roster the backend save gate validates against),
// filtered to users; only the user id is written into draft.notifyUserIds.
// ---------------------------------------------------------------------------
const selectedNotifyRecipients = computed(() =>
  Array.from(new Set(parseUserIdsText(draft.value.notifyUserIds))).map((id) => {
    const directoryEntry = dingtalkPersonUserDirectory.value[personRecipientDirectoryKey('user', id)]
    return {
      id,
      label: directoryEntry?.label ?? id,
      subtitle: directoryEntry?.subtitle,
      unresolved: !directoryEntry && notifyRecipientMisses.value[id] === true,
    }
  }),
)

const availableNotifyRecipientSuggestions = computed(() => {
  const selected = new Set(parseUserIdsText(draft.value.notifyUserIds))
  return notifyRecipientSuggestions.value.filter(
    (candidate) => candidate.subjectType === 'user' && !selected.has(candidate.subjectId),
  )
})

function resetNotifyRecipientPicker() {
  notifyRecipientSearch.value = ''
  notifyRecipientSuggestions.value = []
  notifyRecipientSearchError.value = ''
  notifyRecipientSearchLoading.value = false
  notifyRecipientMisses.value = {}
}

async function loadNotifyRecipientSuggestions() {
  const query = notifyRecipientSearch.value.trim()
  if (!props.client || !showForm.value || draft.value.actionType !== 'send_notification' || !query) {
    notifyRecipientSuggestions.value = []
    notifyRecipientSearchError.value = ''
    notifyRecipientSearchLoading.value = false
    return
  }

  const requestId = ++notifyRecipientSuggestionLoadId
  notifyRecipientSearchLoading.value = true
  notifyRecipientSearchError.value = ''
  try {
    const response = await props.client.listFormShareCandidates(props.sheetId, { q: query, limit: 8 })
    if (requestId !== notifyRecipientSuggestionLoadId) return
    const users = response.items.filter((candidate) => candidate.subjectType === 'user')
    rememberDingTalkPersonSuggestions(users)
    notifyRecipientSuggestions.value = users
  } catch (error) {
    if (requestId !== notifyRecipientSuggestionLoadId) return
    notifyRecipientSuggestions.value = []
    notifyRecipientSearchError.value = error instanceof Error ? error.message : 'Failed to search users'
  } finally {
    if (requestId === notifyRecipientSuggestionLoadId) {
      notifyRecipientSearchLoading.value = false
    }
  }
}

function addNotifyRecipient(candidate: MetaSheetPermissionCandidate) {
  if (candidate.subjectType !== 'user') return
  if (isInactivePersonRecipientCandidate(candidate)) return
  const ids = new Set(parseUserIdsText(draft.value.notifyUserIds))
  ids.add(candidate.subjectId)
  draft.value.notifyUserIds = Array.from(ids).join(', ')
  rememberDingTalkPersonSuggestions([candidate])
  if (notifyRecipientMisses.value[candidate.subjectId]) {
    const rest = { ...notifyRecipientMisses.value }
    delete rest[candidate.subjectId]
    notifyRecipientMisses.value = rest
  }
  notifyRecipientSearch.value = ''
  notifyRecipientSuggestions.value = []
  notifyRecipientSearchError.value = ''
}

function removeNotifyRecipient(userId: string) {
  draft.value.notifyUserIds = parseUserIdsText(draft.value.notifyUserIds)
    .filter((id) => id !== userId)
    .join(', ')
}

// Exact-id lookup (the candidate search matches id/email/name substrings): found → directory entry,
// not found → miss ("unmatched" badge), lookup error → undecided (plain raw-id chip).
async function resolveNotifyRecipientIds(ids: string[]) {
  const client = props.client
  if (!client) return
  const now = Date.now()
  const pending = Array.from(new Set(ids)).filter((id) =>
    !dingtalkPersonUserDirectory.value[personRecipientDirectoryKey('user', id)]
    && notifyRecipientMisses.value[id] === undefined
    && !notifyRecipientResolveInFlight.has(id)
    && !(now - (notifyRecipientLookupFailedAt.get(id) ?? -Infinity) < RECIPIENT_NAME_LOOKUP_RETRY_AFTER_MS),
  )
  for (const id of pending) notifyRecipientResolveInFlight.add(id)
  // Round 1b (F10): bounded concurrency; a failed lookup waits before a retry.
  await forEachWithConcurrency(pending, RECIPIENT_NAME_LOOKUP_CONCURRENCY, async (id) => {
    try {
      const response = await client.listFormShareCandidates(props.sheetId, { q: id, limit: 50 })
      const matches = response.items.filter((item) => item.subjectType === 'user' && item.subjectId === id)
      if (matches.length) {
        rememberDingTalkPersonSuggestions(matches)
      } else {
        notifyRecipientMisses.value = { ...notifyRecipientMisses.value, [id]: true }
      }
      notifyRecipientLookupFailedAt.delete(id)
    } catch {
      // Lookup unavailable (no search permission, projection sheet, network): keep the raw id chip.
      notifyRecipientLookupFailedAt.set(id, Date.now())
    } finally {
      notifyRecipientResolveInFlight.delete(id)
    }
  })
}

function parseGroupDestinationIds(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean),
    ))
  }
  if (typeof value === 'string' && value.trim()) {
    return [value.trim()]
  }
  return []
}

function dingTalkGroupName(destinationId: string) {
  if (!destinationId) return 'No group selected'
  return dingTalkDestinations.value.find((item) => item.id === destinationId)?.name ?? destinationId
}

function dingTalkDestinationScope(destination?: DingTalkGroupDestination): 'private' | 'sheet' | 'org' {
  if (!destination) return 'private'
  if (destination.scope === 'org' || destination.orgId) return 'org'
  if (destination.scope === 'sheet' || destination.sheetId) return 'sheet'
  return 'private'
}

function dingTalkDestinationScopeLabel(destination?: DingTalkGroupDestination): string {
  const scope = dingTalkDestinationScope(destination)
  return automationDingTalkDestinationScopeLabel(scope, isZh.value)
}

function dingTalkDestinationSubtitle(destination?: DingTalkGroupDestination): string | undefined {
  const scope = dingTalkDestinationScope(destination)
  return automationDingTalkDestinationSubtitle(scope, scope === 'org' ? destination?.orgId ?? '' : destination?.sheetId ?? '', isZh.value)
}

const selectedDingTalkGroupDestinations = computed(() =>
  draft.value.dingtalkDestinationIds.map((id) => {
    const destination = dingTalkDestinations.value.find((item) => item.id === id)
    return {
      id,
      label: destination?.name ?? id,
      subtitle: dingTalkDestinationSubtitle(destination),
    }
  }),
)

const dingTalkGroupDestinationCandidateFields = computed(() => props.fields)

const availableDingTalkGroupDestinations = computed(() => {
  const selected = new Set(draft.value.dingtalkDestinationIds)
  return dingTalkDestinations.value.filter((destination) => !selected.has(destination.id))
})

function appendDingTalkGroupDestination(value: string) {
  const destinationId = value.trim()
  if (!destinationId) return
  draft.value.dingtalkDestinationIds = Array.from(new Set([...draft.value.dingtalkDestinationIds, destinationId]))
  draft.value.dingtalkDestinationPickerId = ''
}

function removeDingTalkGroupDestination(destinationId: string) {
  draft.value.dingtalkDestinationIds = draft.value.dingtalkDestinationIds.filter((id) => id !== destinationId)
}

const dingTalkGroupSummary = computed(() => {
  if (!selectedDingTalkGroupDestinations.value.length) return l('dingtalk.noGroupsSelected')
  return selectedDingTalkGroupDestinations.value.map((item) => item.label).join(', ')
})

function viewSummaryName(viewId: string, fallback: string) {
  const id = viewId.trim()
  if (!id) return fallback
  return (props.views ?? []).find((view) => view.id === id)?.name ?? id
}

function templatePreviewText(value: string, fallback: string) {
  return value.trim() ? value.trim() : fallback
}

function renderedTemplateExample(value: string, fallback: string) {
  const trimmed = value.trim()
  if (!trimmed) return fallback
  const rendered = renderDingTalkTemplateExample(trimmed, isZh.value).trim()
  return rendered || fallback
}

function publicFormLinkWarnings(value: unknown, warnWhenDingTalkAccessRisk = false) {
  return listDingTalkPublicFormLinkWarnings(value, formViews.value, {
    isZh: isZh.value,
    warnWhenFullyPublic: warnWhenDingTalkAccessRisk,
    warnWhenProtectedWithoutAllowlist: warnWhenDingTalkAccessRisk,
  })
}

function publicFormLinkBlockingErrors(value: unknown) {
  return listDingTalkPublicFormLinkBlockingErrors(value, formViews.value, { isZh: isZh.value })
}

function internalViewLinkWarnings(value: unknown) {
  return listDingTalkInternalViewLinkWarnings(value, internalViews.value, isZh.value)
}

function internalViewLinkBlockingErrors(value: unknown) {
  return listDingTalkInternalViewLinkBlockingErrors(value, internalViews.value, isZh.value)
}

function readPublicFormToken(view: MetaView): string {
  const publicForm = view.config?.publicForm
  if (!publicForm || typeof publicForm !== 'object' || Array.isArray(publicForm)) return ''
  const token = (publicForm as Record<string, unknown>).publicToken
  return typeof token === 'string' ? token.trim() : ''
}

function buildPublicFormHref(viewId: string, publicToken: string): string {
  return `${window.location.origin}/multitable/public-form/${props.sheetId}/${viewId}?publicToken=${encodeURIComponent(publicToken)}`
}

function dingTalkCardLinks(rule: AutomationRule): DingTalkCardLink[] {
  const seen = new Set<string>()
  const links: DingTalkCardLink[] = []

  for (const { type, config: actionConfig } of ruleActions(rule)) {
    // The delivery link is scoped to one recipient's batch. A saved single-row link would open the wrong rows.
    if (!isDingTalkActionType(type) || actionConfig.mergeRows) continue
    const publicFormViewId = typeof actionConfig.publicFormViewId === 'string'
      ? actionConfig.publicFormViewId.trim()
      : ''
    if (publicFormViewId && !listDingTalkPublicFormLinkBlockingErrors(publicFormViewId, formViews.value).length) {
      const view = formViews.value.find((item) => item.id === publicFormViewId)
      const publicToken = view ? readPublicFormToken(view) : ''
      const key = `public-form:${publicFormViewId}`
      if (view && publicToken && !seen.has(key)) {
        const accessState = getDingTalkPublicFormLinkAccessState(publicFormViewId, formViews.value)
        seen.add(key)
        links.push({
          key,
          label: automationCardLinkLabel('publicForm', viewSummaryName(publicFormViewId, publicFormViewId), isZh.value),
          href: buildPublicFormHref(publicFormViewId, publicToken),
          accessSummary: accessState.summary,
          audienceSummary: accessState.audienceSummary,
          accessLevel: accessState.level,
        })
      }
    }

    const internalViewId = typeof actionConfig.internalViewId === 'string'
      ? actionConfig.internalViewId.trim()
      : ''
    if (internalViewId && !listDingTalkInternalViewLinkBlockingErrors(internalViewId, internalViews.value).length) {
      const key = `internal-view:${internalViewId}`
      if (!seen.has(key)) {
        seen.add(key)
        links.push({
          key,
          label: automationCardLinkLabel('internalView', viewSummaryName(internalViewId, internalViewId), isZh.value),
          viewId: internalViewId,
        })
      }
    }
  }

  return links
}

function openInternalView(viewId: string) {
  if (!viewId) return
  void router.push({
    name: AppRouteNames.MULTITABLE,
    params: {
      sheetId: props.sheetId,
      viewId,
    },
  })
}

function copyPreviewText(key: string, text: string) {
  const trimmed = text.trim()
  if (!trimmed) return
  void copyText(trimmed).then((ok) => {
    if (!ok) return
    copiedPreviewKey.value = key
    if (copiedPreviewResetTimer) window.clearTimeout(copiedPreviewResetTimer)
    copiedPreviewResetTimer = window.setTimeout(() => {
      if (copiedPreviewKey.value === key) copiedPreviewKey.value = ''
    }, 1500)
  })
}

const dingTalkPersonRecipientSummary = computed(() => {
  const userLabels = selectedDingTalkPersonRecipients.value.map((item) => item.label)
  const groupLabels = selectedDingTalkPersonMemberGroups.value.map((item) => item.label)
  const parts = [
    userLabels.length ? `${isZh.value ? '用户' : 'Users'}: ${userLabels.join(', ')}` : '',
    groupLabels.length ? `${isZh.value ? '成员组' : 'Groups'}: ${groupLabels.join(', ')}` : '',
  ].filter(Boolean)
  if (!parts.length) return l('dingtalk.noRecipientsSelected')
  return parts.join(' | ')
})

const selectedDingTalkGroupDestinationFields = computed(() => parseRecipientFieldPathsText(draft.value.dingtalkDestinationFieldPath)
  .map((path) => ({
    id: path,
    label: recipientFieldSummaryLabel(path),
  }))
  .filter((item) => item.label))

function parseRecipientFieldPathsText(value: string): string[] {
  return Array.from(new Set(
    value
      .split(/[\n,]+/)
      .map((entry) => entry.trim().replace(/^record\./, ''))
      .filter(Boolean),
  ))
}

function recipientFieldSummaryLabel(path: string) {
  const normalized = path.trim().replace(/^record\./, '')
  if (!normalized) return ''
  const field = props.fields.find((item) => item.id === normalized)
  return field ? `${field.name} (record.${normalized})` : `record.${normalized}`
}

function groupDestinationFieldPathWarnings(value: string) {
  return listDingTalkGroupDestinationFieldPathWarnings(value, props.fields, isZh.value)
}

const dingTalkPersonRecipientCandidateFields = computed(() => props.fields.filter((field) => field.type === 'user'))
const dingTalkPersonMemberGroupRecipientCandidateFields = computed(() => props.fields.filter(isDingTalkMemberGroupRecipientField))

const selectedDingTalkPersonRecipientFields = computed(() => parseRecipientFieldPathsText(draft.value.dingtalkPersonRecipientFieldPath)
  .map((path) => ({
    id: path,
    label: recipientFieldSummaryLabel(path),
  }))
  .filter((item) => item.label))

const selectedDingTalkPersonMemberGroupRecipientFields = computed(() => parseRecipientFieldPathsText(draft.value.dingtalkPersonMemberGroupRecipientFieldPath)
  .map((path) => ({
    id: path,
    label: recipientFieldSummaryLabel(path),
  }))
  .filter((item) => item.label))

function recipientFieldPathWarnings(value: string) {
  return listDingTalkPersonRecipientFieldPathWarnings(value, props.fields, isZh.value)
}

function memberGroupRecipientFieldPathWarnings(value: string) {
  return listDingTalkPersonMemberGroupRecipientFieldPathWarnings(value, props.fields, isZh.value)
}

const dingTalkPersonRecipientFieldSummary = computed(() => {
  const labels = selectedDingTalkPersonRecipientFields.value.map((item) => item.label)
  if (!labels.length) return l('dingtalk.noDynamicRecipientField')
  return labels.join(', ')
})

const dingTalkPersonMemberGroupFieldSummary = computed(() => {
  const labels = parseRecipientFieldPathsText(draft.value.dingtalkPersonMemberGroupRecipientFieldPath)
    .map((path) => recipientFieldSummaryLabel(path))
    .filter(Boolean)
  if (!labels.length) return l('dingtalk.noDynamicMemberGroupField')
  return labels.join(', ')
})

const dingTalkGroupFieldSummary = computed(() => {
  const labels = selectedDingTalkGroupDestinationFields.value.map((item) => item.label)
  if (!labels.length) return l('dingtalk.noDynamicGroupField')
  return labels.join(', ')
})

function appendDingTalkGroupDestinationField(selected: string) {
  const value = selected.trim()
  if (!value) return
  const paths = parseRecipientFieldPathsText(draft.value.dingtalkDestinationFieldPath)
  paths.push(value)
  draft.value.dingtalkDestinationFieldPath = Array.from(new Set(paths))
    .map((path) => `record.${path}`)
    .join(', ')
}

function removeDingTalkGroupDestinationField(path: string) {
  draft.value.dingtalkDestinationFieldPath = parseRecipientFieldPathsText(draft.value.dingtalkDestinationFieldPath)
    .filter((entry) => entry !== path)
    .map((entry) => `record.${entry}`)
    .join(', ')
}

function appendDingTalkPersonRecipientField(selected: string) {
  const value = selected.trim()
  if (!value) return
  const paths = parseRecipientFieldPathsText(draft.value.dingtalkPersonRecipientFieldPath)
  paths.push(value)
  draft.value.dingtalkPersonRecipientFieldPath = Array.from(new Set(paths))
    .map((path) => `record.${path}`)
    .join(', ')
}

function removeDingTalkPersonRecipientField(path: string) {
  draft.value.dingtalkPersonRecipientFieldPath = parseRecipientFieldPathsText(draft.value.dingtalkPersonRecipientFieldPath)
    .filter((entry) => entry !== path)
    .map((entry) => `record.${entry}`)
    .join(', ')
}

function appendDingTalkPersonMemberGroupRecipientField(selected: string) {
  const value = selected.trim()
  if (!value) return
  const paths = parseRecipientFieldPathsText(draft.value.dingtalkPersonMemberGroupRecipientFieldPath)
  paths.push(value)
  draft.value.dingtalkPersonMemberGroupRecipientFieldPath = Array.from(new Set(paths))
    .map((path) => `record.${path}`)
    .join(', ')
}

function removeDingTalkPersonMemberGroupRecipientField(path: string) {
  draft.value.dingtalkPersonMemberGroupRecipientFieldPath = parseRecipientFieldPathsText(draft.value.dingtalkPersonMemberGroupRecipientFieldPath)
    .filter((entry) => entry !== path)
    .map((entry) => `record.${entry}`)
    .join(', ')
}

function templateSyntaxWarnings(value: string) {
  return listDingTalkTemplateSyntaxWarnings(value, isZh.value)
}

onBeforeUnmount(() => {
  if (copiedPreviewResetTimer) window.clearTimeout(copiedPreviewResetTimer)
})

function applyGroupPreset(preset: DingTalkNotificationPreset) {
  const next = applyDingTalkNotificationPreset(
    {
      titleTemplate: draft.value.dingtalkTitleTemplate,
      bodyTemplate: draft.value.dingtalkBodyTemplate,
      publicFormViewId: draft.value.publicFormViewId,
      internalViewId: draft.value.internalViewId,
    },
    preset,
    props.views ?? [],
    isZh.value,
  )
  draft.value.dingtalkTitleTemplate = next.titleTemplate ?? ''
  draft.value.dingtalkBodyTemplate = next.bodyTemplate ?? ''
  draft.value.publicFormViewId = next.publicFormViewId ?? ''
  draft.value.internalViewId = next.internalViewId ?? ''
}

function applyPersonPreset(preset: DingTalkNotificationPreset) {
  const next = applyDingTalkNotificationPreset(
    {
      titleTemplate: draft.value.dingtalkPersonTitleTemplate,
      bodyTemplate: draft.value.dingtalkPersonBodyTemplate,
      publicFormViewId: draft.value.dingtalkPersonPublicFormViewId,
      internalViewId: draft.value.dingtalkPersonInternalViewId,
    },
    preset,
    props.views ?? [],
    isZh.value,
  )
  draft.value.dingtalkPersonTitleTemplate = next.titleTemplate ?? ''
  draft.value.dingtalkPersonBodyTemplate = next.bodyTemplate ?? ''
  draft.value.dingtalkPersonPublicFormViewId = next.publicFormViewId ?? ''
  draft.value.dingtalkPersonInternalViewId = next.internalViewId ?? ''
}

function appendGroupTemplateToken(field: 'title' | 'body', token: string) {
  if (field === 'title') {
    draft.value.dingtalkTitleTemplate = appendTemplateToken(draft.value.dingtalkTitleTemplate, token)
    return
  }
  draft.value.dingtalkBodyTemplate = appendTemplateToken(draft.value.dingtalkBodyTemplate, token, true)
}

function appendPersonTemplateToken(field: 'title' | 'body', token: string) {
  if (field === 'title') {
    draft.value.dingtalkPersonTitleTemplate = appendTemplateToken(draft.value.dingtalkPersonTitleTemplate, token)
    return
  }
  draft.value.dingtalkPersonBodyTemplate = appendTemplateToken(draft.value.dingtalkPersonBodyTemplate, token, true)
}

// --- Rule editor + log viewer state ---
const showRuleEditor = ref(false)
const editingRule = ref<AutomationRule | null>(null)
// The editor drawer covers this panel's own error line, so a refused save is handed to the editor to show.
const ruleEditorSaveError = ref<string | null>(null)
// Which opening of the editor is on screen; 0 when none is. A save that ends after its editor was left must not touch the next one.
const ruleEditorOpening = ref(0)
let ruleEditorOpenings = 0
// The saves still on their way: the opening each came from, and its rule (null: a new one).
const ruleEditorSaves = ref<Array<{ opening: number; ruleId: string | null }>>([])
onBeforeUnmount(() => { ruleEditorOpening.value = 0 })

/** Its editor would start from the version before that save, and saving again would undo the change. */
function isRuleBeingSaved(ruleId: string): boolean {
  return ruleEditorSaves.value.some((save) => save.ruleId === ruleId)
}
const showLogViewer = ref(false)
const logViewerRuleId = ref('')
const showGroupDeliveryViewer = ref(false)
const groupDeliveryViewerRuleId = ref('')
const showPersonDeliveryViewer = ref(false)
const personDeliveryViewerRuleId = ref('')
const personDeliveryViewerInitialFilter = ref('')
const ruleStats = ref<Record<string, AutomationStats>>({})
// G-B2-23: most-recent-first execution page (0 or 1 entries) per rule, feeding the card's
// "last run" chip. Absent key = not fetched yet (component v-ifs the chip away); a rule
// whose fetch failed is simply omitted this round rather than recorded as an error state,
// same "skip on failure" semantics `ruleStats` already had (a stale/missing chip is an
// honest degrade — see `loadRuleLastRuns` below — not a rendering error for the whole list).
const ruleLastRun = ref<Record<string, AutomationExecution[]>>({})
const ruleTestRunStates = ref<Record<string, AutomationTestRunState>>({})
const activeRuleTestRunState = computed(() => {
  const ruleId = editingRule.value?.id
  return ruleId ? ruleTestRunStates.value[ruleId] : undefined
})

function openRuleEditor(rule?: AutomationRule) {
  editingRule.value = rule ?? null
  editingRuleId.value = rule?.id ?? null
  ruleEditorSeed.value = null
  ruleEditorSaveError.value = null
  ruleEditorOpening.value = ++ruleEditorOpenings
  showRuleEditor.value = true
  showForm.value = false
}

function closeRuleEditor() {
  showRuleEditor.value = false
  ruleEditorOpening.value = 0
  // The refusal was about the draft that is now gone; the list behind it has nothing wrong.
  if (ruleEditorSaveError.value !== null) error.value = null
  ruleEditorSeed.value = null
}

// Integration assistant 1d (register R-99 ③): rule templates. A template opens the advanced editor on a NEW
// rule whose draft the editor builds from the seed (its own draftFromRule) — nothing is saved until the author
// saves through the editor's normal save gate. Open only while every feature that template names is on.
const featureFlags = useFeatureFlags()
const showTemplates = ref(false)
// An organization-wide learning rule never becomes a sheet rule or inherits sheet permissions.
const trainingTemplate = inject(trainingTemplateKey, null)
const hasLearning = computed(() => trainingTemplate !== null && featureFlags.hasFeature('elearning'))
const showTraining = ref(false)
watch([showTemplates, showRuleEditor, showForm, hasLearning, () => props.visible, () => props.sheetId], () => {
  showTraining.value = false
})
const ruleEditorSeed = ref<AutomationRuleTemplateSeed | null>(null)
const templateOffers = computed<AutomationRuleTemplateOffer[]>(() => automationRuleTemplateOffers(
  (feature) => featureFlags.hasFeature(feature),
))

function openRuleEditorFromTemplate(offer: AutomationRuleTemplateOffer) {
  // Re-checked here as well as by the disabled button: a locked template never reaches the editor.
  // Open only when every required feature is on — the same rule as automationRuleTemplateOffers.
  if (!offer.open || !offer.template.requiredFeatures.every((feature) => featureFlags.hasFeature(feature))) return
  editingRule.value = null
  editingRuleId.value = null
  ruleEditorSeed.value = buildAutomationTemplateSeed(offer.template, isZh.value)
  ruleEditorSaveError.value = null
  ruleEditorOpening.value = ++ruleEditorOpenings
  showTemplates.value = false
  showForm.value = false
  showRuleEditor.value = true
}

function openLogViewer(rule: AutomationRule) {
  logViewerRuleId.value = rule.id
  showLogViewer.value = true
}

const logViewerRule = computed(() => rules.value.find((rule) => rule.id === logViewerRuleId.value) ?? null)

// Integration assistant stage 1a (register R-99 ③): read-only flow view of one rule.
const showFlowView = ref(false)
const flowViewRule = ref<AutomationRule | null>(null)

function openFlowView(rule: AutomationRule) {
  flowViewRule.value = rule
  showFlowView.value = true
}

function openGroupDeliveryViewer(rule: AutomationRule) {
  groupDeliveryViewerRuleId.value = rule.id
  showGroupDeliveryViewer.value = true
}

function openPersonDeliveryViewer(rule: AutomationRule) {
  personDeliveryViewerRuleId.value = rule.id
  personDeliveryViewerInitialFilter.value = ''
  showPersonDeliveryViewer.value = true
}

// 客户反馈 2026-10-21 item 1 (review round 1): a run log row that skipped DingTalk recipients names nobody; its
// link opens this rule's person delivery records on 跳过（未绑定） (the log closes so the two overlays don't stack).
function openPersonDeliveryViewerFromLog(ruleId: string) {
  if (!ruleId) return
  showLogViewer.value = false
  personDeliveryViewerRuleId.value = ruleId
  personDeliveryViewerInitialFilter.value = 'skipped'
  showPersonDeliveryViewer.value = true
}

async function onRuleEditorSave(payload: Partial<AutomationRule>, meta?: { dingtalkRecipientNotice?: string }) {
  const opening = ruleEditorOpening.value
  if (ruleEditorSaves.value.some((save) => save.opening === opening)) return
  ruleEditorSaves.value.push({ opening, ruleId: editingRule.value?.id ?? null })
  ruleEditorSaveError.value = null
  try {
    if (editingRule.value?.id) {
      await updateRule(props.sheetId, editingRule.value.id, payload, editingRule.value.updatedAt)
    } else {
      await createRule(props.sheetId, payload as Omit<AutomationRule, 'id' | 'sheetId' | 'enabled' | 'createdAt' | 'updatedAt' | 'createdBy'>)
    }
    // Review round 2: 「已保存。…」 only once the save really succeeded (a 400 / 503 leaves the editor open, silent).
    if (meta?.dingtalkRecipientNotice) {
      ElMessage({ type: 'warning', message: meta.dingtalkRecipientNotice, duration: 8000, showClose: true })
    }
    if (ruleEditorOpening.value === opening) {
      showRuleEditor.value = false
      ruleEditorOpening.value = 0
      editingRule.value = null
      ruleEditorSeed.value = null
    }
    emit('updated')
  } catch {
    // error ref is set by composable (readable copy for a refused webhook target included)
    if (ruleEditorOpening.value === opening) ruleEditorSaveError.value = error.value
    // The editor was left. The panel's error line names no rule, and another rule's editor may cover it.
    else ElMessage({ type: 'error', message: automationLeftSaveFailedMessage(payload.name, error.value, isZh.value), duration: 8000, showClose: true })
  } finally {
    ruleEditorSaves.value = ruleEditorSaves.value.filter((save) => save.opening !== opening)
  }
}

async function onTestRule(ruleId: string) {
  if (!props.client) return
  setRuleTestRunState(ruleId, pendingTestRun(ruleId))
  try {
    const execution = await props.client.testAutomationRule(props.sheetId, ruleId)
    setRuleTestRunState(ruleId, describeTestRunExecution(execution))
    await refreshRuleCardData(ruleId)
  } catch (err: unknown) {
    setRuleTestRunState(ruleId, {
      status: 'failed',
      message: describeTestRunRequestError(err),
    })
  }
}

/**
 * #5817 follow-up: every `error.code` the test-run route (`POST .../automations/:ruleId/test`,
 * packages/core-backend/src/routes/automation.ts) and `AutomationService.testRun()` can answer with,
 * mapped to localized copy. The server's messages are fixed English sentences (SHEET_DELETED even names
 * a restore API with a literal `{sheetId}`), so a known code never shows them. This button only sends
 * simulate today; the real-fire codes are mapped too because the route answers them to any caller.
 * Kept equal to the server's codes by
 * packages/core-backend/tests/unit/automation-test-run-error-codes-web-parity.test.ts.
 */
const TEST_RUN_ERROR_LABELS: Record<string, AutomationLabelKey> = {
  FORBIDDEN: 'manager.testRunError.forbidden',
  UNAUTHENTICATED: 'manager.testRunError.unauthenticated',
  SHEET_DELETED: 'manager.testRunError.sheetDeleted',
  // The sheet-liveness 404 and the sample-record 404 share this code.
  NOT_FOUND: 'manager.testRunError.notFound',
  TEST_RUN_RULE_NOT_FOUND: 'manager.testRunError.ruleNotFound',
  DB_NOT_READY: 'manager.testRunError.serviceUnavailable',
  PERMISSION_CHECK_FAILED: 'manager.testRunError.permissionCheckFailed',
  INVALID_TEST_RUN_MODE: 'manager.testRunError.invalidMode',
  CONFIRM_SIDE_EFFECTS_REQUIRED: 'manager.testRunError.confirmSideEffectsRequired',
  TEST_RUN_SAMPLE_RECORD_REQUIRED: 'manager.testRunError.sampleRecordRequired',
  INVALID_TEST_RUN_RECORD_ID: 'manager.testRunError.invalidRecordId',
  SAMPLE_RECORD_READ_FAILED: 'manager.testRunError.sampleRecordReadFailed',
  INVALID_SAMPLE_RECORD_DATA: 'manager.testRunError.sampleRecordDataInvalid',
  INVALID_TEST_RUN_OPERATION_ID: 'manager.testRunError.invalidOperationId',
  TEST_RUN_ACTION_UNSUPPORTED: 'manager.testRunError.actionUnsupported',
  TEST_RUN_CLASS_A_PROTECTION_DISABLED: 'manager.testRunError.recordWriteProtectionDisabled',
  TEST_RUN_CLASS_B_PROTECTION_DISABLED: 'manager.testRunError.outboundProtectionDisabled',
  TEST_RUN_FAILED: 'manager.testRunError.failed',
}

/**
 * Statuses a gateway / proxy answers when the backend is down or slow. Without a code (an nginx HTML page,
 * an empty body) such a failure means the service is unavailable, not an unknown refusal.
 */
const TEST_RUN_GATEWAY_UNAVAILABLE_STATUSES: ReadonlySet<unknown> = new Set([502, 503, 504])

/**
 * An API refusal (the client's MultitableApiError) shows the label of its code; with no code, a 502/503/504
 * shows the service-unavailable label; anything else (an unknown code, or no code on another status)
 * shows the generic label — never the server's message and never the code. Anything else (a network
 * failure, a non-API error) keeps showing its own message behind the localized prefix, as before.
 */
function describeTestRunRequestError(err: unknown): string {
  if (err instanceof Error && err.name === 'MultitableApiError') {
    const { code, status } = err as { code?: unknown; status?: unknown }
    const key = typeof code === 'string' && Object.prototype.hasOwnProperty.call(TEST_RUN_ERROR_LABELS, code)
      ? TEST_RUN_ERROR_LABELS[code]
      : undefined
    if (key) return automationTestRunRequestFailed(l(key), isZh.value)
    const hasCode = typeof code === 'string' && code.trim() !== ''
    if (!hasCode && TEST_RUN_GATEWAY_UNAVAILABLE_STATUSES.has(status)) {
      return automationTestRunRequestFailed(l('manager.testRunError.serviceUnavailable'), isZh.value)
    }
    return l('manager.testRunError.generic')
  }
  return automationTestRunRequestFailed(readErrorMessage(err), isZh.value)
}

function setRuleTestRunState(ruleId: string, state: AutomationTestRunState) {
  ruleTestRunStates.value = { ...ruleTestRunStates.value, [ruleId]: state }
}

function readErrorMessage(err: unknown): string {
  return err instanceof Error && err.message.trim() ? err.message : ''
}

function pendingTestRun(ruleId: string): AutomationTestRunState {
  const rule = rules.value.find((item) => item.id === ruleId)
  const approval = rule && hasMergedApproval(rule)
  if (rule && (approval || hasMergedMessages(rule))) {
    return {
      status: 'running', simulatedMerge: true,
      message: `${l('manager.testRunning')}${isZh.value ? '' : ' '}${l(approval ? 'mergeApproval.simulated' : 'mergeRows.simulated')}`,
    }
  }
  const dingTalk = rule && ruleActions(rule).some(({ type }) => isDingTalkActionType(type))
  return { status: 'running', message: l(dingTalk ? 'manager.testRunningDingTalkWarning' : 'manager.testRunning') }
}

function isDingTalkActionType(actionType: AutomationActionType): boolean {
  return actionType === 'send_dingtalk_group_message' || actionType === 'send_dingtalk_person_message'
}

/** By what the run did, not by what the rule holds: a branch that was not taken simulated nothing. */
function simulatedReads(execution: AutomationExecution): boolean {
  const ran = (step: unknown) => {
    const { actionType, status } = (step ?? {}) as { actionType?: unknown; status?: unknown }
    return status === 'success' && (actionType === CALL_CONNECTION_ACTION_TYPE || actionType === TRANSFORM_RECORDS_ACTION_TYPE)
  }
  return (execution.steps ?? []).some((step) => {
    const nested = step.actionType === 'condition_branch' ? (step.output as { branchSteps?: unknown } | null | undefined)?.branchSteps : null
    return ran(step) || (Array.isArray(nested) && nested.some(ran))
  })
}

function describeTestRunExecution(execution: AutomationExecution): AutomationTestRunState {
  const failedStep = execution.steps?.find((step) => step.status === 'failed')
  const durationMs = typeof execution.duration === 'number' ? execution.duration : undefined
  const duration = typeof durationMs === 'number' ? ` (${Math.round(durationMs)} ms)` : ''
  if (execution.status === 'failed' || failedStep) {
    const raw = execution.error || failedStep?.error || ''
    // The branch asks for the result of a read, and a test run reads nothing: that says nothing about the rule.
    if (raw === 'not_started(input_unresolved)' && failedStep?.actionType === 'condition_branch' && simulatedReads(execution)) {
      return { status: 'warning', message: l('manager.testRunBranchNeedsRead') }
    }
    return {
      status: 'failed',
      message: automationTestRunFailed(mergeRefusalText(failedStep?.error, isZh.value) ?? mergeRefusalText(raw, isZh.value)
        ?? callConnectionErrorText(raw, isZh.value) ?? raw, isZh.value),
    }
  }
  // 客户反馈 2026-10-21 (a): a DingTalk person message that skipped recipients is never reported as a plain
  // success (or a bare "skipped") — say how many received it and why the rest did not. Counts only.
  for (const step of execution.steps ?? []) {
    if (step.actionType !== 'send_dingtalk_person_message') continue
    const outcome = readDingTalkRecipientOutcome(step.output)
    if (!outcome) continue
    return {
      status: 'warning',
      message: automationTestRunDingTalkOutcome(
        duration,
        automationDingTalkRecipientOutcomeText(outcome, isZh.value),
        isZh.value,
      ),
    }
  }
  if (execution.status === 'skipped') {
    return {
      status: 'skipped',
      message: automationTestRunSkipped(duration, isZh.value),
    }
  }
  // A simulated person message resolved no recipients at all (the dry run reads no data), so its
  // success says nothing about delivery — state that instead of letting it read as a delivery check.
  const simulatedPersonMessage = (execution.steps ?? []).some(
    (step) => step.actionType === 'send_dingtalk_person_message' && step.simulated === true,
  )
  const mergedStep = execution.steps?.find((step) => step.simulated === true && isSimulatedMerge(step.output))
  const messages = [automationTestRunSucceeded(duration, isZh.value, simulatedReads(execution))]
  if (mergedStep) messages.push(l(mergedStep.actionType === 'start_approval' ? 'mergeApproval.simulated' : 'mergeRows.simulated'))
  if (simulatedPersonMessage) messages.push(l('manager.testRunDingTalkSimulatedNote'))
  return { status: 'success', simulatedMerge: !!mergedStep, message: messages.join(isZh.value ? '' : ' ') }
}

// G-B2-23: stats used to load one rule at a time (`for (const rule of rules.value) await
// loadRuleStatsForRule(rule.id)`), paying every rule's request round-trip serially — N
// rules meant N sequential network waits before the last card's stats appeared. Fetching
// concurrently and folding the results into `ruleStats` in a single assignment (via
// `loadRuleEntriesConcurrently` / `mergeRuleEntries`, see automation-rule-concurrent-merge.ts
// for why the merge must happen in one pass) removes that serial tax without reintroducing
// the "N separate `ruleStats.value = {...ruleStats.value, [id]: st}` writes" shape that
// function is built to avoid. A rule whose stats fetch fails is simply left out of this
// round's merge — matches the previous per-rule try/catch's "skip on failure" behavior.
async function loadRuleStats() {
  if (!props.client) return
  const client = props.client
  const sheetId = props.sheetId
  ruleStats.value = await loadRuleEntriesConcurrently(
    ruleStats.value,
    rules.value.map((rule) => rule.id),
    (ruleId) => client.getAutomationStats(sheetId, ruleId),
  )
}

// G-B2-23: "last run" chip data — same concurrent-fetch-then-one-shot-merge shape as
// `loadRuleStats` above, requesting just the newest execution per rule
// (`getAutomationLogs(sheetId, ruleId, 1)`, newest-first per the backend contract) rather
// than the full log page the log viewer needs.
async function loadRuleLastRuns() {
  if (!props.client) return
  const client = props.client
  const sheetId = props.sheetId
  ruleLastRun.value = await loadRuleEntriesConcurrently(
    ruleLastRun.value,
    rules.value.map((rule) => rule.id),
    (ruleId) => client.getAutomationLogs(sheetId, ruleId, 1),
  )
}

function ruleLastRunChipFor(ruleId: string): AutomationLastRunChip {
  return automationLastRunChip(ruleLastRun.value[ruleId] ?? [], new Date(), isZh.value)
}

/**
 * Refresh a single rule's stats + last-run chip after a manual test run creates a fresh
 * execution for it. Each fetch is independently merged with `mergeRuleEntries` (a plain
 * one-entry batch) and independently swallowed on failure, so a stats-fetch failure can't
 * suppress the last-run chip update or vice versa — same "one bad fetch doesn't blank
 * data we already have" rule the concurrent multi-rule loaders follow.
 */
async function refreshRuleCardData(ruleId: string) {
  if (!props.client) return
  const client = props.client
  const sheetId = props.sheetId
  try {
    const st = await client.getAutomationStats(sheetId, ruleId)
    ruleStats.value = mergeRuleEntries(ruleStats.value, [[ruleId, st]])
  } catch {
    // skip — leave whatever stats we already had for this rule in place
  }
  try {
    const executions = await client.getAutomationLogs(sheetId, ruleId, 1)
    ruleLastRun.value = mergeRuleEntries(ruleLastRun.value, [[ruleId, executions]])
  } catch {
    // skip — leave whatever last-run chip we already had for this rule in place
  }
}

const canSave = computed(() => {
  if (!draft.value.name.trim()) return false
  if (draft.value.triggerType === 'field.changed' && !draft.value.triggerFieldId) return false
  // F9: recipients are REQUIRED here. Without them the saved rule is guaranteed to fail at run time
  // (AUTOMATION_NO_RECIPIENTS_ERROR) — blocking the save is the same call the button route makes
  // (NO_RECIPIENTS), not a silent fallback to the rule's creator.
  if (draft.value.actionType === 'send_notification'
    && (!parseUserIdsText(draft.value.notifyUserIds).length || !draft.value.notifyMessage.trim())) return false
  if (draft.value.actionType === 'update_record' && (!draft.value.targetFieldId || !draft.value.targetValue.trim())) return false
  if (draft.value.actionType === 'send_dingtalk_group_message') {
    const destinationFieldPaths = parseRecipientFieldPathsText(draft.value.dingtalkDestinationFieldPath)
    if (!draft.value.dingtalkDestinationIds.length && !destinationFieldPaths.length) return false
    if (!draft.value.dingtalkTitleTemplate.trim()) return false
    if (!draft.value.dingtalkBodyTemplate.trim()) return false
    if (publicFormLinkBlockingErrors(draft.value.publicFormViewId).length) return false
    if (internalViewLinkBlockingErrors(draft.value.internalViewId).length) return false
  }
  if (draft.value.actionType === 'send_dingtalk_person_message') {
    const userIds = parseUserIdsText(draft.value.dingtalkPersonUserIds)
    const memberGroupIds = parseMemberGroupIdsText(draft.value.dingtalkPersonMemberGroupIds)
    const recipientFieldPaths = parseRecipientFieldPathsText(draft.value.dingtalkPersonRecipientFieldPath)
    const memberGroupRecipientFieldPaths = parseRecipientFieldPathsText(draft.value.dingtalkPersonMemberGroupRecipientFieldPath)
    if (
      !userIds.length
      && !memberGroupIds.length
      && !recipientFieldPaths.length
      && !memberGroupRecipientFieldPaths.length
    ) return false
    if (!draft.value.dingtalkPersonTitleTemplate.trim()) return false
    if (!draft.value.dingtalkPersonBodyTemplate.trim()) return false
    if (publicFormLinkBlockingErrors(draft.value.dingtalkPersonPublicFormViewId).length) return false
    if (internalViewLinkBlockingErrors(draft.value.dingtalkPersonInternalViewId).length) return false
  }
  return true
})

// G-B2-26: recipe cards in the empty state. `automationRecipes` feeds the v-for; `applyRecipe`
// mirrors openCreateForm's reset but overlays the recipe's trigger/action onto the fresh draft, so
// the quick form opens pre-filled. The recipe only sets triggerType/actionType — every other field
// keeps its emptyDraft default, so the result is a complete, form-renderable draft.
const automationRecipes = AUTOMATION_RECIPES
function applyRecipe(recipe: AutomationRecipe) {
  editingRuleId.value = null
  draft.value = applyRecipeToDraft(emptyDraft(), recipe)
  dingtalkPersonUserSearch.value = ''
  dingtalkPersonUserSuggestions.value = []
  dingtalkPersonUserSearchError.value = ''
  resetNotifyRecipientPicker()
  showForm.value = true
}

function openCreateForm() {
  editingRuleId.value = null
  draft.value = emptyDraft()
  dingtalkPersonUserSearch.value = ''
  dingtalkPersonUserSuggestions.value = []
  dingtalkPersonUserSearchError.value = ''
  dingtalkPersonRecipientStatus.reset()
  resetNotifyRecipientPicker()
  showForm.value = true
}

// NOTE: currently unreferenced — the card's edit button opens the ADVANCED editor (openRuleEditor,
// see the template). Kept in sync with DraftState (and with F9's canonical action types) so the quick
// form stays coherent if it is ever wired back to a card.
function openEditForm(rule: AutomationRule) {
  // The quick form rebuilds a single action and cannot preserve batch settings.
  if (hasMergedMessages(rule) || hasMergedApproval(rule)) return openRuleEditor(rule)
  editingRuleId.value = rule.id
  quickRuleUpdatedAt = rule.updatedAt
  const legacyFolded: AutomationActionType = rule.actionType === 'notify'
    ? 'send_notification'
    : rule.actionType === 'update_field'
      ? 'update_record'
      : rule.actionType
  const updatedFields = rule.actionConfig?.fields && typeof rule.actionConfig.fields === 'object' && !Array.isArray(rule.actionConfig.fields)
    ? Object.entries(rule.actionConfig.fields as Record<string, unknown>)
    : []
  draft.value = {
    name: rule.name,
    triggerType: rule.triggerType,
    triggerFieldId: (rule.triggerConfig?.fieldId as string) ?? '',
    actionType: legacyFolded,
    notifyUserIds: Array.isArray(rule.actionConfig?.userIds) ? (rule.actionConfig?.userIds as string[]).join(', ') : '',
    notifyMessage: (rule.actionConfig?.message as string) ?? '',
    targetFieldId: (rule.actionConfig?.fieldId as string) ?? (updatedFields.length === 1 ? updatedFields[0][0] : ''),
    targetValue: rule.actionConfig?.value !== undefined
      ? String(rule.actionConfig?.value ?? '')
      : updatedFields.length === 1 ? String(updatedFields[0][1] ?? '') : '',
    dingtalkDestinationIds: parseGroupDestinationIds(rule.actionConfig?.destinationIds ?? rule.actionConfig?.destinationId),
    dingtalkDestinationPickerId: '',
    dingtalkDestinationFieldPath: Array.isArray(rule.actionConfig?.destinationIdFieldPaths)
      ? (rule.actionConfig?.destinationIdFieldPaths as string[]).join(', ')
      : (rule.actionConfig?.destinationIdFieldPath as string) ?? '',
    dingtalkTitleTemplate: (rule.actionConfig?.titleTemplate as string) ?? '',
    dingtalkBodyTemplate: (rule.actionConfig?.bodyTemplate as string) ?? '',
    publicFormViewId: (rule.actionConfig?.publicFormViewId as string) ?? '',
    internalViewId: (rule.actionConfig?.internalViewId as string) ?? '',
    dingtalkPersonUserIds: Array.isArray(rule.actionConfig?.userIds) ? rule.actionConfig?.userIds.join(', ') : '',
    dingtalkPersonMemberGroupIds: Array.isArray(rule.actionConfig?.memberGroupIds) ? rule.actionConfig?.memberGroupIds.join(', ') : '',
    dingtalkPersonRecipientFieldPath: Array.isArray(rule.actionConfig?.userIdFieldPaths)
      ? (rule.actionConfig?.userIdFieldPaths as string[]).join(', ')
      : (rule.actionConfig?.userIdFieldPath as string) ?? '',
    dingtalkPersonMemberGroupRecipientFieldPath: Array.isArray(rule.actionConfig?.memberGroupIdFieldPaths)
      ? (rule.actionConfig?.memberGroupIdFieldPaths as string[]).join(', ')
      : (rule.actionConfig?.memberGroupIdFieldPath as string) ?? '',
    dingtalkPersonTitleTemplate: (rule.actionConfig?.titleTemplate as string) ?? '',
    dingtalkPersonBodyTemplate: (rule.actionConfig?.bodyTemplate as string) ?? '',
    dingtalkPersonPublicFormViewId: (rule.actionConfig?.publicFormViewId as string) ?? '',
    dingtalkPersonInternalViewId: (rule.actionConfig?.internalViewId as string) ?? '',
  }
  dingtalkPersonUserSearch.value = ''
  dingtalkPersonUserSuggestions.value = []
  dingtalkPersonUserSearchError.value = ''
  dingtalkPersonRecipientStatus.reset()
  void dingtalkPersonRecipientStatus.check(parseUserIdsText(draft.value.dingtalkPersonUserIds))
  void resolveNotifyRecipientIds(parseUserIdsText(draft.value.dingtalkPersonUserIds))
  resetNotifyRecipientPicker()
  void resolveNotifyRecipientIds(parseUserIdsText(draft.value.notifyUserIds))
  showForm.value = true
}

function cancelForm() {
  showForm.value = false
  editingRuleId.value = null
  draft.value = emptyDraft()
  dingtalkPersonUserSearch.value = ''
  dingtalkPersonUserSuggestions.value = []
  dingtalkPersonUserSearchError.value = ''
  resetNotifyRecipientPicker()
}

function buildTriggerConfig(): Record<string, unknown> {
  if (draft.value.triggerType === 'field.changed') {
    return { fieldId: draft.value.triggerFieldId }
  }
  return {}
}

function buildActionConfig(): Record<string, unknown> {
  // F9: the shapes below are the executor's real config shapes (SendNotificationConfig /
  // UpdateRecordConfig) and are byte-identical to what the advanced editor emits, so a rule authored
  // in either editor renders and runs the same in both.
  if (draft.value.actionType === 'send_notification') {
    return { userIds: parseUserIdsText(draft.value.notifyUserIds), message: draft.value.notifyMessage.trim() }
  }
  if (draft.value.actionType === 'update_record') {
    return { fields: { [draft.value.targetFieldId]: draft.value.targetValue } }
  }
  if (draft.value.actionType === 'send_dingtalk_group_message') {
    const destinationIds = Array.from(new Set(draft.value.dingtalkDestinationIds.map((id) => id.trim()).filter(Boolean)))
    const destinationIdFieldPaths = parseRecipientFieldPathsText(draft.value.dingtalkDestinationFieldPath)
      .map((path) => `record.${path}`)
    return {
      destinationId: destinationIds[0] || undefined,
      destinationIds: destinationIds.length ? destinationIds : undefined,
      destinationIdFieldPath: destinationIdFieldPaths[0] || undefined,
      destinationIdFieldPaths: destinationIdFieldPaths.length ? destinationIdFieldPaths : undefined,
      titleTemplate: draft.value.dingtalkTitleTemplate,
      bodyTemplate: draft.value.dingtalkBodyTemplate,
      publicFormViewId: draft.value.publicFormViewId || undefined,
      internalViewId: draft.value.internalViewId || undefined,
    }
  }
  if (draft.value.actionType === 'send_dingtalk_person_message') {
    const memberGroupIds = draft.value.dingtalkPersonMemberGroupIds
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean)
    const userIdFieldPaths = parseRecipientFieldPathsText(draft.value.dingtalkPersonRecipientFieldPath)
      .map((path) => `record.${path}`)
    const memberGroupIdFieldPaths = parseRecipientFieldPathsText(draft.value.dingtalkPersonMemberGroupRecipientFieldPath)
      .map((path) => `record.${path}`)
    return {
      userIds: draft.value.dingtalkPersonUserIds
        .split(/[\n,]+/)
        .map((entry) => entry.trim())
        .filter(Boolean),
      memberGroupIds: memberGroupIds.length ? memberGroupIds : undefined,
      userIdFieldPath: userIdFieldPaths[0] || undefined,
      userIdFieldPaths: userIdFieldPaths.length ? userIdFieldPaths : undefined,
      memberGroupIdFieldPath: memberGroupIdFieldPaths[0] || undefined,
      memberGroupIdFieldPaths: memberGroupIdFieldPaths.length ? memberGroupIdFieldPaths : undefined,
      titleTemplate: draft.value.dingtalkPersonTitleTemplate,
      bodyTemplate: draft.value.dingtalkPersonBodyTemplate,
      publicFormViewId: draft.value.dingtalkPersonPublicFormViewId || undefined,
      internalViewId: draft.value.dingtalkPersonInternalViewId || undefined,
    }
  }
  return {}
}

async function onSave() {
  if (!canSave.value) return
  const payload = {
    name: draft.value.name.trim(),
    triggerType: draft.value.triggerType,
    triggerConfig: buildTriggerConfig(),
    actionType: draft.value.actionType,
    actionConfig: buildActionConfig(),
  }
  // Review round 1 F7: never blocks the save; says so when recipients are unchecked or unreachable.
  const dingtalkNotice = draft.value.actionType === 'send_dingtalk_person_message'
    ? automationDingTalkSaveNotice(selectedDingTalkPersonCounts.value, isZh.value)
    : ''
  try {
    if (editingRuleId.value) {
      await updateRule(props.sheetId, editingRuleId.value, payload, quickRuleUpdatedAt)
    } else {
      await createRule(props.sheetId, payload)
    }
    if (dingtalkNotice) ElMessage({ type: 'warning', message: dingtalkNotice, duration: 8000, showClose: true })
    cancelForm()
    emit('updated')
  } catch {
    // error ref is set by composable
  }
}

// #6155: bumped after a failed toggle so every rule's checkbox is re-created from `rule.enabled` (which the
// composable has just re-read from the server). A click flips the native input before the request; when the
// request fails the model value does not change, so nothing else would flip the input back.
const toggleRenderEpoch = ref(0)

// The rules whose switch is on its way, with what it will be. Switching one is a save too: an editor opened meanwhile
// would have the version before it. #6155: to a rule being switched on, the notice below already applies.
const switchingRules = ref(new Map<string, boolean>())

/**
 * #6155: a NON-blocking notice for a rule that is on (or being switched on) while its trigger is record.deleted
 * and an update/delete/lock action of it is aimed at the trigger record — such an action changes no table record
 * (a delete step ends as skipped, an update / lock step as success; other actions still run). The shape decision is the
 * editor's own save-block detector (automationSaveBlockReasons.ts), applied to the rule as listed.
 */
function showsDeletedTriggerSkipNotice(rule: AutomationRule): boolean {
  if (!rule.enabled && !switchingRules.value.get(rule.id)) return false
  return storedRuleHasDeletedTriggerSelfMutation(rule)
}

async function onToggle(rule: AutomationRule) {
  const enabling = !rule.enabled
  switchingRules.value.set(rule.id, enabling)
  try {
    await toggleRule(props.sheetId, rule.id, enabling)
    emit('updated')
  } catch {
    // error ref is set by composable (the server's sentence); the rules were re-read from the server there
    toggleRenderEpoch.value += 1
  } finally {
    switchingRules.value.delete(rule.id)
  }
}

// UF-8: ElMessageBox.confirm replaces window.confirm (design-lock §3.6).
async function confirmDeleteRule(rule: AutomationRule): Promise<boolean> {
  try {
    await ElMessageBox.confirm(
      automationDeleteRuleConfirmMessage(rule.name, ruleStats.value[rule.id], isZh.value),
      automationLabel('manager.deleteConfirmTitle', isZh.value),
      { type: 'warning', confirmButtonText: automationLabel('manager.delete', isZh.value), cancelButtonText: automationLabel('editor.cancel', isZh.value) },
    )
    return true
  } catch {
    return false
  }
}

async function onDelete(rule: AutomationRule) {
  // B1-06: irreversible + takes the rule's execution-history entry point with it — confirm first,
  // with cumulative run counts as blast radius when stats are already loaded.
  if (!(await confirmDeleteRule(rule))) return
  try {
    await deleteRule(props.sheetId, rule.id)
    emit('updated')
  } catch {
    // error ref is set by composable
  }
}

function fieldNameById(fieldId: string): string {
  const field = props.fields.find((f) => f.id === fieldId)
  return field?.name ?? fieldId
}

function describeTrigger(rule: AutomationRule): string {
  switch (rule.triggerType) {
    case 'record.created':
      return automationCardTriggerSummary(rule.triggerType, '', isZh.value)
    case 'record.updated':
      return automationCardTriggerSummary(rule.triggerType, '', isZh.value)
    case 'field.changed': {
      const fid = rule.triggerConfig?.fieldId as string | undefined
      return automationCardTriggerSummary(rule.triggerType, fid ? fieldNameById(fid) : '', isZh.value)
    }
    // T1-2/T1-3: editor-exposed triggers get their localized type label in the card summary.
    case 'webhook.received':
    case 'approval.completed':
    case 'approval.task_created':
    case 'integration.run_finished':
    case 'schedule.cron':
    case 'schedule.interval':
      return automationTriggerTypeLabel(rule.triggerType, isZh.value)
    default:
      return String(rule.triggerType)
  }
}

function describeAction(rule: AutomationRule): string {
  return ruleActions(rule).map((action) => describeActionType(action.type, action.config)).join(' + ')
}

function describeActionType(actionType: AutomationActionType, actionConfig: Record<string, unknown>): string {
  if (isMergedApproval(actionType, actionConfig)) return l('mergeApproval.short')
  if (actionConfig?.mergeRows && isMergeMessage(actionType)) {
    return `${automationCardActionSummary(actionType, '', isZh.value)} · ${l('mergeRows.label')}`
  }
  switch (actionType) {
    case 'notify':
    case 'send_notification':
    case 'start_approval':
      return automationCardActionSummary(actionType, '', isZh.value)
    case 'update_field': {
      const fid = actionConfig?.fieldId as string | undefined
      return automationCardActionSummary(actionType, fid ? fieldNameById(fid) : '', isZh.value)
    }
    case 'update_record': {
      // F9: quick-form update_record writes exactly one field — keep naming it on the card (what the
      // legacy update_field card showed). Multi-field configs fall back to the plain action label.
      const fields = actionConfig?.fields && typeof actionConfig.fields === 'object' && !Array.isArray(actionConfig.fields)
        ? Object.keys(actionConfig.fields as Record<string, unknown>)
        : []
      return automationCardActionSummary(actionType, fields.length === 1 ? fieldNameById(fields[0]) : '', isZh.value)
    }
    case 'create_record':
    case 'send_webhook':
    case 'delete_record':
    case 'lock_record':
      return automationCardActionSummary(actionType, '', isZh.value)
    case 'send_dingtalk_group_message':
    case 'send_dingtalk_person_message':
      return `${automationCardActionSummary(actionType, '', isZh.value)}${describeDingTalkActionLinks(actionConfig)}`
    case 'call_connection':
    case 'transform_records':
    case 'condition_branch':
      return automationActionTypeLabel(actionType, isZh.value)
    default:
      return String(actionType)
  }
}

function describeDingTalkActionLinks(actionConfig: Record<string, unknown>): string {
  const publicFormViewId = typeof actionConfig.publicFormViewId === 'string'
    ? actionConfig.publicFormViewId.trim()
    : ''
  const internalViewId = typeof actionConfig.internalViewId === 'string'
    ? actionConfig.internalViewId.trim()
    : ''
  const parts = [
    publicFormViewId ? automationCardLinkSummary('publicForm', viewSummaryName(publicFormViewId, publicFormViewId), isZh.value) : '',
    internalViewId ? automationCardLinkSummary('internalView', viewSummaryName(internalViewId, internalViewId), isZh.value) : '',
  ].filter(Boolean)
  return parts.length ? ` · ${parts.join(' · ')}` : ''
}

function allowedAudienceText(summary: string): string {
  return `${l('manager.allowedAudiencePrefix')}${isZh.value ? '' : ' '}${summary}`
}

function ruleHasActionType(rule: AutomationRule, actionType: AutomationActionType): boolean {
  return rule.actionType === actionType || (rule.actions ?? []).some((action) => action.type === actionType)
}

watch(
  () => props.visible,
  async (v) => {
    if (v && props.sheetId) {
      if (props.client) {
        try {
          dingTalkDestinations.value = await props.client.listDingTalkGroups(props.sheetId)
        } catch {
          dingTalkDestinations.value = []
        }
      }
      await loadRules(props.sheetId)
      cancelForm()
      void loadRuleStats()
      void loadRuleLastRuns()
    }
  },
  { immediate: true },
)
</script>

<style scoped>
/* UF-4: the hand-rolled fixed overlay + panel + header/close chrome is now provided by el-drawer,
   and native control skins (.meta-automation__input/__select/__btn…) by Element Plus. Remaining
   rules are layout + this component's own semantic surfaces, colored via tokens.css only. */
.meta-automation__title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--ms-text-1);
}

.meta-automation__body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.meta-automation__error {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 13px;
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger-dark-2);
}

.meta-automation__recipe-title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 8px;
  color: var(--el-text-color-primary);
}

.meta-automation__recipe-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 8px;
  margin-bottom: 8px;
}

.meta-automation__recipe-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--el-border-color);
  border-radius: 8px;
  background: var(--ms-bg-card);
  cursor: pointer;
  text-align: left;
}

.meta-automation__recipe-card:hover {
  border-color: var(--el-color-primary);
}

.meta-automation__recipe-card-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.meta-automation__recipe-card-desc {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.meta-automation__templates {
  margin-bottom: 10px;
}

.meta-automation__templates-hint {
  margin: 0 0 8px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.meta-automation__recipe-card--locked {
  cursor: not-allowed;
  opacity: 0.75;
}

.meta-automation__recipe-card--locked:hover {
  border-color: var(--el-border-color);
}

.meta-automation__template-badge {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 400;
  border: 1px solid var(--el-border-color);
  border-radius: 999px;
  padding: 0 6px;
  color: var(--el-text-color-secondary);
}

.meta-automation__template-reason {
  font-size: 12px;
  color: var(--ms-color-warning);
}

.meta-automation__recipe-blank {
  border: none;
  background: none;
  padding: 0;
  cursor: pointer;
  font-size: 12px;
  color: var(--el-color-primary);
}

.meta-automation__recipe-empty-note {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.meta-automation__empty {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 13px;
  background: var(--ms-bg-page);
  color: var(--ms-text-3);
}

/* Form */
.meta-automation__form {
  border: 1px solid var(--ms-border-light);
  border-radius: 10px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.meta-automation__form-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--ms-text-1);
  margin-bottom: 4px;
}

.meta-automation__label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ms-text-2);
  margin-top: 4px;
}

.meta-automation__hint {
  font-size: 12px;
  color: var(--ms-text-3);
}

.meta-automation__hint--error {
  color: var(--el-color-danger-dark-2);
}

.meta-automation__hint--warning {
  color: var(--el-color-warning-dark-2);
}

.meta-automation__recipient-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.meta-automation__recipient-list--selected {
  margin-bottom: 4px;
}

.meta-automation__add-row,
.meta-automation__preset-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.meta-automation__preset-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ms-text-2);
}

.meta-automation__preview {
  border: 1px solid var(--el-color-primary-light-8);
  background: var(--el-color-primary-light-9);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--ms-text-2);
}

.meta-automation__preview-title {
  font-weight: 700;
  color: var(--el-color-primary-dark-2);
}

.meta-automation__preview-line {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.meta-automation__preview-body {
  white-space: pre-wrap;
}

.meta-automation__copy-btn {
  flex-shrink: 0;
}

.meta-automation__recipient-option,
.meta-automation__recipient-chip {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  border: 1px solid var(--ms-border);
  border-radius: 8px;
  background: var(--ms-bg-card);
  padding: 8px 10px;
  cursor: pointer;
  color: var(--ms-text-1);
}

.meta-automation__recipient-option span,
.meta-automation__recipient-chip span,
.meta-automation__recipient-chip em {
  font-size: 12px;
  color: var(--ms-text-3);
  font-style: normal;
}

.meta-automation__recipient-chip--unresolved {
  border-color: var(--el-color-danger);
}

.meta-automation__recipient-chip .meta-automation__recipient-badge {
  color: var(--el-color-danger-dark-2);
}

.meta-automation__form-actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

/* Cards */
.meta-automation__card {
  border: 1px solid var(--ms-border-light);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.meta-automation__card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.meta-automation__card-name {
  font-size: 14px;
  color: var(--ms-text-1);
}

.meta-automation__card-desc {
  font-size: 14px;
  color: var(--ms-text-2);
}

.meta-automation__card-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
}

.meta-automation__card-link-item {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.meta-automation__card-link-access {
  border-radius: 999px;
  background: var(--ms-bg-page);
  color: var(--ms-text-2);
  font-size: 12px;
  line-height: 1;
  padding: 5px 8px;
}

.meta-automation__card-link-access--public {
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
}

.meta-automation__card-link-access--dingtalk {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary-dark-2);
}

.meta-automation__card-link-access--dingtalk_granted {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.meta-automation__card-link-access--unavailable {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger-dark-2);
}

.meta-automation__card-link-audience {
  border-radius: 999px;
  background: var(--ms-bg-page);
  color: var(--ms-text-2);
  font-size: 12px;
  line-height: 1;
  padding: 5px 8px;
}

.meta-automation__public-form-access {
  border-radius: 8px;
  padding: 6px 8px;
}

.meta-automation__public-form-access--none {
  background: var(--ms-bg-page);
  color: var(--ms-text-2);
}

.meta-automation__public-form-access--public {
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
}

.meta-automation__public-form-access--dingtalk {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary-dark-2);
}

.meta-automation__public-form-access--dingtalk_granted {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.meta-automation__public-form-access--unavailable {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger-dark-2);
}

.meta-automation__card-actions {
  display: flex;
  gap: 8px;
  margin-top: 4px;
}

.meta-automation__btn-link {
  text-decoration: none;
}

.meta-automation__btn-add {
  align-self: flex-start;
}

.meta-automation__card-stats {
  display: flex;
  gap: 10px;
  font-size: 12px;
}

.meta-automation__stat { font-weight: 600; }
.meta-automation__stat--success { color: var(--ms-color-success); }
.meta-automation__stat--failed { color: var(--ms-color-danger); }

/* G-B2-23: rule card "last run" chip — same pill shape as .meta-automation__card-link-access. */
.meta-automation__last-run-chip {
  display: inline-flex;
  align-self: flex-start;
  border-radius: 999px;
  font-size: 12px;
  line-height: 1;
  padding: 5px 8px;
}

.meta-automation__last-run-chip--success { background: var(--el-color-success-light-9); color: var(--el-color-success-dark-2); }
.meta-automation__last-run-chip--failed { background: var(--el-color-danger-light-9); color: var(--el-color-danger-dark-2); }
.meta-automation__last-run-chip--skipped { background: var(--el-color-warning-light-9); color: var(--el-color-warning-dark-2); }
.meta-automation__last-run-chip--none { background: var(--ms-bg-page); color: var(--ms-text-2); }

.meta-automation__test-run-status {
  font-size: 14px;
  font-weight: 600;
}

.meta-automation__test-run-status--success { color: var(--el-color-success-dark-2); }
.meta-automation__test-run-status--failed { color: var(--el-color-danger-dark-2); }
.meta-automation__test-run-status--skipped { color: var(--el-color-warning-dark-2); }
.meta-automation__test-run-status--warning { color: var(--el-color-warning-dark-2); }
.meta-automation__hint--warning { color: var(--el-color-warning-dark-2); }
.meta-automation__inline-actions { display: flex; gap: 8px; margin-top: 6px; flex-wrap: wrap; }
.meta-automation__test-run-status--running { color: var(--el-color-primary-dark-2); }
</style>
