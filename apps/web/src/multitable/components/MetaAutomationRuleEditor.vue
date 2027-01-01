<template>
  <el-drawer
    v-if="visible"
    :model-value="visible"
    class="meta-rule-editor"
    direction="rtl"
    size="640px"
    :before-close="() => requestClose()"
  >
    <template #header>
      <h4 class="meta-rule-editor__title">{{ rule ? automationLabel('editor.titleEdit', isZh) : automationLabel('editor.titleNew', isZh) }}</h4>
    </template>

    <div class="meta-rule-editor__body" ref="editorBodyRef">
        <div v-if="!hasMergedDraft && (error || saveError)" class="meta-rule-editor__error" role="alert" data-field="saveError">{{ error || saveError }}</div>

        <!-- Name -->
        <label class="meta-rule-editor__label">{{ automationLabel('editor.name', isZh) }}</label>
        <el-input v-model="draft.name" type="text" :placeholder="automationLabel('editor.namePlaceholder', isZh)" data-field="name" />

        <!-- G-B2-24: the execution-mode toggle is an ENGINE-TERM concern (persist per-action
             WorkflowJob records) that used to sit second on the form, dominating the first screen.
             Collapsed into an "Advanced" section so the first screen reads trigger → condition →
             action. It auto-expands when the rule REQUIRES job mode (e.g. start_approval) so the
             forced-on state is never hidden. The toggle keeps its data-field/behavior unchanged. -->
        <el-collapse v-model="advancedSectionOpen" class="meta-rule-editor__advanced">
          <el-collapse-item name="advanced" data-field="advancedSection">
            <!-- Header via slot (not the `title` prop) so no HTML title attribute is added — the
                 a11y guard asserts the authored surface introduces no [title] noise. -->
            <template #title>
              <span class="meta-rule-editor__advanced-title">{{ automationLabel('editor.advancedSection', isZh) }}</span>
            </template>
            <!-- Execution mode (A6-1 opt-in): persist a per-action WorkflowJob plane -->
            <el-checkbox
              class="meta-rule-editor__label"
              data-field="executionModeToggle"
              :model-value="draft.executionMode === 'workflow_job_v1' || requiresJobMode"
              :disabled="requiresJobMode"
              @change="setExecutionMode($event === true)"
            >
              {{ automationLabel('editor.executionModeLabel', isZh) }}
            </el-checkbox>
            <div class="meta-rule-editor__hint" data-field="executionModeHint">{{ requiresJobMode ? automationLabel('editor.executionModeRequiredHint', isZh) : automationLabel('editor.executionModeHint', isZh) }}</div>
          </el-collapse-item>
        </el-collapse>

        <!-- 1. Trigger selector -->
        <section class="meta-rule-editor__section">
          <div class="meta-rule-editor__section-title">{{ automationLabel('trigger.title', isZh) }}</div>
          <el-select v-model="draft.triggerType" class="meta-rule-editor__select" data-field="triggerType">
            <el-option value="record.created" data-value="record.created" :label="automationTriggerTypeLabel('record.created', isZh)" />
            <el-option value="record.updated" data-value="record.updated" :label="automationTriggerTypeLabel('record.updated', isZh)" />
            <el-option value="record.deleted" data-value="record.deleted" :label="automationTriggerTypeLabel('record.deleted', isZh)" />
            <el-option value="field.value_changed" data-value="field.value_changed" :label="automationTriggerTypeLabel('field.value_changed', isZh)" />
            <el-option value="form.submitted" data-value="form.submitted" :label="automationTriggerTypeLabel('form.submitted', isZh)" />
            <el-option value="schedule.cron" data-value="schedule.cron" :label="automationTriggerTypeLabel('schedule.cron', isZh)" />
            <el-option value="schedule.interval" data-value="schedule.interval" :label="automationTriggerTypeLabel('schedule.interval', isZh)" />
            <el-option value="schedule.date_field" data-value="schedule.date_field" :label="automationTriggerTypeLabel('schedule.date_field', isZh)" />
            <!--
              `webhook.received` is live since the signed inbound endpoint shipped (T1-2):
              POST /api/multitable/automation/webhooks/:ruleId with HMAC-SHA256 timestamp-bound
              signatures. `approval.completed` is the T1-3 template-routed approval-completion
              trigger (record-less v1 — the backend save gate restricts its actions to the
              notification family and requires template visibility for the rule creator).
            -->
            <el-option value="webhook.received" data-value="webhook.received" :label="automationTriggerTypeLabel('webhook.received', isZh)" />
            <el-option value="approval.completed" data-value="approval.completed" :label="automationTriggerTypeLabel('approval.completed', isZh)" />
            <el-option value="approval.task_created" data-value="approval.task_created" :label="automationTriggerTypeLabel('approval.task_created', isZh)" />
            <!-- R-69 1c: offered for a NEW rule only while the server's INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED is on
                 (session feature integrationAutomationRunEvent); a loaded rule of this type always stays listed. -->
            <el-option v-if="integrationRunFinishedSelectable" value="integration.run_finished" data-value="integration.run_finished" :label="automationTriggerTypeLabel('integration.run_finished', isZh)" />
          </el-select>

          <!-- field.value_changed config -->
          <template v-if="draft.triggerType === 'field.value_changed'">
            <label class="meta-rule-editor__label">{{ automationLabel('trigger.watchField', isZh) }}</label>
            <el-select v-model="(draft.triggerConfig.fieldId as string)" class="meta-rule-editor__select" :placeholder="automationLabel('trigger.selectField', isZh)" data-field="triggerFieldId">
              <el-option value="" data-value="" :label="automationLabel('trigger.selectField', isZh)" />
              <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name" />
            </el-select>
            <label class="meta-rule-editor__label">{{ automationLabel('trigger.condition', isZh) }}</label>
            <el-select v-model="(draft.triggerConfig.condition as string)" class="meta-rule-editor__select" data-field="triggerCondition">
              <el-option value="any" data-value="any" :label="automationTriggerConditionLabel('any', isZh)" />
              <el-option value="equals" data-value="equals" :label="automationTriggerConditionLabel('equals', isZh)" />
              <el-option value="changed_to" data-value="changed_to" :label="automationTriggerConditionLabel('changed_to', isZh)" />
            </el-select>
            <template v-if="draft.triggerConfig.condition !== 'any'">
              <label class="meta-rule-editor__label">{{ automationLabel('editor.value', isZh) }}</label>
              <el-input v-model="(draft.triggerConfig.value as string)" type="text" :placeholder="automationLabel('editor.value', isZh)" data-field="triggerValue" />
            </template>
          </template>

          <!-- schedule.cron config -->
          <template v-if="draft.triggerType === 'schedule.cron'">
            <label class="meta-rule-editor__label">{{ automationLabel('trigger.preset', isZh) }}</label>
            <el-select v-model="cronPreset" class="meta-rule-editor__select" data-field="cronPreset">
              <el-option value="*/5 * * * *" data-value="*/5 * * * *" :label="automationCronPresetLabel('*/5 * * * *', isZh)" />
              <el-option value="0 * * * *" data-value="0 * * * *" :label="automationCronPresetLabel('0 * * * *', isZh)" />
              <el-option value="0 0 * * *" data-value="0 0 * * *" :label="automationCronPresetLabel('0 0 * * *', isZh, scheduleTriggerTimezone)" />
              <el-option value="0 0 * * 1" data-value="0 0 * * 1" :label="automationCronPresetLabel('0 0 * * 1', isZh, scheduleTriggerTimezone)" />
              <el-option value="custom" data-value="custom" :label="automationCronPresetLabel('custom', isZh)" />
            </el-select>
            <template v-if="cronPreset === 'custom'">
              <label class="meta-rule-editor__label">{{ automationLabel('trigger.cronExpression', isZh) }}</label>
              <el-input v-model="(draft.triggerConfig.cron as string)" type="text" placeholder="* * * * *" data-field="cronExpression" />
            </template>
            <div class="meta-rule-editor__hint" data-field="cronTimezoneHint">{{ automationCronTimezoneHint(scheduleTriggerTimezone, isZh) }}</div>
            <div v-if="draftCarriesCallConnection" class="meta-rule-editor__hint" data-field="callConnectionCronHint">{{ automationLabel('callConnection.cronHint', isZh) }}</div>
            <div v-if="scheduleOnLegacyUtc" class="meta-rule-editor__hint meta-rule-editor__hint--warning" data-field="scheduleLegacyUtcNotice">
              {{ automationLegacyUtcScheduleNotice({ triggerType: 'schedule.cron', cron: cronSwitchImpact }, isZh) }}
              <el-button size="small" data-action="switchScheduleToBusinessTimezone" @click="switchScheduleToBusinessTimezone">{{ automationSwitchToBusinessTimezoneLabel(isZh) }}</el-button>
            </div>
          </template>

          <!-- schedule.interval config -->
          <template v-if="draft.triggerType === 'schedule.interval'">
            <label class="meta-rule-editor__label">{{ automationLabel('trigger.intervalMinutes', isZh) }}</label>
            <el-input v-model.number="(draft.triggerConfig.intervalMinutes as number | undefined)" type="number" :min="draftCarriesCallConnection ? 15 : 1" placeholder="5" data-field="intervalMinutes" />
            <div v-if="draftCarriesCallConnection" class="meta-rule-editor__hint" data-field="callConnectionIntervalHint">{{ automationLabel('callConnection.intervalHint', isZh) }}</div>
          </template>

          <!-- schedule.date_field (date reminder) config -->
          <template v-if="draft.triggerType === 'schedule.date_field'">
            <label class="meta-rule-editor__label">{{ isZh ? '日期字段' : 'Date field' }}</label>
            <el-select v-model="(draft.triggerConfig.dateFieldId as string)" class="meta-rule-editor__select" :placeholder="isZh ? '请选择日期字段' : 'Select a date field'" data-field="dateFieldId">
              <el-option value="" data-value="" :label="isZh ? '请选择日期字段' : 'Select a date field'" />
              <el-option v-for="field in dateReminderCandidateFields" :key="field.id" :value="field.id" :data-value="field.id" :label="field.name" />
            </el-select>
            <label class="meta-rule-editor__label">{{ isZh ? '提前 / 延后天数' : 'Days offset' }}</label>
            <el-input v-model.number="(draft.triggerConfig.offsetDays as number | undefined)" type="number" min="0" placeholder="3" data-field="offsetDays" />
            <label class="meta-rule-editor__label">{{ isZh ? '方向' : 'Direction' }}</label>
            <el-select v-model="(draft.triggerConfig.direction as string)" class="meta-rule-editor__select" data-field="direction">
              <el-option value="before" data-value="before" :label="isZh ? '日期之前' : 'Before the date'" />
              <el-option value="after" data-value="after" :label="isZh ? '日期之后' : 'After the date'" />
            </el-select>
            <!--
              A7a (客户反馈 2026-09-24 #4c): a 24-hour picker that does not follow the browser locale (the old
              native type="time" input rendered am/pm), on the rule's schedule timezone — the business timezone
              for new rules; a legacy rule stays on UTC until the explicit switch below.
            -->
            <label class="meta-rule-editor__label" data-field="timeOfDayLabel">{{ automationReminderTimeLabel(scheduleTriggerTimezone, isZh) }}</label>
            <el-select
              v-model="timeOfDayModel"
              class="meta-rule-editor__select"
              clearable
              filterable
              :placeholder="automationReminderTimePlaceholder(isZh)"
              data-field="timeOfDay"
            >
              <el-option v-for="t in timeOfDayOptions" :key="t" :value="t" :data-value="t" :label="t" />
            </el-select>
            <div class="meta-rule-editor__hint" data-field="dateFieldTimeHint">{{ automationReminderTimeHint(scheduleTriggerTimezone, isZh) }}</div>
            <div class="meta-rule-editor__hint" data-field="dateFieldTimeExample">{{ dateReminderExampleText }}</div>
            <div v-if="scheduleOnLegacyUtc" class="meta-rule-editor__hint meta-rule-editor__hint--warning" data-field="scheduleLegacyUtcNotice">
              {{ automationLegacyUtcScheduleNotice({ triggerType: 'schedule.date_field', timeOfDay: effectiveTriggerTimeOfDay(draft.triggerConfig.timeOfDay) }, isZh) }}
              <el-button size="small" data-action="switchScheduleToBusinessTimezone" @click="switchScheduleToBusinessTimezone">{{ automationSwitchToBusinessTimezoneLabel(isZh) }}</el-button>
            </div>
          </template>

          <!-- webhook.received (signed inbound) config -->
          <template v-if="draft.triggerType === 'webhook.received'">
            <label class="meta-rule-editor__label">{{ isZh ? '签名密钥（Secret）' : 'Signing secret' }}</label>
            <el-input
              v-model="(draft.triggerConfig.secret as string)"
              type="password"
              autocomplete="new-password"
              :placeholder="savedWebhookSecretConfigured ? (isZh ? '已配置 — 留空保持不变，输入新值以更换' : 'Configured — leave blank to keep, enter a new value to rotate') : (isZh ? '必填：用于 HMAC-SHA256 请求签名' : 'Required: used for HMAC-SHA256 request signing')"
              data-field="webhookSecret"
            />
            <div class="meta-rule-editor__hint" data-field="webhookEndpointHint">
              {{ isZh
                ? `调用方须持有效会话 JWT（Authorization: Bearer <token>）——匿名调用会被全局会话门拒绝（401）。保存后向 POST /api/multitable/automation/webhooks/${props.rule?.id || '<规则ID>'} 发送 JSON 对象请求；请求头需携带 X-MS-Webhook-Timestamp（Unix 秒）与 X-MS-Webhook-Signature: sha256=HMAC_SHA256(secret, "时间戳.请求体")，时间戳新鲜窗口 ±300 秒。密钥保存后只写不读（读取接口返回打码值）。`
                : `The caller must present a valid session JWT (Authorization: Bearer <token>) — anonymous calls are rejected (401) by the global session gate. After saving, POST a JSON object to /api/multitable/automation/webhooks/${props.rule?.id || '<ruleId>'} with X-MS-Webhook-Timestamp (unix seconds) and X-MS-Webhook-Signature: sha256=HMAC_SHA256(secret, "timestamp.body"); freshness window is ±300s. The secret is write-only after save (reads return a redacted value).` }}
            </div>
          </template>

          <!-- approval.completed (T1-3 template-routed) config -->
          <template v-if="draft.triggerType === 'approval.completed'">
            <label class="meta-rule-editor__label">{{ isZh ? '审批模板' : 'Approval template' }}</label>
            <el-select v-if="approvalTemplates.length > 0" v-model="(draft.triggerConfig.templateId as string)" class="meta-rule-editor__select" :placeholder="isZh ? '请选择审批模板' : 'Select an approval template'" data-field="approvalCompletedTemplateId">
              <el-option value="" data-value="" :label="isZh ? '请选择审批模板' : 'Select an approval template'" />
              <el-option v-for="t in approvalTemplates" :key="t.id" :value="t.id" :data-value="t.id" :label="t.name || t.id" />
            </el-select>
            <el-input v-else v-model="(draft.triggerConfig.templateId as string)" type="text" :placeholder="isZh ? '审批模板 ID' : 'Approval template ID'" data-field="approvalCompletedTemplateId" />
            <label class="meta-rule-editor__label">{{ isZh ? '触发的完成结果（默认仅“通过”）' : 'Completion outcomes that fire (default: approved only)' }}</label>
            <el-checkbox-group v-model="approvalCompletedOutcomes" class="meta-rule-editor__hint" data-field="approvalCompletedOutcomes">
              <el-checkbox v-for="outcome in APPROVAL_COMPLETED_OUTCOME_OPTIONS" :key="outcome" :value="outcome" :data-field="`approvalOutcome-${outcome}`">
                {{ approvalCompletedOutcomeLabel(outcome) }}
              </el-checkbox>
            </el-checkbox-group>
            <div class="meta-rule-editor__hint" data-field="approvalCompletedHint">
              {{ isZh
                ? '配置的审批模板完成时触发。该触发器无记录上下文：动作仅支持通知类（站内通知 / Webhook / 邮件 / 钉钉消息），不支持记录读写与发起审批，且不支持触发条件；创建者需持有审批读取权限并对该模板可见（保存与触发时均校验）。'
                : 'Fires when the configured approval template completes. Record-less: only notification-family actions (notification / webhook / email / DingTalk) are allowed — no record actions, no start-approval, no conditions; the rule creator must hold approvals read permission and template visibility (checked at save AND at fire).' }}
            </div>
            <div v-if="approvalCompletedBlockReason" class="meta-rule-editor__hint meta-rule-editor__hint--danger" data-field="approvalCompletedBlockReason">
              {{ approvalCompletedBlockReason }}
            </div>
          </template>

          <!-- approval.task_created (A-2a template-routed) config -->
          <template v-if="draft.triggerType === 'approval.task_created'">
            <label class="meta-rule-editor__label">{{ isZh ? '审批模板' : 'Approval template' }}</label>
            <el-select v-if="approvalTemplates.length > 0" v-model="(draft.triggerConfig.templateId as string)" class="meta-rule-editor__select" :placeholder="isZh ? '请选择审批模板' : 'Select an approval template'" data-field="approvalTaskCreatedTemplateId">
              <el-option value="" data-value="" :label="isZh ? '请选择审批模板' : 'Select an approval template'" />
              <el-option v-for="t in approvalTemplates" :key="t.id" :value="t.id" :data-value="t.id" :label="t.name || t.id" />
            </el-select>
            <el-input v-else v-model="(draft.triggerConfig.templateId as string)" type="text" :placeholder="isZh ? '审批模板 ID' : 'Approval template ID'" data-field="approvalTaskCreatedTemplateId" />
            <div class="meta-rule-editor__hint" data-field="approvalTaskCreatedHint">
              {{ isZh
                ? '该模板产生新的审批待办（每位受理人一条）时触发。退回/跳转形成的新一轮待办会再次触发；同一轮重复投递自动去重。无记录上下文：动作仅支持通知类，不支持记录读写与发起审批，且不支持触发条件；创建者需持有审批读取权限并对该模板可见（保存与触发时均校验）。'
                : 'Fires when this template produces a NEW pending approval task (one per recipient). A returned/jumped node fires again for its fresh round; duplicate deliveries of the same round dedupe. Record-less: only notification-family actions — no record actions, no start-approval, no conditions; the rule creator must hold approvals read permission and template visibility (checked at save AND at fire).' }}
            </div>
            <div v-if="approvalTaskCreatedBlockReason" class="meta-rule-editor__hint meta-rule-editor__hint--danger" data-field="approvalTaskCreatedBlockReason">
              {{ approvalTaskCreatedBlockReason }}
            </div>
          </template>

          <!-- R-69 1c integration.run_finished (dry run only; R-69 OPEN): one values-free summary per job. -->
          <template v-if="draft.triggerType === 'integration.run_finished'">
            <label class="meta-rule-editor__label">{{ isZh ? '作业种类' : 'Job kind' }}</label>
            <el-select v-model="runFinishedJobKind" class="meta-rule-editor__select" data-field="runFinishedJobKind">
              <el-option value="stock_prep_pull" data-value="stock_prep_pull" :label="isZh ? '备料拉取（逐项目）' : 'Stock-prep pull (per project)'" />
              <el-option value="pipeline" data-value="pipeline" :label="isZh ? '管道' : 'Pipeline'" />
            </el-select>
            <template v-if="runFinishedJobKind === 'pipeline'">
              <label class="meta-rule-editor__label">{{ isZh ? '管道 ID' : 'Pipeline id' }}</label>
              <el-input v-model="runFinishedJobId" type="text" :placeholder="isZh ? '管道 ID' : 'Pipeline id'" data-field="runFinishedPipelineId" />
            </template>
            <template v-else>
              <label class="meta-rule-editor__label">{{ isZh ? '动作 ID（可选，留空 = 本租户全部备料拉取）' : 'Action id (optional; empty = every stock-prep pull of the tenant)' }}</label>
              <el-input v-model="runFinishedJobId" type="text" :placeholder="isZh ? '动作 ID' : 'Action id'" data-field="runFinishedActionId" />
            </template>
            <label class="meta-rule-editor__label">{{ isZh ? '告警状态' : 'Alert on statuses' }}</label>
            <el-checkbox-group v-model="runFinishedStatuses" data-field="runFinishedStatuses">
              <el-checkbox v-for="status in INTEGRATION_RUN_FINISHED_STATUS_OPTIONS" :key="status" :value="status" :data-status="status">
                {{ runIntegrationJobOutcomeLabel(status, isZh) }}
              </el-checkbox>
            </el-checkbox-group>
            <div class="meta-rule-editor__hint" data-field="runFinishedHint">
              {{ isZh
                ? '每个作业（备料拉取的每个项目、每次管道运行）在最终尝试之后恰好产生一条摘要，只含状态、原因、可应用标记、计数（含新增 / 更新 / 跳过 / 停用 / 待人工确认）、耗时与错误类别，不含任何行值、租户或连接信息。默认告警：失败、部分完成、跳过、结果未知、未开始；「待人工处理」默认不告警，需要时请勾选。无记录上下文：动作仅支持通知类，不支持触发条件。'
                : 'Exactly one summary per job (each project of a stock-prep pull, each pipeline run), after the final attempt: status, reason, the can-apply flag, counts (add / update / skip / inactive / manual confirm included), duration and error class only — never a row value, a tenant or connection details. Default alerts: failed, partial, skipped, outcome unknown, not started; "held for a person" stays quiet unless you tick it. Record-less: notification-family actions only, no conditions.' }}
            </div>
            <el-button size="small" data-action="applyRunFinishedAlertTemplate" :disabled="!canApplyRunFinishedAlertTemplate" @click="applyRunFinishedAlertTemplate">
              {{ isZh ? '使用告警模板（钉钉群消息）' : 'Use the alert template (DingTalk group message)' }}
            </el-button>
            <div v-if="integrationRunFinishedBlockReason" class="meta-rule-editor__hint meta-rule-editor__hint--danger" data-field="integrationRunFinishedBlockReason">
              {{ integrationRunFinishedBlockReason }}
            </div>
          </template>
        </section>

        <!-- 2. Conditions -->
        <section class="meta-rule-editor__section">
          <div class="meta-rule-editor__section-title">
            {{ automationLabel('condition.title', isZh) }}
            <span class="meta-rule-editor__hint">{{ automationLabel('condition.optional', isZh) }}</span>
          </div>
          <div v-if="draft.conditions.conditions.length > 1" class="meta-rule-editor__conjunction">
            <el-button
              size="small"
              class="meta-rule-editor__toggle-btn"
              :class="{ 'meta-rule-editor__toggle-btn--active': draft.conditions.conjunction === 'AND' }"
              :type="draft.conditions.conjunction === 'AND' ? 'primary' : 'default'"
              @click="draft.conditions.conjunction = 'AND'"
            >{{ automationLabel('condition.and', isZh) }}</el-button>
            <el-button
              size="small"
              class="meta-rule-editor__toggle-btn"
              :class="{ 'meta-rule-editor__toggle-btn--active': draft.conditions.conjunction === 'OR' }"
              :type="draft.conditions.conjunction === 'OR' ? 'primary' : 'default'"
              @click="draft.conditions.conjunction = 'OR'"
            >{{ automationLabel('condition.or', isZh) }}</el-button>
          </div>
          <div class="meta-rule-editor__condition-list">
            <template v-for="entry in conditionEditorEntries" :key="entry.pathKey">
              <div
                v-if="entry.kind === 'group'"
                class="meta-rule-editor__condition-group"
                :style="conditionIndentStyle(entry.depth)"
                :data-condition-group-path="entry.pathKey"
              >
                <span class="meta-rule-editor__group-label">{{ automationLabel('condition.group', isZh) }}</span>
                <div class="meta-rule-editor__conjunction">
                  <el-button
                    size="small"
                    class="meta-rule-editor__toggle-btn"
                    :class="{ 'meta-rule-editor__toggle-btn--active': normalizeConditionConjunction(entry.group) === 'AND' }"
                    :type="normalizeConditionConjunction(entry.group) === 'AND' ? 'primary' : 'default'"
                    @click="setGroupConjunction(entry.group, 'AND')"
                  >{{ automationLabel('condition.and', isZh) }}</el-button>
                  <el-button
                    size="small"
                    class="meta-rule-editor__toggle-btn"
                    :class="{ 'meta-rule-editor__toggle-btn--active': normalizeConditionConjunction(entry.group) === 'OR' }"
                    :type="normalizeConditionConjunction(entry.group) === 'OR' ? 'primary' : 'default'"
                    @click="setGroupConjunction(entry.group, 'OR')"
                  >{{ automationLabel('condition.or', isZh) }}</el-button>
                </div>
                <div class="meta-rule-editor__condition-actions">
                  <el-button size="small" class="meta-rule-editor__btn" data-action="add-nested-condition" @click="addConditionToGroup(entry.path)">{{ automationLabel('condition.addNestedCondition', isZh) }}</el-button>
                  <el-button
                    size="small"
                    class="meta-rule-editor__btn"
                    data-action="add-condition-group"
                    :disabled="!entry.canAddGroup"
                    @click="addGroupToGroup(entry.path)"
                  >{{ automationLabel('condition.addNestedGroup', isZh) }}</el-button>
                  <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeConditionNode(entry.path)" :title="automationLabel('condition.removeGroupTitle', isZh)">&times;</el-button>
                </div>
              </div>
              <div
                v-else
                class="meta-rule-editor__condition-row"
                :style="conditionIndentStyle(entry.depth)"
                :data-condition-index="entry.pathKey"
                :data-condition-path="entry.pathKey"
              >
                <!-- 客户反馈 2026-09-24 #4b: field → operator → typed value. Until a field is chosen the
                     operator and value stay disabled and ask for a field (the row used to seed `equals`,
                     which the field-less operator select showed as the raw code). -->
                <el-select
                  :model-value="entry.condition.fieldId"
                  class="meta-rule-editor__select meta-rule-editor__select--sm"
                  :placeholder="automationLabel('condition.selectField', isZh)"
                  data-condition-field=""
                  @change="onConditionFieldChange(entry.condition, $event)"
                >
                  <el-option value="" data-value="" :label="automationLabel('condition.selectField', isZh)" />
                  <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name">
                    <span class="meta-rule-editor__field-option-name">{{ f.name }}</span>
                    <span class="meta-rule-editor__field-type-hint" data-field-type-hint="">{{ fieldTypeLabel(conditionFieldDisplayType(f), isZh) }}</span>
                  </el-option>
                </el-select>
                <el-select
                  :model-value="entry.condition.operator"
                  class="meta-rule-editor__select meta-rule-editor__select--sm"
                  :disabled="!entry.condition.fieldId"
                  :placeholder="automationLabel('condition.selectFieldFirst', isZh)"
                  data-condition-operator=""
                  @change="onConditionOperatorChange(entry.condition, $event as ConditionOperator)"
                >
                  <el-option v-for="op in conditionOperatorOptionsForRow(entry.condition)" :key="op.value" :value="op.value" :data-value="op.value" :label="conditionOperatorLabelForRow(entry.condition, op.value)" />
                </el-select>
                <ConditionValueInput
                  v-if="!isUnaryOperator(entry.condition.operator)"
                  :model-value="entry.condition.value"
                  :operator="entry.condition.operator"
                  :field="conditionField(entry.condition) ?? null"
                  :pending="isConditionRowPending(entry.condition)"
                  :sheet-id="sheetId"
                  @update:model-value="entry.condition.value = $event"
                />
                <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeConditionNode(entry.path)" :title="automationLabel('condition.removeConditionTitle', isZh)">&times;</el-button>
              </div>
            </template>
          </div>
          <div class="meta-rule-editor__condition-actions">
            <el-button size="small" class="meta-rule-editor__btn" data-action="add-condition" @click="addCondition">{{ automationLabel('condition.addCondition', isZh) }}</el-button>
            <el-button size="small" class="meta-rule-editor__btn" data-action="add-condition-group" @click="addGroupToGroup([])">{{ automationLabel('condition.addGroup', isZh) }}</el-button>
          </div>
        </section>

        <!-- 3. Actions -->
        <section class="meta-rule-editor__section">
          <div class="meta-rule-editor__section-title">
            {{ automationLabel('editor.actions', isZh) }} <span class="meta-rule-editor__hint">{{ automationLabel('editor.actionStepHint', isZh) }}</span>
            <!-- Integration assistant 1b (R-99 ③): Form / Flow layout over the SAME draft. Flow mode only
                 reorders / removes / adds through moveAction / removeAction / addAction below; every config
                 edit, the trigger and the conditions stay in Form mode; Save is the one buildPayload path. -->
            <span class="meta-rule-editor__mode-toggle">
              <button
                v-for="mode in EDITOR_MODES"
                :key="mode"
                type="button"
                class="meta-rule-editor__mode-btn"
                :class="{ 'meta-rule-editor__mode-btn--active': editorMode === mode }"
                :data-editor-mode="mode"
                :aria-pressed="editorMode === mode"
                @click="editorMode = mode"
              >{{ automationLabel(mode === 'form' ? 'editor.modeForm' : 'editor.modeFlow', isZh) }}</button>
            </span>
          </div>
          <MetaAutomationFlowEditPanel
            v-if="editorMode === 'flow'"
            :trigger="flowTrigger"
            :has-rule-conditions="draft.conditions.conditions.length > 0"
            :steps="flowSteps"
            :add-blocked-reason="flowAddBlockedReason"
            @move="moveAction"
            @remove="removeAction"
            @add="addAction"
            @configure="configureFlowStep"
            @edit-trigger="editFlowTrigger"
          />
          <!-- Integration assistant 1c (R-99 ③): node library + read-only go-live gates. Every entry and lock reason
               comes from the Form logic below (selectableActionTypes / actionTypeOptionDisabled / addAction's
               refusals); picking one goes through addAction() + onDraftActionTypeChange, as the Form select does. -->
          <MetaAutomationFlowLibraryPanel
            v-if="editorMode === 'flow'"
            :groups="flowLibraryGroups"
            :coming-soon="flowLibraryComingSoonEntries"
            :gates="flowGates"
            @pick="addActionFromLibrary"
          />
          <div
            v-for="(action, idx) in draft.actions"
            v-show="editorMode === 'form'"
            :key="action.draftId"
            class="meta-rule-editor__action-row"
            :data-action-index="idx"
          >
            <div class="meta-rule-editor__action-header">
              <span class="meta-rule-editor__action-num">{{ idx + 1 }}.</span>
              <el-select v-model="action.type" class="meta-rule-editor__select" @change="onDraftActionTypeChange(action)">
                <el-option
                  v-for="choice in formActionChoices(action.type, idx)"
                  :key="choice.type"
                  :value="choice.type"
                  :data-value="choice.type"
                  :disabled="choice.disabled"
                  :label="choice.label"
                />
              </el-select>
              <div class="meta-rule-editor__action-btns">
                <el-button v-if="idx > 0" size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="moveAction(idx, -1)" :title="automationLabel('editor.moveUpTitle', isZh)">&#x2191;</el-button>
                <el-button v-if="idx < draft.actions.length - 1" size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="moveAction(idx, 1)" :title="automationLabel('editor.moveDownTitle', isZh)">&#x2193;</el-button>
                <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeAction(idx)" :title="automationLabel('editor.removeActionTitle', isZh)">&times;</el-button>
              </div>
            </div>

            <!-- G-B2-25: the config below (update_record .. parallel_branch, ~700 lines across 3
                 actions per the operation-UX benchmark) is wrapped in a collapse so an author sees
                 a one-line summary instead of a control wall. Only the config collapses — the
                 header above (type select / reorder / remove) stays outside it and always visible.
                 el-collapse-item keeps its content in the DOM when collapsed (v-show, not v-if —
                 same as the G-B2-24 Advanced section), so every data-field selector below still
                 resolves and every existing assertion in multitable-automation-rule-editor.spec.ts
                 keeps working unchanged. See isActionExpanded()/setActionExpanded() for the default
                 policy (persisted vs. freshly-added/type-changed actions). -->
            <el-collapse
              :model-value="isActionExpanded(action) ? ['config'] : []"
              class="meta-rule-editor__action-collapse"
              @update:model-value="(value) => setActionExpanded(action, Array.isArray(value) ? value.includes('config') : value === 'config')"
            >
              <el-collapse-item name="config" data-field="actionConfigSection">
                <template #title>
                  <span class="meta-rule-editor__action-summary" data-field="actionSummary">{{ actionSummaries[idx] }}</span>
                </template>

            <!-- #5739 泛化 round-2: the cross-base target triple is not authored here but IS preserved on
                 save, so the screen must say so — otherwise the delete warning ("the trigger record in this
                 table") is simply false for such a rule. An incomplete triple is called out too: the
                 backend rejects it at save (400) and the executor fails the step at run.
                 #5756 follow-up: create_record opts in with `targetBaseId` ALONE (its target sheet is
                 `sheetId`, there is no target record), so it renders the same banner with create-shaped
                 copy, and its target-sheet dropdown below is SCOPED to the declared base.
                 round-3: that copy no longer promises "creates in ANOTHER base" / "the run fails". The
                 executor picks the destination from the target SHEET, not from this declaration
                 (executeCreateRecord -> evaluateCrossBaseWriteGate returns `{crossBase:false}` as soon as
                 the target sheet's REAL base equals the trigger base, before the claim is ever compared),
                 so a blank/local sheet id creates the record HERE and the step succeeds - pinned by the
                 integration test XW-3b (same-base create carrying targetBaseId, actor with base-write
                 nowhere, asserts success). -->
            <div
              v-if="crossBaseTargets[action.draftId]"
              class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              data-field="crossBaseTarget"
            >
              <div v-if="crossBaseTargets[action.draftId].kind === 'create'">{{ automationLabel('actionConfig.crossBaseCreateTargetWarning', isZh) }}</div>
              <div v-else>{{ automationLabel('actionConfig.crossBaseTargetWarning', isZh) }}</div>
              <div v-if="crossBaseTargets[action.draftId].kind === 'create'" data-field="crossBaseTargetIds">
                targetBaseId: {{ crossBaseTargets[action.draftId].targetBaseId }} ·
                sheetId: {{ crossBaseTargets[action.draftId].targetSheetId || '—' }}
              </div>
              <div v-else data-field="crossBaseTargetIds">
                targetBaseId: {{ crossBaseTargets[action.draftId].targetBaseId }} ·
                targetSheetId: {{ crossBaseTargets[action.draftId].targetSheetId || '—' }} ·
                targetRecordId: {{ crossBaseTargets[action.draftId].targetRecordId || '—' }}
              </div>
              <div
                v-if="crossBaseTargetIncomplete(crossBaseTargets[action.draftId])"
                data-field="crossBaseTargetIncomplete"
              >
                {{ automationLabel(crossBaseTargets[action.draftId].kind === 'create' ? 'actionConfig.crossBaseCreateTargetIncomplete' : 'actionConfig.crossBaseTargetIncomplete', isZh) }}
              </div>
            </div>

            <!-- 客户反馈 2026-09-24 #3 (裁定 PR #6074): under `record.deleted` the trigger record is already gone, so a
                 same-base update/delete/lock of it (top level or inside a branch) can only no-op — and used to
                 self-chain into three execution logs. The option is disabled in the selects above/below; a
                 LOADED rule keeps its action visible (loadable) and shows this hint, and the same sentence blocks
                 save (automationSaveBlockReasons.ts) exactly as the backend refuses it (DELETED_TRIGGER_SELF_MUTATION). -->
            <div
              v-if="deletedTriggerSelfMutationOf(action)"
              class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              data-field="deletedTriggerSelfMutationHint"
            >
              {{ automationLabel('actionConfig.deletedTriggerSelfMutation', isZh) }}
            </div>

            <!-- update_record config -->
            <div v-if="action.type === 'update_record'" class="meta-rule-editor__action-config">
              <div v-for="(pair, pidx) in (action.config.fieldUpdates as FieldPair[] || [])" :key="pidx" class="meta-rule-editor__field-pair">
                <el-select v-model="pair.fieldId" class="meta-rule-editor__select meta-rule-editor__select--sm" :placeholder="automationLabel('condition.selectField', isZh)">
                  <el-option value="" data-value="" :label="automationLabel('condition.selectField', isZh)" />
                  <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name" />
                </el-select>
                <el-input v-model="pair.value" class="meta-rule-editor__input--sm" type="text" :placeholder="automationLabel('editor.value', isZh)" />
                <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeFieldUpdate(action, pidx)">&times;</el-button>
              </div>
              <el-button size="small" class="meta-rule-editor__btn" @click="addFieldUpdate(action)">{{ automationLabel('editor.addField', isZh) }}</el-button>
            </div>

            <!-- create_record config -->
            <div v-if="action.type === 'create_record'" class="meta-rule-editor__action-config">
              <label class="meta-rule-editor__label">{{ automationLabel('actionConfig.targetSheetId', isZh) }}</label>
              <!-- G-B2-27: dropdown sourced from listSheets() so non-developers don't have to paste
                   a raw sheet ID. The manual-entry toggle covers what the dropdown can't: listSheets
                   may omit cross-base/future sheets (isManualTargetSheetEntry defaults to manual when
                   the currently-configured id isn't in the fetched list, so a stale/foreign value is
                   never silently hidden). A missing/failed/empty listSheets() falls all the way back
                   to the plain text input in the v-else branch below.
                   #5756 follow-up (round-3): the REQUEST is not scoped to `targetBaseId` - client.listSheets()
                   takes no baseId and GET /api/multitable/sheets returns every readable sheet across bases -
                   but every row carries `baseId` (univer-meta.ts GET /sheets; MetaSheet.baseId); only
                   automationTargetSheetOptions drops it. So for a create that declares `targetBaseId` the
                   list is SCOPED to that base here (targetSheetOptionsFor) rather than taken away: every
                   offered option is provably inside the declared base, and a declaration equal to THIS base
                   - a legal same-base shape the backend explicitly supports (XW-3b) - keeps its ordinary
                   picker instead of losing the control. When no readable sheet is in that base the scoped
                   list is empty and the field degrades to the v-else free-text input below, which stays the
                   only way to author an id you cannot see; the hint states the scoping in both states. -->
              <div
                v-if="crossBaseTargets[action.draftId]"
                class="meta-rule-editor__hint"
                data-field="createRecordCrossBaseSheetHint"
              >
                {{ automationLabel('actionConfig.crossBaseCreateSheetScoped', isZh) }}
              </div>
              <template v-if="targetSheetOptionsFor(action).length > 0">
                <el-select
                  v-if="!isManualTargetSheetEntry(action)"
                  v-model="(action.config.targetSheetId as string)"
                  filterable
                  class="meta-rule-editor__select"
                  :placeholder="automationLabel('actionConfig.sheetIdPlaceholder', isZh)"
                  data-field="createRecordTargetSheetId"
                >
                  <el-option value="" data-value="" :label="automationLabel('actionConfig.sheetIdPlaceholder', isZh)" />
                  <el-option v-for="opt in targetSheetOptionsFor(action)" :key="opt.value" :value="opt.value" :data-value="opt.value" :label="opt.label" />
                </el-select>
                <el-input
                  v-else
                  v-model="action.config.targetSheetId"
                  type="text"
                  :placeholder="automationLabel('actionConfig.sheetIdPlaceholder', isZh)"
                  data-field="createRecordTargetSheetId"
                />
                <el-button
                  size="small"
                  class="meta-rule-editor__btn"
                  data-field="createRecordTargetSheetToggle"
                  @click="toggleManualTargetSheetEntry(action)"
                >{{ isManualTargetSheetEntry(action) ? automationLabel('actionConfig.targetSheetUseListToggle', isZh) : automationLabel('actionConfig.targetSheetManualToggle', isZh) }}</el-button>
              </template>
              <!-- Load-bearing fallback, not just cosmetic degradation: this is a plain el-input so
                   `.meta-rule-editor__action-config .el-input__inner` still resolves to it when no
                   sheets are loaded (no client / listSheets() failed or empty) — an existing
                   multitable-automation-rule-editor.spec.ts case types into exactly that selector.
                   Collapsing this to an always-on el-select would silently break that test. -->
              <el-input v-else v-model="action.config.targetSheetId" type="text" :placeholder="automationLabel('actionConfig.sheetIdPlaceholder', isZh)" data-field="createRecordTargetSheetId" />
              <div v-for="(pair, pidx) in (action.config.fieldValues as FieldPair[] || [])" :key="pidx" class="meta-rule-editor__field-pair">
                <el-input v-model="pair.fieldId" class="meta-rule-editor__input--sm" type="text" :placeholder="automationLabel('actionConfig.fieldIdPlaceholder', isZh)" />
                <el-input v-model="pair.value" class="meta-rule-editor__input--sm" type="text" :placeholder="automationLabel('editor.value', isZh)" />
                <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeCreateFieldValue(action, pidx)">&times;</el-button>
              </div>
              <el-button size="small" class="meta-rule-editor__btn" @click="addCreateFieldValue(action)">{{ automationLabel('editor.addField', isZh) }}</el-button>
            </div>

            <!-- send_webhook config -->
            <div v-if="action.type === 'send_webhook'" class="meta-rule-editor__action-config">
              <label class="meta-rule-editor__label">{{ automationLabel('actionConfig.url', isZh) }}</label>
              <el-input v-model="action.config.url" type="url" placeholder="https://..." data-field="webhookTargetUrl" />
              <!-- Since R81 the server refuses any non-public / non-https target. The help line is fixed; the
                   warning mirrors the server's URL-only check (webhookTargetHint.ts) and never blocks save. -->
              <div class="meta-rule-editor__hint" data-field="webhookTargetHelp">{{ webhookTargetHelpText(isZh) }}</div>
              <div
                v-if="webhookTargetHint(action.config.url, isZh)"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
                role="status"
                data-field="webhookTargetWarning"
              >{{ webhookTargetHint(action.config.url, isZh) }}</div>
              <label class="meta-rule-editor__label">{{ automationLabel('actionConfig.method', isZh) }}</label>
              <el-select v-model="action.config.method" class="meta-rule-editor__select">
                <el-option value="POST" data-value="POST" label="POST" />
                <el-option value="PUT" data-value="PUT" label="PUT" />
                <el-option value="GET" data-value="GET" label="GET" />
              </el-select>
            </div>

            <MetaAutomationMergeRowsConfig
              v-if="isMergeMessage(action.type) && (canMergeRows(draft.triggerType) || action.mergeRows)"
              v-model="action.mergeRows"
              :group="action.type === 'send_dingtalk_group_message'"
              :is-zh="isZh"
              :rule-name="draft.name"
              :initial-title="mergeTitle(action.config)"
              :views="mergeViews"
              :errors="mergeErrors[idx]"
            />

            <!-- send_notification config -->
            <div v-if="action.type === 'send_notification'" class="meta-rule-editor__action-config">
              <!--
                Recipient picker: search sheet members by name/email (same roster the save gate
                validates against) and pick them; the draft keeps a comma-joined user-id string
                (action.config.userId) so the persisted shape stays actionConfig.userIds: string[].
                Ids that cannot be resolved (e.g. a hand-typed "4") stay visible as raw chips with an
                "unmatched" badge and can be removed; the manual textarea remains for users the
                search cannot reach (no search permission, e-learning projection sheets, top-8 cap).
              -->
              <label class="meta-rule-editor__label">{{ automationLabel('actionConfig.recipients', isZh) }}</label>
              <el-input
                v-model="notificationRecipientSearch[action.draftId]"
                type="text"
                :placeholder="automationLabel('actionConfig.recipientSearchPlaceholder', isZh)"
                data-field="notificationRecipientSearch"
                @input="void loadNotificationRecipientSuggestions(action.draftId)"
              />
              <div v-if="notificationRecipientLoading[action.draftId]" class="meta-rule-editor__hint">{{ automationLabel('actionConfig.recipientSearching', isZh) }}</div>
              <div v-else-if="notificationRecipientErrors[action.draftId]" class="meta-rule-editor__hint meta-rule-editor__hint--error" data-field="notificationRecipientSearchError">{{ notificationRecipientErrors[action.draftId] }}</div>
              <div v-else-if="availableNotificationRecipientSuggestions(action.draftId, action.config).length" class="meta-rule-editor__recipient-list">
                <button
                  v-for="candidate in availableNotificationRecipientSuggestions(action.draftId, action.config)"
                  :key="candidate.subjectId"
                  class="meta-rule-editor__recipient-option"
                  type="button"
                  :disabled="isInactivePersonRecipientCandidate(candidate)"
                  :data-notification-recipient-suggestion="candidate.subjectId"
                  @click="addNotificationRecipient(action.draftId, action.config, candidate)"
                >
                  <strong>{{ candidate.label }}</strong>
                  <span>{{ candidate.subtitle || candidate.subjectId }}</span>
                  <span v-if="isInactivePersonRecipientCandidate(candidate)">{{ automationLabel('actionConfig.recipientInactive', isZh) }}</span>
                </button>
              </div>
              <div v-else-if="notificationRecipientSearchActive(action.draftId)" class="meta-rule-editor__hint" data-field="notificationRecipientNoMatch">{{ automationLabel('actionConfig.recipientNoMatch', isZh) }}</div>
              <div v-if="selectedNotificationRecipients(action.config).length" class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected">
                <button
                  v-for="recipient in selectedNotificationRecipients(action.config)"
                  :key="recipient.id"
                  class="meta-rule-editor__recipient-chip"
                  :class="{ 'meta-rule-editor__recipient-chip--unresolved': recipient.unresolved }"
                  type="button"
                  :data-notification-recipient="recipient.id"
                  :data-notification-recipient-unresolved="recipient.unresolved ? 'true' : undefined"
                  @click="removeNotificationRecipient(action.config, recipient.id)"
                >
                  <strong>{{ recipient.label }}</strong>
                  <span v-if="recipient.subtitle">{{ recipient.subtitle }}</span>
                  <span v-if="recipient.unresolved" class="meta-rule-editor__recipient-badge">{{ automationLabel('actionConfig.recipientUnresolved', isZh) }}</span>
                  <em>{{ automationLabel('actionConfig.recipientRemove', isZh) }}</em>
                </button>
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('actionConfig.recipientIdsManual', isZh) }}</label>
              <el-input
                v-model="action.config.userId"
                type="textarea"
                :rows="2"
                :placeholder="automationLabel('actionConfig.recipientIdsManualPlaceholder', isZh)"
                data-field="notificationUserIds"
                @blur="void resolveNotificationRecipientIds(parseUserIdsText(action.config.userId))"
              />
              <template v-if="!action.mergeRows">
                <label class="meta-rule-editor__label">{{ automationLabel('actionConfig.message', isZh) }}</label>
                <el-input v-model="action.config.message" type="textarea" :placeholder="automationLabel('actionConfig.notificationMessagePlaceholder', isZh)" :rows="3" data-field="notificationMessage" />
              </template>
            </div>

            <!-- write_approval_form_values (FWB create/update from approval) config -->
            <div
              v-if="action.type === 'write_approval_form_values'"
              class="meta-rule-editor__action-config"
              data-field="fwbActionConfig"
              data-testid="fwb-action-config"
            >
              <label class="meta-rule-editor__label">{{ isZh ? '写入方式' : 'Write mode' }}</label>
              <el-select
                :model-value="fwbWriteModeFor(action)"
                class="meta-rule-editor__select"
                data-testid="fwb-write-mode"
                :aria-label="isZh ? '审批数据写入方式' : 'Approval data write mode'"
                :disabled="fwbActionReadOnly(action)"
                @update:model-value="onFwbWriteModeChange(action, $event)"
              >
                <el-option value="create" data-value="create" :label="isZh ? '在当前表新建记录' : 'Create a record in this sheet'" />
                <el-option value="update" data-value="update" :label="isZh ? '更新审批表单关联的记录' : 'Update the record linked in the approval form'" />
              </el-select>
              <template v-if="fwbWriteModeFor(action) === 'update'">
                <label class="meta-rule-editor__label">{{ isZh ? '关联记录字段' : 'Record-link field' }}</label>
                <el-select
                  :model-value="typeof action.config.recordLinkFieldId === 'string' ? action.config.recordLinkFieldId : ''"
                  class="meta-rule-editor__select"
                  data-testid="fwb-record-link-field"
                  :aria-label="isZh ? '审批表单关联记录字段' : 'Approval-form record-link field'"
                  :disabled="fwbActionReadOnly(action)"
                  :placeholder="isZh ? '选择审批表单中的关联记录字段' : 'Select an approval-form record-link field'"
                  @update:model-value="onFwbRecordLinkFieldChange(action, $event)"
                >
                  <el-option
                    v-for="field in fwbRecordLinkOptionsFor(action)"
                    :key="field.id"
                    :value="field.id"
                    :data-value="field.id"
                    :label="field.label"
                    :disabled="!field.baseId || !field.sheetId"
                  />
                </el-select>
              </template>
              <div class="meta-rule-editor__hint" data-testid="fwb-target-sheet-hint">
                {{ fwbTargetHint(action) }}
              </div>
              <p
                v-if="fwbLinkedTargetErrorFor(action)"
                class="meta-rule-editor__hint meta-rule-editor__hint--danger"
                data-testid="fwb-linked-target-error"
                role="alert"
              >
                {{ fwbLinkedTargetErrorFor(action) }}
                <el-button
                  link
                  type="primary"
                  data-testid="fwb-linked-target-retry"
                  @click="retryFwbLinkedTargetFields(action)"
                >{{ isZh ? '重试' : 'Retry' }}</el-button>
              </p>
              <p
                v-if="fwbActionReadOnly(action)"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
                data-testid="fwb-readonly-status"
              >{{ fwbReadOnlyMessage(action) }}</p>
              <p
                v-else-if="!fwbTemplateFields.length"
                class="meta-rule-editor__hint"
                data-testid="fwb-template-fields-missing"
              >{{ isZh ? '请先选择审批完成触发器的模板，以加载可映射的表单字段。' : 'Select an approval-completed template first so form fields can load for mapping.' }}</p>
              <p
                v-if="fwbConfirmErrorFor(action)"
                class="meta-rule-editor__hint meta-rule-editor__hint--danger"
                data-testid="fwb-confirm-error"
                role="alert"
              >{{ fwbConfirmErrorFor(action) }}</p>
              <ApprovalFwbMappingEditor
                :template-fields="fwbTemplateFields"
                :target-fields="fwbTargetFieldsFor(action)"
                :model-value="(action.config.fwbMappings as FwbMappingDraft[] | undefined) ?? []"
                :disabled="fwbActionReadOnly(action)"
                :loading="fwbConfirmingDraftId === action.draftId || fwbLinkedTargetLoadingFor(action)"
                :is-zh="isZh"
                :confirmation-state="fwbConfirmationStateFor(action)"
                @update:model-value="onFwbMappingsUpdate(action, $event)"
                @request-confirmation="onFwbRequestConfirmation(action, $event)"
                @invalidate-confirmation="onFwbInvalidateConfirmation(action)"
              />
            </div>

            <!-- start_approval config -->
            <MetaAutomationMergeApprovalConfig
              v-if="action.type === 'start_approval' && (canMergeRows(draft.triggerType) || action.mergeApproval)"
              v-model="action.mergeApproval"
              :is-zh="isZh"
              :workflows="batchWorkflows"
              :errors="mergeErrors[idx]"
              @reload="reloadBatchWorkflows"
            />
            <div v-if="action.type === 'start_approval' && !action.mergeApproval" class="meta-rule-editor__action-config">
              <label class="meta-rule-editor__label">{{ isZh ? '审批模板' : 'Approval template' }}</label>
              <el-select v-if="approvalTemplates.length > 0" v-model="(action.config.templateId as string)" class="meta-rule-editor__select" :placeholder="isZh ? '请选择审批模板' : 'Select an approval template'" data-field="approvalTemplateId">
                <el-option value="" data-value="" :label="isZh ? '请选择审批模板' : 'Select an approval template'" />
                <el-option v-for="t in approvalTemplates" :key="t.id" :value="t.id" :data-value="t.id" :label="t.name || t.id" />
              </el-select>
              <el-input v-else v-model="(action.config.templateId as string)" type="text" :placeholder="isZh ? '审批模板 ID' : 'Approval template ID'" data-field="approvalTemplateId" />
              <label class="meta-rule-editor__label">{{ isZh ? '表单字段映射（审批字段 → 记录字段）' : 'Form-data mapping (approval field → record field)' }}</label>
              <div v-for="(pair, pidx) in (action.config.formDataMappingPairs as FieldPair[] || [])" :key="pidx" class="meta-rule-editor__field-pair">
                <el-input v-model="pair.fieldId" class="meta-rule-editor__input--sm" type="text" :placeholder="isZh ? '审批字段' : 'Approval field'" data-field="approvalMappingKey" />
                <el-select v-model="pair.value" class="meta-rule-editor__select meta-rule-editor__select--sm" :placeholder="automationLabel('condition.selectField', isZh)" data-field="approvalMappingValue">
                  <el-option value="" data-value="" :label="automationLabel('condition.selectField', isZh)" />
                  <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name" />
                </el-select>
                <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeApprovalMapping(action, pidx)">&times;</el-button>
              </div>
              <el-button size="small" class="meta-rule-editor__btn" @click="addApprovalMapping(action)">{{ automationLabel('editor.addField', isZh) }}</el-button>

              <!-- W7 approval-result writeback (optional): three source-field pickers. Type compat is a hint; the
                   currently-configured value is always preserved as a marked option (see resultWritebackFieldOptions). -->
              <label class="meta-rule-editor__label">{{ automationLabel('resultWriteback.title', isZh) }}</label>
              <div class="meta-rule-editor__hint">{{ automationLabel('resultWriteback.hint', isZh) }}</div>
              <label class="meta-rule-editor__label meta-rule-editor__label--sub">{{ automationLabel('resultWriteback.statusField', isZh) }}</label>
              <el-select v-model="action.config.resultWritebackStatusField" class="meta-rule-editor__select" :placeholder="automationLabel('resultWriteback.none', isZh)" data-field="resultWritebackStatusField">
                <el-option value="" data-value="" :label="automationLabel('resultWriteback.none', isZh)" />
                <el-option v-for="opt in resultWritebackFieldOptions('status', action.config.resultWritebackStatusField)" :key="opt.id" :value="opt.id" :data-value="opt.id" :data-marked="opt.marked || undefined" :label="opt.label" />
              </el-select>

              <!-- #5742. The 非通过结果也写回 checkbox is shown whenever ANY writeback field is mapped: it gates
                   the WHOLE backwrite (approver/completedAt included, automation-service writeApprovalResultBack),
                   so hiding it behind the status picker would leave a live key the author cannot see or edit.
                   The 审批结果 → 写入值 rows need a status field — that is the only field the mapping applies to.
                   An empty row keeps the legacy behaviour — the RAW outcome literal. -->
              <div v-if="resultWritebackAnyFieldSelected(action)" class="meta-rule-editor__writeback-outcomes" data-field="resultWritebackOutcomeValues">
                <el-checkbox
                  class="meta-rule-editor__toggle-label"
                  data-field="resultWritebackOnNonApproved"
                  :model-value="action.config.resultWritebackOnNonApproved === true"
                  @change="setResultWritebackOnNonApproved(action, $event === true)"
                >
                  {{ automationLabel('resultWriteback.onNonApproved', isZh) }}
                </el-checkbox>
                <template v-if="resultWritebackStatusFieldSelected(action)">
                <label class="meta-rule-editor__label meta-rule-editor__label--sub">{{ automationLabel('resultWriteback.outcomeValuesTitle', isZh) }}</label>
                <div class="meta-rule-editor__hint">{{ automationLabel('resultWriteback.outcomeValuesHint', isZh) }}</div>
                <div v-for="outcome in resultWritebackOutcomeRows(action)" :key="outcome" class="meta-rule-editor__field-pair">
                  <span class="meta-rule-editor__preset-label">{{ automationResultWritebackOutcomeLabel(outcome, isZh) }}</span>
                  <el-select
                    v-if="resultWritebackStatusIsSelect(action)"
                    class="meta-rule-editor__select meta-rule-editor__select--sm"
                    :model-value="resultWritebackOutcomeValue(action, outcome)"
                    :placeholder="resultWritebackRawOutcomeLabel(outcome)"
                    :data-field="`resultWritebackOutcomeValue-${outcome}`"
                    @update:model-value="setResultWritebackOutcomeValue(action, outcome, $event)"
                  >
                    <el-option value="" data-value="" :label="resultWritebackRawOutcomeLabel(outcome)" />
                    <el-option v-for="opt in resultWritebackOutcomeOptions(action, outcome)" :key="opt.value" :value="opt.value" :data-value="opt.value" :data-marked="opt.marked || undefined" :label="opt.label" />
                  </el-select>
                  <el-input
                    v-else
                    class="meta-rule-editor__input--sm"
                    type="text"
                    :model-value="resultWritebackOutcomeValue(action, outcome)"
                    :placeholder="resultWritebackRawOutcomeLabel(outcome)"
                    :data-field="`resultWritebackOutcomeValue-${outcome}`"
                    @update:model-value="setResultWritebackOutcomeValue(action, outcome, $event)"
                  />
                </div>
                </template>
              </div>

              <label class="meta-rule-editor__label meta-rule-editor__label--sub">{{ automationLabel('resultWriteback.approverField', isZh) }}</label>
              <el-select v-model="action.config.resultWritebackApproverField" class="meta-rule-editor__select" :placeholder="automationLabel('resultWriteback.none', isZh)" data-field="resultWritebackApproverField">
                <el-option value="" data-value="" :label="automationLabel('resultWriteback.none', isZh)" />
                <el-option v-for="opt in resultWritebackFieldOptions('approver', action.config.resultWritebackApproverField)" :key="opt.id" :value="opt.id" :data-value="opt.id" :data-marked="opt.marked || undefined" :label="opt.label" />
              </el-select>
              <label class="meta-rule-editor__label meta-rule-editor__label--sub">{{ automationLabel('resultWriteback.completedAtField', isZh) }}</label>
              <el-select v-model="action.config.resultWritebackCompletedAtField" class="meta-rule-editor__select" :placeholder="automationLabel('resultWriteback.none', isZh)" data-field="resultWritebackCompletedAtField">
                <el-option value="" data-value="" :label="automationLabel('resultWriteback.none', isZh)" />
                <el-option v-for="opt in resultWritebackFieldOptions('completedAt', action.config.resultWritebackCompletedAtField)" :key="opt.id" :value="opt.id" :data-value="opt.id" :data-marked="opt.marked || undefined" :label="opt.label" />
              </el-select>
            </div>

            <!-- send_email config -->
            <div v-if="action.type === 'send_email'" class="meta-rule-editor__action-config">
              <label class="meta-rule-editor__label">{{ automationLabel('actionConfig.recipients', isZh) }}</label>
              <el-input
                v-model="action.config.recipientsText"
                type="textarea"
                :rows="3"
                placeholder="ops@example.com, owner@example.com"
                data-field="emailRecipients"
              />
              <div class="meta-rule-editor__hint">{{ automationLabel('actionConfig.emailRecipientsHint', isZh) }}</div>
              <label class="meta-rule-editor__label">{{ automationLabel('actionConfig.subjectTemplate', isZh) }}</label>
              <el-input
                v-model="action.config.subjectTemplate"
                type="text"
                :placeholder="automationLabel('actionConfig.emailSubjectPlaceholder', isZh)"
                data-field="emailSubjectTemplate"
              />
              <label class="meta-rule-editor__label">{{ automationLabel('actionConfig.bodyTemplate', isZh) }}</label>
              <el-input
                v-model="action.config.bodyTemplate"
                type="textarea"
                :rows="4"
                :placeholder="automationLabel('actionConfig.emailBodyPlaceholder', isZh)"
                data-field="emailBodyTemplate"
              />
            </div>

            <!-- send_dingtalk_group_message config -->
            <div v-if="action.type === 'send_dingtalk_group_message'" class="meta-rule-editor__action-config">
              <div v-if="!action.mergeRows" class="meta-rule-editor__preset-row">
                <span class="meta-rule-editor__preset-label">{{ automationLabel('dingtalk.preset', isZh) }}</span>
                <el-button size="small" class="meta-rule-editor__btn" data-field="groupPresetForm" @click="applyGroupPreset(action, 'form_request')">{{ automationDingTalkPresetLabel('form_request', isZh) }}</el-button>
                <el-button size="small" class="meta-rule-editor__btn" data-field="groupPresetInternal" @click="applyGroupPreset(action, 'internal_process')">{{ automationDingTalkPresetLabel('internal_process', isZh) }}</el-button>
                <el-button size="small" class="meta-rule-editor__btn" data-field="groupPresetBoth" @click="applyGroupPreset(action, 'form_and_process')">{{ automationDingTalkPresetLabel('form_and_process', isZh) }}</el-button>
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.addGroups', isZh) }}</label>
              <el-select
                v-model="action.config.destinationPickerId"
                class="meta-rule-editor__select"
                :placeholder="automationLabel('dingtalk.addGroupOption', isZh)"
                data-field="dingtalkDestinationPickerId"
                @change="appendGroupDestination(action, $event)"
              >
                <el-option value="" data-value="" :label="automationLabel('dingtalk.addGroupOption', isZh)" />
                <el-option
                  v-for="destination in availableGroupDestinations(action)"
                  :key="destination.id"
                  :value="destination.id"
                  :data-value="destination.id"
                  :label="`${destination.name} · ${groupDestinationScopeLabel(destination)}`"
                />
              </el-select>
              <div class="meta-rule-editor__hint" data-field="dingtalkDestinationPickerHint">
                {{ automationLabel('dingtalk.groupsRegisteredHint', isZh) }}
              </div>
              <div
                v-if="!dingTalkDestinationsError && dingTalkDestinations.length === 0"
                class="meta-rule-editor__hint"
                data-field="dingtalkDestinationEmpty"
              >
                <div>{{ automationLabel('dingtalk.noGroupsAvailable', isZh) }}</div>
                <div class="meta-rule-editor__inline-actions">
                  <el-button
                    v-if="props.canOpenDingTalkGroupSettings === true"
                    size="small"
                    class="meta-rule-editor__btn"
                    data-field="dingtalkOpenGroupSettings"
                    @click="emit('open-dingtalk-groups')"
                  >{{ automationLabel('dingtalk.openGroupSettings', isZh) }}</el-button>
                  <el-button
                    size="small"
                    class="meta-rule-editor__btn"
                    data-field="dingtalkReloadGroups"
                    :disabled="dingTalkDestinationsReloading"
                    @click="void reloadDingTalkDestinations()"
                  >{{ automationLabel('dingtalk.reloadGroups', isZh) }}</el-button>
                </div>
              </div>
              <div
                v-if="selectedGroupDestinations(action).length"
                class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected"
              >
                <button
                  v-for="destination in selectedGroupDestinations(action)"
                  :key="destination.id"
                  class="meta-rule-editor__recipient-chip"
                  type="button"
                  :data-group-destination="destination.id"
                  @click="removeGroupDestination(action, destination.id)"
                >
                  <strong>{{ destination.label }}</strong>
                  <span>{{ destination.subtitle || destination.id }}</span>
                  <em>{{ automationLabel('dingtalk.remove', isZh) }}</em>
                </button>
              </div>
              <div v-if="dingTalkDestinationsError" class="meta-rule-editor__hint">{{ dingTalkDestinationsError }}</div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.recordGroupFieldPaths', isZh) }}</label>
              <el-input
                v-model="action.config.destinationFieldPath"
                type="text"
                placeholder="record.opsDestinationId, record.escalationDestinationIds"
                data-field="dingtalkDestinationFieldPath"
              />
              <div class="meta-rule-editor__hint" data-field="dingtalkDestinationFieldPathHint">
                {{ automationLabel('dingtalk.recordGroupFieldPathHint', isZh) }}
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.pickGroupField', isZh) }}</label>
              <el-select
                :model-value="''"
                class="meta-rule-editor__select"
                :placeholder="automationLabel('dingtalk.pickFieldOption', isZh)"
                data-field="dingtalkDestinationFieldSelect"
                @change="appendGroupDestinationFieldPath(action, $event)"
              >
                <el-option value="" data-value="" :label="automationLabel('dingtalk.pickFieldOption', isZh)" />
                <el-option v-for="field in groupDestinationCandidateFields" :key="field.id" :value="field.id" :data-value="field.id" :label="field.name" />
              </el-select>
              <div
                v-if="selectedGroupDestinationFields(action).length"
                class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected"
              >
                <button
                  v-for="field in selectedGroupDestinationFields(action)"
                  :key="field.id"
                  class="meta-rule-editor__recipient-chip"
                  type="button"
                  :data-group-destination-field="field.id"
                  @click="removeGroupDestinationFieldPath(action, field.id)"
                >
                  <strong>{{ field.label }}</strong>
                  <span>{{ field.id }}</span>
                  <em>{{ automationLabel('dingtalk.remove', isZh) }}</em>
                </button>
              </div>
              <div
                v-for="warning in groupDestinationFieldPathWarnings(action.config.destinationFieldPath)"
                :key="`group-destination-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
            </div>
            <div v-if="action.type === 'send_dingtalk_group_message' && !action.mergeRows" class="meta-rule-editor__action-config">
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.titleTemplate', isZh) }}</label>
              <el-input
                v-model="action.config.titleTemplate"
                type="text"
                :placeholder="automationLabel('dingtalk.titleTemplatePlaceholder', isZh)"
                data-field="dingtalkTitleTemplate"
              />
              <div
                v-for="warning in templateSyntaxWarnings(action.config.titleTemplate)"
                :key="`group-title-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <div class="meta-rule-editor__token-row">
                <span class="meta-rule-editor__preset-label">{{ automationLabel('dingtalk.templateTokens', isZh) }}</span>
                <el-button
                  v-for="token in DINGTALK_TITLE_TEMPLATE_TOKENS"
                  :key="token.key"
                  size="small"
                  class="meta-rule-editor__btn"
                  :data-field="`groupTitleToken-${token.key}`"
                  @click="appendGroupTemplateToken(action, 'titleTemplate', token.value)"
                >
                  {{ dingTalkTemplateTokenLabel(token, isZh) }}
                </el-button>
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.bodyTemplate', isZh) }}</label>
              <el-input
                v-model="action.config.bodyTemplate"
                type="textarea"
                :rows="4"
                :placeholder="automationLabel('dingtalk.bodyTemplatePlaceholder', isZh)"
                data-field="dingtalkBodyTemplate"
              />
              <div
                v-for="warning in templateSyntaxWarnings(action.config.bodyTemplate)"
                :key="`group-body-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <div class="meta-rule-editor__token-row">
                <span class="meta-rule-editor__preset-label">{{ automationLabel('dingtalk.templateTokens', isZh) }}</span>
                <el-button
                  v-for="token in DINGTALK_BODY_TEMPLATE_TOKENS"
                  :key="token.key"
                  size="small"
                  class="meta-rule-editor__btn"
                  :data-field="`groupBodyToken-${token.key}`"
                  @click="appendGroupTemplateToken(action, 'bodyTemplate', token.value, true)"
                >
                  {{ dingTalkTemplateTokenLabel(token, isZh) }}
                </el-button>
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.publicFormView', isZh) }}</label>
              <el-select
                v-model="action.config.publicFormViewId"
                class="meta-rule-editor__select"
                :placeholder="automationLabel('dingtalk.noPublicFormLinkOption', isZh)"
                data-field="publicFormViewId"
              >
                <el-option value="" data-value="" :label="automationLabel('dingtalk.noPublicFormLinkOption', isZh)" />
                <el-option v-for="view in formViews" :key="view.id" :value="view.id" :data-value="view.id" :label="view.name" />
              </el-select>
              <div
                v-for="warning in publicFormLinkWarnings(action.config.publicFormViewId, true)"
                :key="`group-public-form-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <template
                v-for="accessState in [publicFormAccessState(action.config.publicFormViewId)]"
                :key="`group-public-form-access-${idx}-${accessState.level}`"
              >
                <div
                  v-if="accessState.hasSelection"
                  class="meta-rule-editor__hint meta-rule-editor__access-summary"
                  :class="`meta-rule-editor__access-summary--${accessState.level}`"
                  :data-field="`groupPublicFormAccessSummary-${idx}`"
                  :data-access-level="accessState.level"
                >
                  <strong>{{ automationLabel('dingtalk.publicFormAccess', isZh) }}:</strong> {{ accessState.summary }}
                </div>
                <div
                  v-if="accessState.hasSelection"
                  class="meta-rule-editor__hint meta-rule-editor__access-audience"
                  :data-field="`groupPublicFormAudienceSummary-${idx}`"
                >
                  <strong>{{ automationLabel('dingtalk.allowedAudience', isZh) }}:</strong> {{ accessState.audienceSummary }}
                </div>
              </template>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.internalProcessingView', isZh) }}</label>
              <el-select
                v-model="action.config.internalViewId"
                class="meta-rule-editor__select"
                :placeholder="automationLabel('dingtalk.noInternalLinkOption', isZh)"
                data-field="internalViewId"
              >
                <el-option value="" data-value="" :label="automationLabel('dingtalk.noInternalLinkOption', isZh)" />
                <el-option v-for="view in internalViews" :key="view.id" :value="view.id" :data-value="view.id" :label="view.name" />
              </el-select>
              <div
                v-for="warning in internalViewLinkWarnings(action.config.internalViewId)"
                :key="`group-internal-view-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <div class="meta-rule-editor__preview" data-field="groupMessageSummary">
                <div class="meta-rule-editor__preview-title">{{ automationLabel('dingtalk.messageSummary', isZh) }}</div>
                <div><strong>{{ automationLabel('dingtalk.groups', isZh) }}:</strong> {{ dingTalkGroupSummary(action) }}</div>
                <div><strong>{{ automationLabel('dingtalk.recordGroups', isZh) }}:</strong> {{ groupDestinationFieldPathSummary(action.config.destinationFieldPath) }}</div>
                <div><strong>{{ automationLabel('dingtalk.titleTemplate', isZh) }}:</strong> {{ templatePreviewText(action.config.titleTemplate, automationLabel('dingtalk.noTitleTemplate', isZh)) }}</div>
                <div class="meta-rule-editor__preview-body"><strong>{{ automationLabel('dingtalk.bodyTemplate', isZh) }}:</strong> {{ templatePreviewText(action.config.bodyTemplate, automationLabel('dingtalk.noBodyTemplate', isZh)) }}</div>
                <div class="meta-rule-editor__preview-line">
                  <span><strong>{{ automationLabel('dingtalk.renderedTitle', isZh) }}:</strong> {{ renderedTemplateExample(action.config.titleTemplate, automationLabel('dingtalk.noRenderedTitle', isZh)) }}</span>
                  <el-button
                    size="small"
                    round
                    class="meta-rule-editor__copy-btn"
                    :data-field="`groupRenderedTitleCopy-${idx}`"
                    @click="copyPreviewText(`group-title-${idx}`, renderedTemplateExample(action.config.titleTemplate, ''))"
                  >
                    {{ copiedPreviewKey === `group-title-${idx}` ? automationLabel('dingtalk.copied', isZh) : automationLabel('dingtalk.copy', isZh) }}
                  </el-button>
                </div>
                <div class="meta-rule-editor__preview-line meta-rule-editor__preview-body">
                  <span><strong>{{ automationLabel('dingtalk.renderedBody', isZh) }}:</strong> {{ renderedTemplateExample(action.config.bodyTemplate, automationLabel('dingtalk.noRenderedBody', isZh)) }}</span>
                  <el-button
                    size="small"
                    round
                    class="meta-rule-editor__copy-btn"
                    :data-field="`groupRenderedBodyCopy-${idx}`"
                    @click="copyPreviewText(`group-body-${idx}`, renderedTemplateExample(action.config.bodyTemplate, ''))"
                  >
                    {{ copiedPreviewKey === `group-body-${idx}` ? automationLabel('dingtalk.copied', isZh) : automationLabel('dingtalk.copy', isZh) }}
                  </el-button>
                </div>
                <div><strong>{{ automationLabel('dingtalk.publicForm', isZh) }}:</strong> {{ viewSummaryName(action.config.publicFormViewId, automationLabel('dingtalk.noPublicFormLink', isZh)) }}</div>
                <div><strong>{{ automationLabel('dingtalk.publicFormAccess', isZh) }}:</strong> {{ publicFormAccessState(action.config.publicFormViewId).summary }}</div>
                <div><strong>{{ automationLabel('dingtalk.allowedAudience', isZh) }}:</strong> {{ publicFormAccessState(action.config.publicFormViewId).audienceSummary }}</div>
                <div><strong>{{ automationLabel('dingtalk.internalProcessing', isZh) }}:</strong> {{ viewSummaryName(action.config.internalViewId, automationLabel('dingtalk.noInternalLink', isZh)) }}</div>
              </div>
            </div>

            <!-- send_dingtalk_approval_card (A-2b): no inputs — recipient fixed from the event -->
            <div v-if="action.type === 'send_dingtalk_approval_card'" class="meta-rule-editor__action-config">
              <div class="meta-rule-editor__hint" data-field="approvalCardHint">
                {{ isZh
                  ? '发送带「查看并处理」按钮的钉钉审批卡片给该待办的受理人。收件人固定来自审批待办事件（不可手填）；卡片只含标题/编号等元数据，深链仅携带投递 ID 与签名令牌。仅可用于「当产生新审批待办时」触发器；未绑定钉钉的受理人记录为 skipped，不会猜测映射。'
                  : 'Sends a DingTalk approval card with a 查看并处理 button to the pending task\'s assignee. The recipient is FIXED from the approval-task event (never author-supplied); the card carries metadata only and the deep link holds just the delivery id + signed token. Only valid on the approval.task_created trigger; unbound recipients are recorded as skipped — mappings are never guessed.' }}
              </div>
            </div>

            <!-- send_dingtalk_person_message config -->
            <div v-if="action.type === 'send_dingtalk_person_message'" class="meta-rule-editor__action-config">
              <div v-if="!action.mergeRows" class="meta-rule-editor__preset-row">
                <span class="meta-rule-editor__preset-label">{{ automationLabel('dingtalk.preset', isZh) }}</span>
                <el-button size="small" class="meta-rule-editor__btn" data-field="personPresetForm" @click="applyPersonPreset(action, 'form_request')">{{ automationDingTalkPresetLabel('form_request', isZh) }}</el-button>
                <el-button size="small" class="meta-rule-editor__btn" data-field="personPresetInternal" @click="applyPersonPreset(action, 'internal_process')">{{ automationDingTalkPresetLabel('internal_process', isZh) }}</el-button>
                <el-button size="small" class="meta-rule-editor__btn" data-field="personPresetBoth" @click="applyPersonPreset(action, 'form_and_process')">{{ automationDingTalkPresetLabel('form_and_process', isZh) }}</el-button>
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.searchUsersOrGroups', isZh) }}</label>
              <el-input
                v-model="action.config.userIdsSearch"
                type="text"
                :placeholder="automationLabel('dingtalk.searchUsersOrGroupsPlaceholder', isZh)"
                data-field="dingtalkPersonUserSearch"
                @input="void loadPersonRecipientSuggestions(idx, action)"
              />
              <div v-if="personRecipientLoading[idx]" class="meta-rule-editor__hint">{{ automationLabel('dingtalk.searchingUsersOrGroups', isZh) }}</div>
              <div v-else-if="personRecipientErrors[idx]" class="meta-rule-editor__hint meta-rule-editor__hint--error">{{ personRecipientErrors[idx] }}</div>
              <div v-else-if="availablePersonRecipientSuggestions(idx, action).length" class="meta-rule-editor__recipient-list">
                <button
                  v-for="candidate in availablePersonRecipientSuggestions(idx, action)"
                  :key="personRecipientCandidateKey(candidate)"
                  class="meta-rule-editor__recipient-option"
                  type="button"
                  :disabled="isInactivePersonRecipientCandidate(candidate)"
                  :data-person-recipient-suggestion="personRecipientCandidateKey(candidate)"
                  @click="addPersonRecipient(action, candidate, idx)"
                >
                  <strong>{{ candidate.label }}</strong>
                  <span>{{ candidate.subtitle || candidate.subjectId }}</span>
                  <span>{{ personRecipientSubjectLabel(candidate) }}</span>
                  <span v-if="candidate.accessLevel">{{ personRecipientAccessLabel(candidate.accessLevel) }}</span>
                  <span v-if="personRecipientDingTalkStatusLabel(candidate.subjectType, candidate)">{{ personRecipientDingTalkStatusLabel(candidate.subjectType, candidate) }}</span>
                  <span v-if="isInactivePersonRecipientCandidate(candidate)">{{ automationLabel('dingtalk.inactiveUsersCannotBeAdded', isZh) }}</span>
                </button>
              </div>
              <div v-else-if="typeof action.config.userIdsSearch === 'string' && action.config.userIdsSearch.trim()" class="meta-rule-editor__hint" data-field="dingtalkPersonNoMatch">
                <div>{{ automationLabel('dingtalk.noMatchingUsersOrGroups', isZh) }}</div>
                <div data-field="dingtalkPersonSearchScopeHint">{{ automationLabel('dingtalk.recipientSearchScopeHint', isZh) }}</div>
              </div>
              <div v-if="selectedPersonRecipients(action).length" class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected">
                <button
                  v-for="recipient in selectedPersonRecipients(action)"
                  :key="recipient.id"
                  class="meta-rule-editor__recipient-chip"
                  type="button"
                  :data-person-recipient="recipient.id"
                  @click="removePersonRecipient(action, recipient.id)"
                >
                  <strong v-if="recipient.named" data-field="dingtalkPersonRecipientName">{{ recipient.label }}</strong>
                  <span>{{ recipient.subtitle || recipient.id }}</span>
                  <span v-if="recipient.outsideMemberList" class="meta-rule-editor__recipient-badge" data-field="dingtalkPersonRecipientOutsideMemberList">{{ automationLabel('dingtalk.recipientOutsideMemberList', isZh) }}</span>
                  <span v-if="recipient.stateLabel" class="meta-rule-editor__recipient-badge" data-field="dingtalkPersonRecipientState" :data-state="recipient.state">{{ recipient.stateLabel }}</span>
                  <span v-else-if="personRecipientDingTalkStatusLabel('user', recipient)">{{ personRecipientDingTalkStatusLabel('user', recipient) }}</span>
                  <em>{{ automationLabel('dingtalk.remove', isZh) }}</em>
                </button>
              </div>
              <div
                v-if="selectedPersonNotLinkedSummary(action)"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
                data-field="dingtalkPersonNotLinkedSummary"
              >{{ selectedPersonNotLinkedSummary(action) }}</div>
              <div v-if="selectedPersonRecipientGroups(action).length" class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected">
                <button
                  v-for="group in selectedPersonRecipientGroups(action)"
                  :key="group.id"
                  class="meta-rule-editor__recipient-chip"
                  type="button"
                  :data-person-member-group="group.id"
                  @click="removePersonRecipientGroup(action, group.id)"
                >
                  <strong>{{ group.label }}</strong>
                  <span>{{ group.subtitle || group.id }}</span>
                  <span v-if="personRecipientDingTalkStatusLabel('member-group', group)">{{ personRecipientDingTalkStatusLabel('member-group', group) }}</span>
                  <em>{{ automationLabel('dingtalk.remove', isZh) }}</em>
                </button>
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.localUserIds', isZh) }}</label>
              <el-input
                v-model="action.config.userIdsText"
                type="textarea"
                :rows="3"
                :placeholder="automationLabel('dingtalk.localUserIdsPlaceholder', isZh)"
                data-field="dingtalkPersonUserIds"
                @blur="onPersonRecipientIdsBlur(action)"
              />
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.memberGroupIds', isZh) }}</label>
              <el-input
                v-model="action.config.memberGroupIdsText"
                type="textarea"
                :rows="2"
                :placeholder="automationLabel('dingtalk.memberGroupIdsPlaceholder', isZh)"
                data-field="dingtalkPersonMemberGroupIds"
              />
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.recordRecipientFieldPaths', isZh) }}</label>
              <el-input
                v-model="action.config.recipientFieldPath"
                type="text"
                :placeholder="automationLabel('dingtalk.recordRecipientFieldPathPlaceholder', isZh)"
                data-field="dingtalkPersonRecipientFieldPath"
              />
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.pickRecipientField', isZh) }}</label>
              <el-select
                :model-value="''"
                class="meta-rule-editor__select"
                :placeholder="automationLabel('dingtalk.chooseUserFieldOption', isZh)"
                data-field="dingtalkPersonRecipientFieldSelect"
                @change="appendRecipientFieldPath(action, $event)"
              >
                <el-option value="" data-value="" :label="automationLabel('dingtalk.chooseUserFieldOption', isZh)" />
                <el-option
                  v-for="field in recipientCandidateFields"
                  :key="field.id"
                  :value="field.id"
                  :data-value="field.id"
                  :label="`${field.name} (record.${field.id})`"
                />
              </el-select>
              <div
                v-if="selectedRecipientFields(action).length"
                class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected"
              >
                <button
                  v-for="field in selectedRecipientFields(action)"
                  :key="field.id"
                  class="meta-rule-editor__recipient-chip"
                  type="button"
                  :data-field-recipient="field.id"
                  @click="removeRecipientFieldPath(action, field.id)"
                >
                  <strong>{{ field.label }}</strong>
                  <em>{{ automationLabel('dingtalk.remove', isZh) }}</em>
                </button>
              </div>
              <div
                v-for="warning in recipientFieldPathWarnings(action.config.recipientFieldPath)"
                :key="`person-recipient-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <div class="meta-rule-editor__hint">
                {{ automationLabel('dingtalk.recordRecipientFieldPathHint', isZh) }}
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.recordMemberGroupFieldPaths', isZh) }}</label>
              <el-input
                v-model="action.config.memberGroupRecipientFieldPath"
                type="text"
                :placeholder="automationLabel('dingtalk.recordMemberGroupFieldPathPlaceholder', isZh)"
                data-field="dingtalkPersonMemberGroupRecipientFieldPath"
              />
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.pickMemberGroupField', isZh) }}</label>
              <el-select
                :model-value="''"
                class="meta-rule-editor__select"
                :placeholder="automationLabel('dingtalk.chooseMemberGroupFieldOption', isZh)"
                data-field="dingtalkPersonMemberGroupRecipientFieldSelect"
                @change="appendMemberGroupRecipientFieldPath(action, $event)"
              >
                <el-option value="" data-value="" :label="automationLabel('dingtalk.chooseMemberGroupFieldOption', isZh)" />
                <el-option
                  v-for="field in memberGroupRecipientCandidateFields"
                  :key="field.id"
                  :value="field.id"
                  :data-value="field.id"
                  :label="`${field.name} (record.${field.id})`"
                />
              </el-select>
              <div
                v-if="selectedMemberGroupRecipientFields(action).length"
                class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected"
              >
                <button
                  v-for="field in selectedMemberGroupRecipientFields(action)"
                  :key="field.id"
                  class="meta-rule-editor__recipient-chip"
                  type="button"
                  :data-member-group-recipient-field="field.id"
                  @click="removeMemberGroupRecipientFieldPath(action, field.id)"
                >
                  <strong>{{ field.label }}</strong>
                  <em>{{ automationLabel('dingtalk.remove', isZh) }}</em>
                </button>
              </div>
              <div
                v-for="warning in memberGroupRecipientFieldPathWarnings(action.config.memberGroupRecipientFieldPath)"
                :key="`person-member-group-recipient-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <div class="meta-rule-editor__hint">
                {{ automationLabel('dingtalk.recordMemberGroupFieldPathHint', isZh) }}
              </div>
            </div>
            <div v-if="action.type === 'send_dingtalk_person_message' && !action.mergeRows" class="meta-rule-editor__action-config">
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.titleTemplate', isZh) }}</label>
              <el-input
                v-model="action.config.titleTemplate"
                type="text"
                :placeholder="automationLabel('dingtalk.titleTemplatePlaceholder', isZh)"
                data-field="dingtalkPersonTitleTemplate"
              />
              <div
                v-for="warning in templateSyntaxWarnings(action.config.titleTemplate)"
                :key="`person-title-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <div class="meta-rule-editor__token-row">
                <span class="meta-rule-editor__preset-label">{{ automationLabel('dingtalk.templateTokens', isZh) }}</span>
                <el-button
                  v-for="token in DINGTALK_TITLE_TEMPLATE_TOKENS"
                  :key="token.key"
                  size="small"
                  class="meta-rule-editor__btn"
                  :data-field="`personTitleToken-${token.key}`"
                  @click="appendPersonTemplateToken(action, 'titleTemplate', token.value)"
                >
                  {{ dingTalkTemplateTokenLabel(token, isZh) }}
                </el-button>
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.bodyTemplate', isZh) }}</label>
              <el-input
                v-model="action.config.bodyTemplate"
                type="textarea"
                :rows="4"
                :placeholder="automationLabel('dingtalk.bodyTemplatePlaceholder', isZh)"
                data-field="dingtalkPersonBodyTemplate"
              />
              <div
                v-for="warning in templateSyntaxWarnings(action.config.bodyTemplate)"
                :key="`person-body-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <div class="meta-rule-editor__token-row">
                <span class="meta-rule-editor__preset-label">{{ automationLabel('dingtalk.templateTokens', isZh) }}</span>
                <el-button
                  v-for="token in DINGTALK_BODY_TEMPLATE_TOKENS"
                  :key="token.key"
                  size="small"
                  class="meta-rule-editor__btn"
                  :data-field="`personBodyToken-${token.key}`"
                  @click="appendPersonTemplateToken(action, 'bodyTemplate', token.value, true)"
                >
                  {{ dingTalkTemplateTokenLabel(token, isZh) }}
                </el-button>
              </div>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.publicFormView', isZh) }}</label>
              <el-select
                v-model="action.config.publicFormViewId"
                class="meta-rule-editor__select"
                :placeholder="automationLabel('dingtalk.noPublicFormLinkOption', isZh)"
                data-field="dingtalkPersonPublicFormViewId"
              >
                <el-option value="" data-value="" :label="automationLabel('dingtalk.noPublicFormLinkOption', isZh)" />
                <el-option v-for="view in formViews" :key="view.id" :value="view.id" :data-value="view.id" :label="view.name" />
              </el-select>
              <div
                v-for="warning in publicFormLinkWarnings(action.config.publicFormViewId, true)"
                :key="`person-public-form-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <template
                v-for="accessState in [publicFormAccessState(action.config.publicFormViewId)]"
                :key="`person-public-form-access-${idx}-${accessState.level}`"
              >
                <div
                  v-if="accessState.hasSelection"
                  class="meta-rule-editor__hint meta-rule-editor__access-summary"
                  :class="`meta-rule-editor__access-summary--${accessState.level}`"
                  :data-field="`personPublicFormAccessSummary-${idx}`"
                  :data-access-level="accessState.level"
                >
                  <strong>{{ automationLabel('dingtalk.publicFormAccess', isZh) }}:</strong> {{ accessState.summary }}
                </div>
                <div
                  v-if="accessState.hasSelection"
                  class="meta-rule-editor__hint meta-rule-editor__access-audience"
                  :data-field="`personPublicFormAudienceSummary-${idx}`"
                >
                  <strong>{{ automationLabel('dingtalk.allowedAudience', isZh) }}:</strong> {{ accessState.audienceSummary }}
                </div>
              </template>
              <label class="meta-rule-editor__label">{{ automationLabel('dingtalk.internalProcessingView', isZh) }}</label>
              <el-select
                v-model="action.config.internalViewId"
                class="meta-rule-editor__select"
                :placeholder="automationLabel('dingtalk.noInternalLinkOption', isZh)"
                data-field="dingtalkPersonInternalViewId"
              >
                <el-option value="" data-value="" :label="automationLabel('dingtalk.noInternalLinkOption', isZh)" />
                <el-option v-for="view in internalViews" :key="view.id" :value="view.id" :data-value="view.id" :label="view.name" />
              </el-select>
              <div
                v-for="warning in internalViewLinkWarnings(action.config.internalViewId)"
                :key="`person-internal-view-${warning}`"
                class="meta-rule-editor__hint meta-rule-editor__hint--warning"
              >
                {{ warning }}
              </div>
              <div class="meta-rule-editor__preview" data-field="personMessageSummary">
                <div class="meta-rule-editor__preview-title">{{ automationLabel('dingtalk.messageSummary', isZh) }}</div>
                <div><strong>{{ automationLabel('dingtalk.recipients', isZh) }}:</strong> {{ personRecipientSummary(action) }}</div>
                <div><strong>{{ automationLabel('dingtalk.recordRecipients', isZh) }}:</strong> {{ recipientFieldPathSummary(action.config.recipientFieldPath) }}</div>
                <div><strong>{{ automationLabel('dingtalk.recordMemberGroups', isZh) }}:</strong> {{ memberGroupRecipientFieldPathSummary(action.config.memberGroupRecipientFieldPath) }}</div>
                <div><strong>{{ automationLabel('dingtalk.titleTemplate', isZh) }}:</strong> {{ templatePreviewText(action.config.titleTemplate, automationLabel('dingtalk.noTitleTemplate', isZh)) }}</div>
                <div class="meta-rule-editor__preview-body"><strong>{{ automationLabel('dingtalk.bodyTemplate', isZh) }}:</strong> {{ templatePreviewText(action.config.bodyTemplate, automationLabel('dingtalk.noBodyTemplate', isZh)) }}</div>
                <div class="meta-rule-editor__preview-line">
                  <span><strong>{{ automationLabel('dingtalk.renderedTitle', isZh) }}:</strong> {{ renderedTemplateExample(action.config.titleTemplate, automationLabel('dingtalk.noRenderedTitle', isZh)) }}</span>
                  <el-button
                    size="small"
                    round
                    class="meta-rule-editor__copy-btn"
                    :data-field="`personRenderedTitleCopy-${idx}`"
                    @click="copyPreviewText(`person-title-${idx}`, renderedTemplateExample(action.config.titleTemplate, ''))"
                  >
                    {{ copiedPreviewKey === `person-title-${idx}` ? automationLabel('dingtalk.copied', isZh) : automationLabel('dingtalk.copy', isZh) }}
                  </el-button>
                </div>
                <div class="meta-rule-editor__preview-line meta-rule-editor__preview-body">
                  <span><strong>{{ automationLabel('dingtalk.renderedBody', isZh) }}:</strong> {{ renderedTemplateExample(action.config.bodyTemplate, automationLabel('dingtalk.noRenderedBody', isZh)) }}</span>
                  <el-button
                    size="small"
                    round
                    class="meta-rule-editor__copy-btn"
                    :data-field="`personRenderedBodyCopy-${idx}`"
                    @click="copyPreviewText(`person-body-${idx}`, renderedTemplateExample(action.config.bodyTemplate, ''))"
                  >
                    {{ copiedPreviewKey === `person-body-${idx}` ? automationLabel('dingtalk.copied', isZh) : automationLabel('dingtalk.copy', isZh) }}
                  </el-button>
                </div>
                <div><strong>{{ automationLabel('dingtalk.publicForm', isZh) }}:</strong> {{ viewSummaryName(action.config.publicFormViewId, automationLabel('dingtalk.noPublicFormLink', isZh)) }}</div>
                <div><strong>{{ automationLabel('dingtalk.publicFormAccess', isZh) }}:</strong> {{ publicFormAccessState(action.config.publicFormViewId).summary }}</div>
                <div><strong>{{ automationLabel('dingtalk.allowedAudience', isZh) }}:</strong> {{ publicFormAccessState(action.config.publicFormViewId).audienceSummary }}</div>
                <div><strong>{{ automationLabel('dingtalk.internalProcessing', isZh) }}:</strong> {{ viewSummaryName(action.config.internalViewId, automationLabel('dingtalk.noInternalLink', isZh)) }}</div>
              </div>
            </div>

            <!-- R-69 1b-iii run_integration_job config: DRY RUN ONLY. Job kind is the closed set (pipeline shown,
                 not selectable yet), the apply mode is a fixed display (no other mode is authorable), the timeout
                 is in whole minutes (≤ 55, default 30). Save blocks mirror the checks of the server gate a client
                 can decide (the pure validators, byte parity pinned in core-backend, and the switch as the session
                 feature reports it); the project-sheet registry and the creator's tenant stay the server's answer.
                 R-69 I6d: EXACTLY ONE project per rule — the project this sheet is registered to (the server's
                 rule-sheet guard, register R-90). A loaded rule that lists several is shown whole and blocks save.
                 R-69 I6d fix round 2 (F2): the job is its rule's ONLY action — no action is added beside it, and a
                 loaded rule that has others is shown whole and blocks save until they are removed. -->
            <div v-if="action.type === 'run_integration_job'" class="meta-rule-editor__action-config" data-action-config="run_integration_job">
              <div class="meta-rule-editor__hint meta-rule-editor__hint--warning" data-field="rij-dry-run-hint">
                {{ isZh
                  ? '仅预演：按计划对本表登记的项目做备料拉取的预演，不写入任何业务数据；需定时（Cron）触发器并声明时区。'
                  : 'Dry run only: runs the stock-prep pull as a dry run for the project this sheet is registered to, on schedule, and writes no business data. Needs a scheduled (cron) trigger with a timezone.' }}
              </div>
              <div class="meta-rule-editor__hint" data-field="rij-sole-action-hint">
                {{ isZh
                  ? '此动作必须是规则里唯一的动作：带有它的规则不能再添加其他动作。'
                  : 'This action is the only action of its rule: a rule that has it takes no other action.' }}
              </div>
              <label class="meta-rule-editor__label">{{ isZh ? '任务种类' : 'Job kind' }}</label>
              <el-select v-model="(action.config.rijKind as string)" class="meta-rule-editor__select" data-field="rijKind">
                <el-option
                  v-for="kind in RUN_INTEGRATION_JOB_KINDS"
                  :key="kind"
                  :value="kind"
                  :data-value="kind"
                  :disabled="kind !== RUN_INTEGRATION_JOB_AUTHORABLE_KIND"
                  :label="kind === RUN_INTEGRATION_JOB_AUTHORABLE_KIND
                    ? (isZh ? '备料拉取（stock_prep_pull）' : 'Stock-prep pull (stock_prep_pull)')
                    : (isZh ? '管道（pipeline，暂不可用）' : 'Pipeline (pipeline, not available yet)')"
                />
              </el-select>
              <label class="meta-rule-editor__label" data-field="rij-project-label">
                {{ isZh ? '项目号（恰一个：本表登记的项目）' : 'Project number (exactly one: the project this sheet is registered to)' }}
              </label>
              <el-input
                v-model="(action.config.rijProjectNosText as string)"
                type="textarea"
                :rows="3"
                class="meta-rule-editor__input"
                data-field="rijProjectNosText"
              />
              <div class="meta-rule-editor__hint" data-field="rij-single-project-hint">
                {{ isZh
                  ? '一条规则只拉取一个项目：填写本表登记的那个项目号。其他项目请在各自的项目表上各建一条规则。'
                  : 'One rule pulls one project: enter the project number this sheet is registered to. Every other project gets its own rule on its own project sheet.' }}
              </div>
              <label class="meta-rule-editor__label">{{ isZh ? '应用方式' : 'Apply mode' }}</label>
              <div class="meta-rule-editor__hint" data-field="rijApplyMode" :data-value="RUN_INTEGRATION_JOB_AUTHORABLE_APPLY_MODE">
                {{ isZh ? '仅预演（dry_run_only）' : 'Dry run only (dry_run_only)' }}
              </div>
              <label class="meta-rule-editor__label">
                {{ isZh ? `超时（分钟，1–${RUN_INTEGRATION_JOB_TIMEOUT_MAX_MINUTES}）` : `Timeout (minutes, 1–${RUN_INTEGRATION_JOB_TIMEOUT_MAX_MINUTES})` }}
              </label>
              <el-input
                v-model="(action.config.rijTimeoutMinutes as number | string)"
                type="number"
                :min="1"
                :max="RUN_INTEGRATION_JOB_TIMEOUT_MAX_MINUTES"
                class="meta-rule-editor__input"
                data-field="rijTimeoutMinutes"
              />
            </div>

            <MetaAutomationReadStepConfig
              v-if="action.type === 'call_connection' || action.type === 'transform_records'"
              :type="action.type"
              :config="action.config"
              v-bind="readStepProps(idx, action.config)"
              @rename-step="onProducerRename(action.config, $event)"
              @rename-row-column="onRowColumnRename"
            />

            <!-- lock_record config -->
            <div v-if="action.type === 'lock_record'" class="meta-rule-editor__action-config">
              <el-checkbox
                class="meta-rule-editor__toggle-label"
                :model-value="action.config.locked === true"
                @update:model-value="action.config.locked = $event === true"
              >
                {{ automationLabel('actionConfig.lockRecord', isZh) }}
              </el-checkbox>
            </div>

            <!-- delete_record config (T0-3): authors the same-base trigger-record delete; acknowledgement is
                 UI-only. A config LOADED with the cross-base triple keeps it (#5739 泛化) and switches the
                 warning + ack to the cross-base wording, with the ack re-asked. -->
            <div v-if="action.type === 'delete_record'" class="meta-rule-editor__action-config" data-action-config="delete_record">
              <div class="meta-rule-editor__hint meta-rule-editor__hint--warning" data-field="deleteRecordWarning">
                {{ automationLabel(crossBaseTargets[action.draftId] ? 'actionConfig.deleteRecordWarningCrossBase' : 'actionConfig.deleteRecordWarning', isZh) }}
              </div>
              <el-checkbox
                class="meta-rule-editor__toggle-label"
                data-field="deleteRecordAck"
                :model-value="isDeleteRecordAcknowledged(action)"
                @change="setDeleteRecordAcknowledged(action, $event === true)"
              >
                {{ automationLabel(crossBaseTargets[action.draftId] ? 'actionConfig.deleteRecordAckCrossBase' : 'actionConfig.deleteRecordAck', isZh) }}
              </el-checkbox>
            </div>

            <!-- wait_for_callback config (A6-2: info-only, ZERO params — the suspend point; no
                 webhook-URL / timer / manual-task fields. An admin resumes from the runs detail.) -->
            <div v-if="action.type === 'wait_for_callback'" class="meta-rule-editor__action-config" data-action-config="wait_for_callback">
              <div class="meta-rule-editor__hint" data-field="wait-for-callback-hint">{{ automationLabel('actionConfig.waitForCallbackHint', isZh) }}</div>
            </div>

            <!-- A6-3-2a condition_branch builder (form-based; no canvas / BPMN vocab per design-lock §10) -->
            <div v-if="action.type === 'condition_branch'" class="meta-rule-editor__action-config" data-action-config="condition_branch">
              <div v-if="action.config.branchUnsupportedReason" class="meta-rule-editor__alert" data-field="condition-branch-readonly">
                {{ automationLabel('conditionBranch.readOnly', isZh) }}
              </div>
              <template v-else>
                <div class="meta-rule-editor__hint">{{ automationLabel(conditionBranchHintKey, isZh) }}</div>
                <div v-for="(branch, bIdx) in action.config.branches" :key="bIdx" class="meta-rule-editor__branch" :data-branch-index="bIdx">
                  <div class="meta-rule-editor__branch-header">
                    <el-input v-model="branch.key" class="meta-rule-editor__input--sm" :placeholder="automationLabel('conditionBranch.key', isZh)" data-field="branch-key" />
                    <el-input v-model="branch.label" class="meta-rule-editor__input--sm" :placeholder="automationLabel('conditionBranch.label', isZh)" data-field="branch-label" />
                    <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" data-action="remove-branch" @click="removeBranch(action, bIdx)">&times;</el-button>
                  </div>
                  <div v-if="branch.conditions.length > 1" class="meta-rule-editor__conjunction">
                    <el-button size="small" class="meta-rule-editor__toggle-btn" :class="{ 'meta-rule-editor__toggle-btn--active': branch.conjunction === 'AND' }" :type="branch.conjunction === 'AND' ? 'primary' : 'default'" @click="branch.conjunction = 'AND'">{{ automationLabel('condition.and', isZh) }}</el-button>
                    <el-button size="small" class="meta-rule-editor__toggle-btn" :class="{ 'meta-rule-editor__toggle-btn--active': branch.conjunction === 'OR' }" :type="branch.conjunction === 'OR' ? 'primary' : 'default'" @click="branch.conjunction = 'OR'">{{ automationLabel('condition.or', isZh) }}</el-button>
                  </div>
                  <template v-for="(cond, cIdx) in branch.conditions" :key="cIdx">
                    <div class="meta-rule-editor__condition-row" :data-branch-condition-index="cIdx">
                      <!-- 客户反馈 2026-09-24 #4b: the same field → operator → typed value row as the rule-level
                           conditions (was a bare text box whose values were saved as strings). -->
                      <el-select :model-value="cond.fieldId" class="meta-rule-editor__select meta-rule-editor__select--sm" :placeholder="automationLabel('condition.selectField', isZh)" data-condition-field="" @change="onConditionFieldChange(cond, $event)">
                        <el-option value="" data-value="" :label="automationLabel('condition.selectField', isZh)" />
                        <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name">
                          <span class="meta-rule-editor__field-option-name">{{ f.name }}</span>
                          <span class="meta-rule-editor__field-type-hint" data-field-type-hint="">{{ fieldTypeLabel(conditionFieldDisplayType(f), isZh) }}</span>
                        </el-option>
                        <el-option v-for="option in stepConditionOptions(idx, cond.fieldId)" :key="option.id" :value="option.id" :data-value="option.id" :label="option.label" />
                      </el-select>
                      <el-select :model-value="cond.operator" class="meta-rule-editor__select meta-rule-editor__select--sm" :disabled="!cond.fieldId" :placeholder="automationLabel('condition.selectFieldFirst', isZh)" data-condition-operator="" @change="onConditionOperatorChange(cond, $event as ConditionOperator)">
                        <el-option v-for="op in conditionOperatorOptionsForRow(cond)" :key="op.value" :value="op.value" :data-value="op.value" :label="conditionOperatorLabelForRow(cond, op.value)" />
                      </el-select>
                      <ConditionValueInput
                        v-if="!isUnaryOperator(cond.operator)"
                        :model-value="cond.value"
                        :operator="cond.operator"
                        :field="conditionField(cond) ?? null"
                        :pending="isConditionRowPending(cond)"
                        :sheet-id="sheetId"
                        @update:model-value="cond.value = $event"
                      />
                      <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeBranchCondition(branch, cIdx)">&times;</el-button>
                    </div>
                    <!-- #4b (review of #6107): a row whose field is not on the sheet any more. The backend refuses it
                         on EVERY save of the rule (even a rename), so the row says why and the save is blocked. -->
                    <div
                      v-if="branchConditionProblem(cond, idx)"
                      class="meta-rule-editor__hint meta-rule-editor__hint--error"
                      :data-branch-condition-field-missing="cIdx"
                    >{{ automationLabel(branchConditionProblem(cond, idx)!, isZh) }}</div>
                  </template>
                  <el-button size="small" class="meta-rule-editor__btn" data-action="add-branch-condition" @click="addBranchCondition(branch)">{{ automationLabel('condition.addCondition', isZh) }}</el-button>
                  <div v-for="(bAct, aIdx) in branch.actions" :key="aIdx" class="meta-rule-editor__branch-action" :data-branch-action-index="aIdx">
                    <el-select v-model="bAct.type" class="meta-rule-editor__select meta-rule-editor__select--sm" @change="onBranchActionTypeChange(bAct)">
                      <el-option v-for="choice in branchActionChoices(idx, branch, aIdx)" :key="choice.type" :value="choice.type" :data-value="choice.type" :disabled="choice.disabled" :label="choice.label" />
                    </el-select>
                    <template v-if="bAct.type === 'update_record'">
                      <div v-for="(pair, pIdx) in bAct.fieldUpdates" :key="pIdx" class="meta-rule-editor__field-pair">
                        <el-select v-model="pair.fieldId" class="meta-rule-editor__select meta-rule-editor__select--sm" :placeholder="automationLabel('condition.selectField', isZh)">
                          <el-option value="" data-value="" :label="automationLabel('condition.selectField', isZh)" />
                          <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name" />
                        </el-select>
                        <el-input v-model="pair.value" class="meta-rule-editor__input--sm" :placeholder="automationLabel('conditionBranch.value', isZh)" />
                        <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeBranchFieldPair(bAct, pIdx)">&times;</el-button>
                      </div>
                      <el-button size="small" class="meta-rule-editor__btn" data-action="add-branch-field" @click="addBranchFieldPair(bAct)">{{ automationLabel('conditionBranch.addField', isZh) }}</el-button>
                    </template>
                    <template v-else-if="bAct.type === 'send_notification'">
                      <el-input
                        v-model="notificationRecipientSearch[notificationPickerKey(action, 'cb', bIdx, aIdx)]"
                        class="meta-rule-editor__input--sm"
                        :placeholder="automationLabel('actionConfig.recipientSearchPlaceholder', isZh)"
                        data-field="branchNotificationRecipientSearch"
                        @input="void loadNotificationRecipientSuggestions(notificationPickerKey(action, 'cb', bIdx, aIdx))"
                      />
                      <div v-if="notificationRecipientErrors[notificationPickerKey(action, 'cb', bIdx, aIdx)]" class="meta-rule-editor__hint meta-rule-editor__hint--error">{{ notificationRecipientErrors[notificationPickerKey(action, 'cb', bIdx, aIdx)] }}</div>
                      <div v-else-if="availableNotificationRecipientSuggestions(notificationPickerKey(action, 'cb', bIdx, aIdx), bAct).length" class="meta-rule-editor__recipient-list">
                        <button
                          v-for="candidate in availableNotificationRecipientSuggestions(notificationPickerKey(action, 'cb', bIdx, aIdx), bAct)"
                          :key="candidate.subjectId"
                          class="meta-rule-editor__recipient-option"
                          type="button"
                          :disabled="isInactivePersonRecipientCandidate(candidate)"
                          :data-notification-recipient-suggestion="candidate.subjectId"
                          @click="addNotificationRecipient(notificationPickerKey(action, 'cb', bIdx, aIdx), bAct, candidate)"
                        >
                          <strong>{{ candidate.label }}</strong>
                          <span>{{ candidate.subtitle || candidate.subjectId }}</span>
                        </button>
                      </div>
                      <div v-if="selectedNotificationRecipients(bAct).length" class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected">
                        <button
                          v-for="recipient in selectedNotificationRecipients(bAct)"
                          :key="recipient.id"
                          class="meta-rule-editor__recipient-chip"
                          :class="{ 'meta-rule-editor__recipient-chip--unresolved': recipient.unresolved }"
                          type="button"
                          :data-notification-recipient="recipient.id"
                          :data-notification-recipient-unresolved="recipient.unresolved ? 'true' : undefined"
                          @click="removeNotificationRecipient(bAct, recipient.id)"
                        >
                          <strong>{{ recipient.label }}</strong>
                          <span v-if="recipient.subtitle">{{ recipient.subtitle }}</span>
                          <span v-if="recipient.unresolved" class="meta-rule-editor__recipient-badge">{{ automationLabel('actionConfig.recipientUnresolved', isZh) }}</span>
                          <em>{{ automationLabel('actionConfig.recipientRemove', isZh) }}</em>
                        </button>
                      </div>
                      <el-input v-model="bAct.userId" class="meta-rule-editor__input--sm" :placeholder="automationLabel('conditionBranch.userIds', isZh)" data-field="branchNotificationUserIds" @blur="void resolveNotificationRecipientIds(parseUserIdsText(bAct.userId))" />
                      <el-input v-model="bAct.message" class="meta-rule-editor__input--sm" :placeholder="automationLabel('conditionBranch.message', isZh)" />
                    </template>
                    <!-- A6-3-3b branch-local wait_for_callback: zero-param suspend point (no fields to author) -->
                    <template v-else-if="bAct.type === 'wait_for_callback'">
                      <span class="meta-rule-editor__hint" data-field="branch-wait-for-callback-hint">{{ automationLabel('actionConfig.waitForCallbackHint', isZh) }}</span>
                    </template>
                    <MetaAutomationReadStepConfig
                      v-else-if="bAct.config"
                      :key="readStepId(bAct.config)"
                      :type="bAct.type"
                      :config="bAct.config"
                      v-bind="readStepProps(idx, bAct.config, branch, aIdx)"
                      @rename-step="onProducerRename(bAct.config!, $event)"
                    />
                    <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" data-action="remove-branch-action" @click="removeBranchAction(branch, aIdx)">&times;</el-button>
                  </div>
                  <el-button size="small" class="meta-rule-editor__btn" data-action="add-branch-action" @click="addBranchAction(branch)">{{ automationLabel('conditionBranch.addAction', isZh) }}</el-button>
                </div>
                <el-button size="small" class="meta-rule-editor__btn" data-action="add-branch" @click="addBranch(action)">{{ automationLabel('conditionBranch.addBranch', isZh) }}</el-button>
                <div v-if="action.config.defaultBranch" class="meta-rule-editor__branch" data-field="default-branch">
                  <div class="meta-rule-editor__branch-header">
                    <span class="meta-rule-editor__group-label">{{ automationLabel('conditionBranch.default', isZh) }}</span>
                    <el-input v-model="action.config.defaultBranch.key" class="meta-rule-editor__input--sm" :placeholder="automationLabel('conditionBranch.key', isZh)" data-field="default-branch-key" />
                    <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" data-action="remove-default-branch" @click="removeDefaultBranch(action)">&times;</el-button>
                  </div>
                  <div v-for="(bAct, aIdx) in action.config.defaultBranch.actions" :key="aIdx" class="meta-rule-editor__branch-action" :data-default-branch-action-index="aIdx">
                    <el-select v-model="bAct.type" class="meta-rule-editor__select meta-rule-editor__select--sm" @change="onBranchActionTypeChange(bAct)">
                      <el-option v-for="choice in branchActionChoices(idx, action.config.defaultBranch, aIdx)" :key="choice.type" :value="choice.type" :data-value="choice.type" :disabled="choice.disabled" :label="choice.label" />
                    </el-select>
                    <template v-if="bAct.type === 'update_record'">
                      <div v-for="(pair, pIdx) in bAct.fieldUpdates" :key="pIdx" class="meta-rule-editor__field-pair">
                        <el-select v-model="pair.fieldId" class="meta-rule-editor__select meta-rule-editor__select--sm" :placeholder="automationLabel('condition.selectField', isZh)">
                          <el-option value="" data-value="" :label="automationLabel('condition.selectField', isZh)" />
                          <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name" />
                        </el-select>
                        <el-input v-model="pair.value" class="meta-rule-editor__input--sm" :placeholder="automationLabel('conditionBranch.value', isZh)" />
                        <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeBranchFieldPair(bAct, pIdx)">&times;</el-button>
                      </div>
                      <el-button size="small" class="meta-rule-editor__btn" @click="addBranchFieldPair(bAct)">{{ automationLabel('conditionBranch.addField', isZh) }}</el-button>
                    </template>
                    <template v-else-if="bAct.type === 'send_notification'">
                      <el-input
                        v-model="notificationRecipientSearch[notificationPickerKey(action, 'db', aIdx)]"
                        class="meta-rule-editor__input--sm"
                        :placeholder="automationLabel('actionConfig.recipientSearchPlaceholder', isZh)"
                        data-field="branchNotificationRecipientSearch"
                        @input="void loadNotificationRecipientSuggestions(notificationPickerKey(action, 'db', aIdx))"
                      />
                      <div v-if="notificationRecipientErrors[notificationPickerKey(action, 'db', aIdx)]" class="meta-rule-editor__hint meta-rule-editor__hint--error">{{ notificationRecipientErrors[notificationPickerKey(action, 'db', aIdx)] }}</div>
                      <div v-else-if="availableNotificationRecipientSuggestions(notificationPickerKey(action, 'db', aIdx), bAct).length" class="meta-rule-editor__recipient-list">
                        <button
                          v-for="candidate in availableNotificationRecipientSuggestions(notificationPickerKey(action, 'db', aIdx), bAct)"
                          :key="candidate.subjectId"
                          class="meta-rule-editor__recipient-option"
                          type="button"
                          :disabled="isInactivePersonRecipientCandidate(candidate)"
                          :data-notification-recipient-suggestion="candidate.subjectId"
                          @click="addNotificationRecipient(notificationPickerKey(action, 'db', aIdx), bAct, candidate)"
                        >
                          <strong>{{ candidate.label }}</strong>
                          <span>{{ candidate.subtitle || candidate.subjectId }}</span>
                        </button>
                      </div>
                      <div v-if="selectedNotificationRecipients(bAct).length" class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected">
                        <button
                          v-for="recipient in selectedNotificationRecipients(bAct)"
                          :key="recipient.id"
                          class="meta-rule-editor__recipient-chip"
                          :class="{ 'meta-rule-editor__recipient-chip--unresolved': recipient.unresolved }"
                          type="button"
                          :data-notification-recipient="recipient.id"
                          :data-notification-recipient-unresolved="recipient.unresolved ? 'true' : undefined"
                          @click="removeNotificationRecipient(bAct, recipient.id)"
                        >
                          <strong>{{ recipient.label }}</strong>
                          <span v-if="recipient.subtitle">{{ recipient.subtitle }}</span>
                          <span v-if="recipient.unresolved" class="meta-rule-editor__recipient-badge">{{ automationLabel('actionConfig.recipientUnresolved', isZh) }}</span>
                          <em>{{ automationLabel('actionConfig.recipientRemove', isZh) }}</em>
                        </button>
                      </div>
                      <el-input v-model="bAct.userId" class="meta-rule-editor__input--sm" :placeholder="automationLabel('conditionBranch.userIds', isZh)" data-field="branchNotificationUserIds" @blur="void resolveNotificationRecipientIds(parseUserIdsText(bAct.userId))" />
                      <el-input v-model="bAct.message" class="meta-rule-editor__input--sm" :placeholder="automationLabel('conditionBranch.message', isZh)" />
                    </template>
                    <!-- A6-3-3b branch-local wait_for_callback (default branch): zero-param suspend point -->
                    <template v-else-if="bAct.type === 'wait_for_callback'">
                      <span class="meta-rule-editor__hint" data-field="branch-wait-for-callback-hint">{{ automationLabel('actionConfig.waitForCallbackHint', isZh) }}</span>
                    </template>
                    <MetaAutomationReadStepConfig
                      v-else-if="bAct.config"
                      :key="readStepId(bAct.config)"
                      :type="bAct.type"
                      :config="bAct.config"
                      v-bind="readStepProps(idx, bAct.config, action.config.defaultBranch, aIdx)"
                      @rename-step="onProducerRename(bAct.config!, $event)"
                    />
                    <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" data-action="remove-branch-action" @click="removeBranchAction(action.config.defaultBranch, aIdx)">&times;</el-button>
                  </div>
                  <el-button size="small" class="meta-rule-editor__btn" @click="addBranchAction(action.config.defaultBranch)">{{ automationLabel('conditionBranch.addAction', isZh) }}</el-button>
                </div>
                <el-button v-else size="small" class="meta-rule-editor__btn" data-action="add-default-branch" @click="addDefaultBranch(action)">{{ automationLabel('conditionBranch.addDefault', isZh) }}</el-button>
                <div v-if="conditionBranchKeyError" class="meta-rule-editor__error" data-field="branch-key-error">{{ conditionBranchKeyError }}</div>
              </template>
            </div>

            <!-- A6-3-4/W3-2a parallel_branch builder (join-all only; no canvas / worker-parallel controls) -->
            <div v-if="action.type === 'parallel_branch'" class="meta-rule-editor__action-config" data-action-config="parallel_branch">
              <div v-if="action.config.parallelBranchUnsupportedReason" class="meta-rule-editor__alert" data-field="parallel-branch-readonly">
                {{ automationLabel('parallelBranch.readOnly', isZh) }}
              </div>
              <template v-else>
                <div class="meta-rule-editor__hint">{{ automationLabel('parallelBranch.hint', isZh) }}</div>
                <div v-for="(branch, bIdx) in action.config.parallelBranches" :key="bIdx" class="meta-rule-editor__branch" :data-parallel-branch-index="bIdx">
                  <div class="meta-rule-editor__branch-header">
                    <el-input v-model="branch.key" class="meta-rule-editor__input--sm" :placeholder="automationLabel('parallelBranch.key', isZh)" data-field="parallel-branch-key" />
                    <el-input v-model="branch.label" class="meta-rule-editor__input--sm" :placeholder="automationLabel('parallelBranch.label', isZh)" data-field="parallel-branch-label" />
                    <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" data-action="remove-parallel-branch" @click="removeParallelBranch(action, bIdx)">&times;</el-button>
                  </div>
                  <div v-for="(bAct, aIdx) in branch.actions" :key="aIdx" class="meta-rule-editor__branch-action" :data-parallel-branch-action-index="aIdx">
                    <el-select v-model="bAct.type" class="meta-rule-editor__select meta-rule-editor__select--sm" @change="onBranchActionTypeChange(bAct)">
                      <el-option v-for="t in BRANCH_AUTHORABLE_ACTION_TYPES" :key="t" :value="t" :data-value="t" :disabled="isDeletedTriggerBlockedActionType(t)" :label="automationActionTypeLabel(t, isZh)" />
                    </el-select>
                    <template v-if="bAct.type === 'update_record'">
                      <div v-for="(pair, pIdx) in bAct.fieldUpdates" :key="pIdx" class="meta-rule-editor__field-pair">
                        <el-select v-model="pair.fieldId" class="meta-rule-editor__select meta-rule-editor__select--sm" :placeholder="automationLabel('condition.selectField', isZh)">
                          <el-option value="" data-value="" :label="automationLabel('condition.selectField', isZh)" />
                          <el-option v-for="f in fields" :key="f.id" :value="f.id" :data-value="f.id" :label="f.name" />
                        </el-select>
                        <el-input v-model="pair.value" class="meta-rule-editor__input--sm" :placeholder="automationLabel('parallelBranch.value', isZh)" />
                        <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeBranchFieldPair(bAct, pIdx)">&times;</el-button>
                      </div>
                      <el-button size="small" class="meta-rule-editor__btn" data-action="add-parallel-branch-field" @click="addBranchFieldPair(bAct)">{{ automationLabel('parallelBranch.addField', isZh) }}</el-button>
                    </template>
                    <template v-else-if="bAct.type === 'send_notification'">
                      <el-input
                        v-model="notificationRecipientSearch[notificationPickerKey(action, 'pb', bIdx, aIdx)]"
                        class="meta-rule-editor__input--sm"
                        :placeholder="automationLabel('actionConfig.recipientSearchPlaceholder', isZh)"
                        data-field="branchNotificationRecipientSearch"
                        @input="void loadNotificationRecipientSuggestions(notificationPickerKey(action, 'pb', bIdx, aIdx))"
                      />
                      <div v-if="notificationRecipientErrors[notificationPickerKey(action, 'pb', bIdx, aIdx)]" class="meta-rule-editor__hint meta-rule-editor__hint--error">{{ notificationRecipientErrors[notificationPickerKey(action, 'pb', bIdx, aIdx)] }}</div>
                      <div v-else-if="availableNotificationRecipientSuggestions(notificationPickerKey(action, 'pb', bIdx, aIdx), bAct).length" class="meta-rule-editor__recipient-list">
                        <button
                          v-for="candidate in availableNotificationRecipientSuggestions(notificationPickerKey(action, 'pb', bIdx, aIdx), bAct)"
                          :key="candidate.subjectId"
                          class="meta-rule-editor__recipient-option"
                          type="button"
                          :disabled="isInactivePersonRecipientCandidate(candidate)"
                          :data-notification-recipient-suggestion="candidate.subjectId"
                          @click="addNotificationRecipient(notificationPickerKey(action, 'pb', bIdx, aIdx), bAct, candidate)"
                        >
                          <strong>{{ candidate.label }}</strong>
                          <span>{{ candidate.subtitle || candidate.subjectId }}</span>
                        </button>
                      </div>
                      <div v-if="selectedNotificationRecipients(bAct).length" class="meta-rule-editor__recipient-list meta-rule-editor__recipient-list--selected">
                        <button
                          v-for="recipient in selectedNotificationRecipients(bAct)"
                          :key="recipient.id"
                          class="meta-rule-editor__recipient-chip"
                          :class="{ 'meta-rule-editor__recipient-chip--unresolved': recipient.unresolved }"
                          type="button"
                          :data-notification-recipient="recipient.id"
                          :data-notification-recipient-unresolved="recipient.unresolved ? 'true' : undefined"
                          @click="removeNotificationRecipient(bAct, recipient.id)"
                        >
                          <strong>{{ recipient.label }}</strong>
                          <span v-if="recipient.subtitle">{{ recipient.subtitle }}</span>
                          <span v-if="recipient.unresolved" class="meta-rule-editor__recipient-badge">{{ automationLabel('actionConfig.recipientUnresolved', isZh) }}</span>
                          <em>{{ automationLabel('actionConfig.recipientRemove', isZh) }}</em>
                        </button>
                      </div>
                      <el-input v-model="bAct.userId" class="meta-rule-editor__input--sm" :placeholder="automationLabel('parallelBranch.userIds', isZh)" data-field="branchNotificationUserIds" @blur="void resolveNotificationRecipientIds(parseUserIdsText(bAct.userId))" />
                      <el-input v-model="bAct.message" class="meta-rule-editor__input--sm" :placeholder="automationLabel('parallelBranch.message', isZh)" />
                    </template>
                    <el-button size="small" class="meta-rule-editor__btn meta-rule-editor__btn--icon" @click="removeBranchAction(branch, aIdx)">&times;</el-button>
                  </div>
                  <el-button size="small" class="meta-rule-editor__btn" data-action="add-parallel-branch-action" @click="addBranchAction(branch)">{{ automationLabel('parallelBranch.addAction', isZh) }}</el-button>
                </div>
                <el-button size="small" class="meta-rule-editor__btn" data-action="add-parallel-branch" @click="addParallelBranch(action)">{{ automationLabel('parallelBranch.addBranch', isZh) }}</el-button>
                <div v-if="parallelBranchKeyError" class="meta-rule-editor__error" data-field="parallel-branch-key-error">{{ parallelBranchKeyError }}</div>
                <div v-if="parallelBranchActionError" class="meta-rule-editor__error" data-field="parallel-branch-action-error">{{ parallelBranchActionError }}</div>
              </template>
            </div>
              </el-collapse-item>
            </el-collapse>
          </div>
          <!-- R-69 I6d fix round 2 (F2): no second action beside run_integration_job — it is its rule's only action
               (the server refuses anything else; the job's own config block says so). -->
          <el-button
            v-if="draft.actions.length < 3 && !draftCarriesRunIntegrationJob && !hasBatchApproval"
            v-show="editorMode === 'form'"
            size="small"
            class="meta-rule-editor__btn"
            data-action="add-action"
            @click="addAction"
          >{{ automationLabel('editor.addAction', isZh) }}</el-button>
        </section>

        <!-- G-B2-22: why Save is disabled, in place of a silent grey button. Each reason is its
             own clickable line — clicking scrolls the editor to the control it's about. A reason
             with no anchor (honestly) does nothing on click instead of pointing somewhere wrong. -->
        <div v-if="saveBlockReasons.length > 0" class="meta-rule-editor__save-block-alert" data-field="saveBlockReasons">
          <div class="meta-rule-editor__save-block-title">{{ automationLabel('editor.saveBlockedTitle', isZh) }}</div>
          <ul class="meta-rule-editor__save-block-list">
            <li v-for="reason in saveBlockReasons" :key="reason.key">
              <button
                type="button"
                class="meta-rule-editor__save-block-reason"
                :disabled="!reason.anchor"
                data-action="save-block-reason"
                :data-reason-key="reason.key"
                @click="scrollToSaveBlockAnchor(reason.anchor)"
              >{{ reason.message }}</button>
            </li>
          </ul>
        </div>
    </div>

    <!-- Footer -->
    <template #footer>
      <div class="meta-rule-editor__footer">
        <div class="meta-rule-editor__test-run-feedback">
          <div v-if="hasMergedDraft && (error || saveError)" class="meta-rule-editor__error" role="alert" data-field="saveError">
            {{ error || saveError }}
          </div>
          <div v-if="hasBatchApproval" class="meta-rule-editor__merge-note" data-field="mergeApprovalNotice">
            {{ automationLabel('mergeApproval.only', isZh) }}
            {{ automationLabel('mergeApproval.creator', isZh) }}
            {{ automationLabel('mergeApproval.repeat', isZh) }}
          </div>
          <div v-if="hasMergedDraft && (!props.testRunState?.simulatedMerge || isDraftDirty)" class="meta-rule-editor__merge-note" data-field="mergeRowsTestRunHint">
            {{ automationLabel(hasBatchApproval ? 'mergeApproval.simulated' : 'mergeRows.simulated', isZh) }}
          </div>
          <div v-if="savedRuleHasDingTalkActions" class="meta-rule-editor__hint meta-rule-editor__hint--warning" data-field="dingtalkTestRunWarning">
            {{ automationLabel('testRun.warning', isZh) }}
          </div>
          <div v-if="hasDeleteRecordAction" class="meta-rule-editor__hint meta-rule-editor__hint--warning" data-field="deleteRecordTestRunHint">
            {{ automationLabel('actionConfig.deleteRecordTestRunHint', isZh) }}
          </div>
          <div v-if="!props.rule?.id" class="meta-rule-editor__hint" data-field="testRunUnsavedHint">
            {{ automationLabel('testRun.unsavedHint', isZh) }}
          </div>
          <div v-if="testRunBlockedBySavedRuleDirty" class="meta-rule-editor__hint" data-field="testRunSavedDirtyHint">
            {{ automationLabel('testRun.savedDirtyHint', isZh) }}
          </div>
          <div
            v-if="props.testRunState"
            class="meta-rule-editor__test-run-status"
            :class="`meta-rule-editor__test-run-status--${props.testRunState.status}`"
            data-field="testRunStatus"
            :data-status="props.testRunState.status"
          >
            {{ props.testRunState.message }}
          </div>
        </div>
        <el-button type="primary" class="meta-rule-editor__btn--primary" :disabled="!canSave || saving || savePending" data-action="save" @click="onSave">
          {{ saving || savePending ? automationLabel('editor.saving', isZh) : automationLabel('editor.save', isZh) }}
        </el-button>
        <el-button
          class="meta-rule-editor__btn"
          :disabled="saving || !props.rule?.id || props.testRunState?.status === 'running' || testRunBlockedBySavedRuleDirty"
          @click="onTestRun"
          data-action="test"
        >
          {{ props.testRunState?.status === 'running' ? automationLabel('testRun.running', isZh) : automationLabel('testRun.button', isZh) }}
        </el-button>
        <el-button class="meta-rule-editor__btn" @click="requestClose">{{ automationLabel('editor.cancel', isZh) }}</el-button>
      </div>
    </template>
  </el-drawer>
</template>

<script setup lang="ts">
import { copyText } from '../../utils/clipboard'
import { ref, computed, watch, onBeforeUnmount, nextTick } from 'vue'
import { ElButton, ElCheckbox, ElCheckboxGroup, ElCollapse, ElCollapseItem, ElDrawer, ElInput, ElMessageBox, ElOption, ElSelect } from 'element-plus'
import {
  forEachWithConcurrency,
  RECIPIENT_NAME_LOOKUP_CONCURRENCY,
  RECIPIENT_NAME_LOOKUP_RETRY_AFTER_MS,
  useDingTalkPersonRecipientStatus,
  type DingTalkPersonRecipientState,
} from '../composables/useDingTalkPersonRecipientStatus'
import { useLocale } from '../../composables/useLocale'
import { useFeatureFlags } from '../../stores/featureFlags'
import { getTemplate } from '../../approvals/api'
import ApprovalFwbMappingEditor from '../../approvals/components/ApprovalFwbMappingEditor.vue'
import type { FwbMappingDraft } from '../../approvals/fwbMappingConfig'
import type { MultitableApiClient } from '../api/client'
import type {
  AutomationRule,
  AutomationTriggerType,
  AutomationActionType,
  ConditionOperator,
  AutomationCondition,
  AutomationConditionNode,
  ConditionGroup,
  DingTalkGroupDestination,
  MetaSheetPermissionCandidate,
  MetaSheet,
  MetaView,
} from '../types'
import {
  FWB_ACTION_TYPE,
  buildFwbActionConfigForSave,
  canSelectNewFwbAction,
  draftConfigFromFwbAction,
  emptyFwbDraftConfig,
  fwbReadOnlyStatusMessage,
  isFwbActionReadOnly,
  isFwbActionSelectable,
  isFwbActionType,
  sheetFieldsToFwbTargets,
  templateSchemaToFwbFields,
  templateSchemaToFwbRecordLinks,
  type FwbExecutorMapping,
  type FwbMappingConfirmationState,
  type FwbRecordLinkOption,
} from '../fwbRuleAuthoring'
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
  listDingTalkPublicFormLinkBlockingErrors,
  listDingTalkPublicFormLinkWarnings,
} from '../utils/dingtalkPublicFormLinkWarnings'
import {
  listDingTalkInternalViewLinkBlockingErrors,
  listDingTalkInternalViewLinkWarnings,
} from '../utils/dingtalkInternalViewLinkWarnings'
import {
  automationActionTypeLabel,
  callConnectionBlockText,
  callConnectionSummaryText,
  transformBlockText,
  transformRecordsSummaryText,
  automationConditionOperatorLabel,
  automationCronPresetLabel,
  automationCronTimezoneHint,
  automationDateReminderExampleText,
  automationDingTalkDestinationScopeLabel,
  automationDingTalkDestinationSubtitle,
  automationDingTalkPersonAccessLabel,
  automationDingTalkPersonStatusLabel,
  automationDingTalkSaveNotice,
  type AutomationLabelKey,
  automationDingTalkSelectedNotLinkedSummary,
  automationDingTalkPersonSubjectLabel,
  automationDingTalkPresetLabel,
  automationLabel,
  automationLegacyUtcScheduleNotice,
  automationReminderTimeHint,
  automationReminderTimeLabel,
  automationReminderTimePlaceholder,
  automationResultWritebackOptionMissingMessage,
  automationResultWritebackOutcomeLabel,
  automationSwitchToBusinessTimezoneConfirm,
  automationSwitchToBusinessTimezoneLabel,
  automationSwitchToBusinessTimezoneTitle,
  automationTriggerConditionLabel,
  automationTriggerTypeLabel,
  AUTOMATION_RESULT_WRITEBACK_OUTCOMES,
  type AutomationResultWritebackOutcome,
} from '../utils/meta-automation-labels'
import { webhookTargetHelpText, webhookTargetHint } from '../utils/webhookTargetHint'
import {
  analyzeCronForBusinessSwitch,
  automationBusinessTimezone,
  dateReminderExample,
  effectiveTriggerTimeOfDay,
  effectiveTriggerTimezone,
  isTimezoneAwareTriggerType,
  isUtcTriggerTimezone,
  legacyUtcSwitchImpact,
  triggerTimeOfDayOptions,
  triggerTimezoneForSave,
} from '../utils/automation-trigger-timezone'
import {
  type BranchActionDraft,
  type BranchDraft,
  type DefaultBranchDraft,
  BRANCH_AUTHORABLE_ACTION_TYPES,
  CONDITION_BRANCH_AUTHORABLE_ACTION_TYPES,
  buildConditionBranchConfig,
  conditionBranchUnsupportedReason,
  parseConditionBranchDraft,
  validateConditionBranchKeys,
} from '../utils/conditionBranchAuthoring'
import {
  type ParallelBranchDraft,
  buildParallelBranchConfig,
  parallelBranchUnsupportedReason,
  parseParallelBranchDraft,
  validateParallelBranchActions,
  validateParallelBranchKeys,
} from '../utils/parallelBranchAuthoring'
import {
  computeSaveBlockReasons,
  hasCompleteCrossBaseTarget,
  isDeletedTriggerSelfMutation,
  rawBranchActionTypes,
  TRIGGER_RECORD_MUTATING_ACTION_TYPES,
  type SaveBlockActionSnapshot,
  type SaveBlockReason,
  type StartApprovalOutcomeValueBlock,
} from '../automationSaveBlockReasons'
import {
  summarizeAutomationAction,
  type ActionSummarySnapshot,
} from '../automationActionSummary'
import { automationTargetSheetOptions, type AutomationTargetSheetOption } from '../utils/automation-target-sheet-options'
import { fieldTypeLabel } from '../utils/meta-core-labels'
import { isFieldReadOnlyForPeople } from '../utils/field-permissions'
import MetaAutomationReadStepConfig from './MetaAutomationReadStepConfig.vue'
import MetaAutomationMergeRowsConfig from './MetaAutomationMergeRowsConfig.vue'
import MetaAutomationMergeApprovalConfig from './MetaAutomationMergeApprovalConfig.vue'
import {
  buildMergeApproval, mergeApprovalErrors, storedMergeApproval, useBatchWorkflowList, type MergeApprovalDraft,
} from '../automationMergeApproval'
import {
  applyMergeRows, canMergeRows, isMergeMessage, mergeGridViews, mergeRowsErrors, mergeTitle, storedMergeRows,
  type MergeRowsDraft,
} from '../automationMergeRows'
import {
  CALL_CONNECTION_ACTION_TYPE,
  CALL_CONNECTION_SUSPENDING_TYPES,
  PICKED_ROW_FIELD_TYPES,
  buildCallConnectionConfig,
  callConnectionDraftFromConfig,
  callConnectionKeyUseMessage,
  checkCallConnectionConditions,
  checkCallConnectionDraftReferences,
  checkCallConnectionPlacement,
  checkCallConnectionRequest,
  checkCallConnectionTrigger,
  defaultCallConnectionDraft,
  isCallConnectionSelectable,
  writeBackColumnMissing,
  writeBackRowsIncomplete,
  isCallConnectionStepKey,
  isUsableColumnName,
  rewriteCallConnectionRowColumn,
  rewriteCallConnectionStepKey,
  rowReferenceColumn,
  usesStepOutput,
  usesStepOutputs,
  namesAStep,
  stepConditionField,
  type CallConnectionDraft,
  type CallConnectionDraftStep,
  type CallConnectionRowColumn,
} from '../callConnectionAuthoring'
import {
  TRANSFORM_RECORDS_ACTION_TYPE,
  buildTransformRecordsConfig,
  checkTransformColumns,
  checkTransformRecordsConfig,
  defaultTransformRecordsDraft,
  isTransformRecordsSelectable,
  isTransformStepKey,
  transformDraftColumns,
  transformRecordsDraftFromConfig,
  transformWithRowError,
  rewriteTransformRowColumn,
  type TransformRecordsDraft,
} from '../transformRecordsAuthoring'
import {
  RUN_INTEGRATION_JOB_ACTION_TYPE,
  RUN_INTEGRATION_JOB_AUTHORABLE_APPLY_MODE,
  RUN_INTEGRATION_JOB_AUTHORABLE_KIND,
  RUN_INTEGRATION_JOB_KINDS,
  RUN_INTEGRATION_JOB_TIMEOUT_MAX_MINUTES,
  buildRunIntegrationJobConfig,
  checkRunIntegrationJobConditions,
  checkRunIntegrationJobConfig,
  checkRunIntegrationJobRuleSheetProjects,
  checkRunIntegrationJobSoleAction,
  checkRunIntegrationJobTriggerCoupling,
  defaultRunIntegrationJobDraft,
  isRunIntegrationJobSelectable,
  runIntegrationJobDraftFromConfig,
  runIntegrationJobOutcomeLabel,
} from '../runIntegrationJobAuthoring'
// R-69 1c: the integration.run_finished trigger item and its alert template.
import {
  INTEGRATION_RUN_FINISHED_ALERT_TEMPLATE,
  INTEGRATION_RUN_FINISHED_DEFAULT_STATUSES,
  INTEGRATION_RUN_FINISHED_STATUS_OPTIONS,
  INTEGRATION_RUN_FINISHED_TRIGGER_TYPE,
  integrationRunFinishedRuleBlockReason,
  isIntegrationRunFinishedTriggerSelectable,
  normalizeIntegrationRunFinishedTriggerConfig,
} from '../integrationRunFinishedAuthoring'
import {
  PENDING_CONDITION_OPERATOR,
  coerceConditionValue,
  conditionFieldDisplayType,
  isArrayConditionOperator,
  isConditionLeafComplete as isConditionValueComplete,
  isPendingConditionOperator,
  isUnaryConditionOperator,
} from '../utils/automation-condition-values'
import ConditionValueInput from './ConditionValueInput.vue'
import MetaAutomationFlowEditPanel from './MetaAutomationFlowEditPanel.vue'
import MetaAutomationFlowLibraryPanel from './MetaAutomationFlowLibraryPanel.vue'
import { flowStepCategory, flowTriggerCard, type FlowEditStep } from '../automationFlowView'
import type { AutomationRuleTemplateSeed } from '../automationRecipes'
import {
  buildFlowGates,
  buildFlowLibrary,
  flowLibraryComingSoon,
  flowLibraryLockReason,
} from '../automationFlowLibrary'

interface FieldPair {
  fieldId: string
  value: string
  // #5739 泛化 round-2 — the RAW loaded value plus the row identity it was parsed from.
  // `update_record.fields` / `create_record.data` are `Record<string, unknown>` server-side
  // (automation-actions.ts), and the backend's own legacy fold writes a `null` into `fields`
  // (automation-service.ts normalizeLegacyActionPair), but this editor's value control is a plain text
  // box. Re-deriving the saved value from that text rewrote 42 → "42", false → "false", null → "" and
  // ["a","b"] → "a,b" on a load → save that changed NOTHING: the #4196 fingerprint hashes the RAW config,
  // and "clear this cell" (null) silently became "write an empty string". So the raw value rides along and
  // is re-emitted VERBATIM while the row is untouched (same fieldId AND same text); the moment the author
  // edits either, the text box becomes authoritative and the value is the string they see.
  rawFieldId?: string
  rawText?: string
  rawValue?: unknown
}

type DraftActionConfig = Record<string, unknown> & {
  fieldUpdates?: FieldPair[]
  targetSheetId?: string
  fieldValues?: FieldPair[]
  url?: string
  method?: string
  userId?: string
  userIdsText?: string
  memberGroupIdsText?: string
  userIdsSearch?: string
  recipientFieldPath?: string
  memberGroupRecipientFieldPath?: string
  message?: string
  recipientsText?: string
  recipients?: string[]
  subjectTemplate?: string
  destinationId?: string
  destinationIds?: string[]
  destinationPickerId?: string
  destinationFieldPath?: string
  titleTemplate?: string
  bodyTemplate?: string
  publicFormViewId?: string
  internalViewId?: string
  // (#5739 泛化) The raw-config snapshot that used to live here as `startApprovalOriginal` now lives on
  // DraftAction.originalConfig — one field for EVERY action type, and outside `config` so the passthrough
  // branch of buildPayload cannot leak it into a saved config. See DraftAction below.
  // W7 start_approval result-writeback pickers (UI-only bindings; assembled into config.resultWriteback on save).
  resultWritebackStatusField?: string
  resultWritebackApproverField?: string
  resultWritebackCompletedAtField?: string
  // #5742: 审批结果 → 写入值. Both are MODELLED now, so they OVERRIDE the preserved-original spread on save
  // (clearing the checkbox must delete resultWriteback.onNonApproved, not silently re-emit the loaded true).
  resultWritebackOnNonApproved?: boolean
  resultWritebackOutcomeValues?: Record<string, string>
  locked?: boolean
  // A6-3-2a condition_branch authoring (supported → editable draft; unsupported → read-only + original preserved)
  branches?: BranchDraft[]
  defaultBranch?: DefaultBranchDraft | null
  branchUnsupportedReason?: string | null
  branchOriginal?: Record<string, unknown> | null
  // A6-3-4/W3-2a parallel_branch authoring (supported → editable draft; unsupported → read-only + original preserved)
  parallelBranches?: ParallelBranchDraft[]
  parallelBranchUnsupportedReason?: string | null
  parallelBranchOriginal?: Record<string, unknown> | null
  // FWB write_approval_form_values authoring (server-owned confirmationHash; mapping editor is UX only)
  fwbMappings?: FwbMappingDraft[]
  fwbWriteMode?: 'create' | 'update'
  recordLinkFieldId?: string
  sourceTemplateVersionId?: string
  confirmationHash?: string
  fwbConfirmationState?: FwbMappingConfirmationState
  fwbPersistedMappings?: FwbExecutorMapping[] | null
  fwbPersistedRawConfig?: Record<string, unknown> | null
  fwbWasPersisted?: boolean
}

interface DraftAction {
  draftId: string
  type: AutomationActionType
  config: DraftActionConfig
  mergeRows?: MergeRowsDraft
  mergeApproval?: MergeApprovalDraft
  persisted?: boolean
  // #5739 泛化: the RAW persisted config of this action as loaded (deep-cloned), for EVERY action type.
  // buildPayload rebuilds each action's config from THIS snapshot and overlays only the keys the UI owns
  // (ACTION_OWNED_CONFIG_KEYS), so every key the backend accepts but this editor does not model — the
  // cross-base triples on update/delete/lock/create, send_webhook headers/body/secret, wait_for_callback's
  // `reason`, customer extension keys, anything a newer backend adds — survives an untouched load → save
  // BYTE-IDENTICALLY. That matters beyond data loss: the #4196 action fingerprint hashes the RAW config, so
  // a rebuild that silently drops keys makes an unrelated edit look like a config change.
  // Lives on the ACTION, not inside `config`: the passthrough branch of buildPayload emits `action.config`
  // as the saved config, so a snapshot stored there would be persisted as a config key of its own.
  // `null` for a brand-new action and for one whose type the author just switched (the previous type's
  // config must never bleed into the new type's payload).
  originalConfig?: Record<string, unknown> | null
}

interface Draft {
  name: string
  triggerType: AutomationTriggerType
  triggerConfig: Record<string, unknown>
  conditions: ConditionGroup & { conjunction: 'AND' | 'OR' }
  actions: DraftAction[]
  executionMode: string | null
}

type FieldOption = { value: string; label?: string; color?: string }
type AutomationRuleEditorField = {
  id: string
  name: string
  type: string
  property?: Record<string, unknown>
  options?: FieldOption[]
}

const props = defineProps<{
  sheetId: string
  rule?: AutomationRule
  testRunState?: {
    status: 'running' | 'success' | 'failed' | 'skipped' | 'warning'
    message: string
    simulatedMerge?: boolean
  }
  visible: boolean
  fields: AutomationRuleEditorField[]
  client?: MultitableApiClient
  views?: MetaView[]
  /** 客户反馈 2026-10-21 (c): the host can open API & Webhooks > DingTalk Groups on request. */
  canOpenDingTalkGroupSettings?: boolean
  /** The host's save failure (the drawer covers the host's own error line), already in readable copy. */
  saveError?: string | null
  /** The host's save request is still in flight. A second click is ignored until it finishes. */
  savePending?: boolean
  /**
   * Integration assistant 1d (R-99 ③): a template's starting draft for a NEW rule (ignored when `rule` is set).
   * Loaded through draftFromRule — the same path a stored rule takes — so a template is never a second draft model.
   */
  seedRule?: AutomationRuleTemplateSeed | null
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'save', payload: Partial<AutomationRule>, meta?: { dingtalkRecipientNotice?: string }): void
  (e: 'test', ruleId: string): void
  (e: 'open-dingtalk-groups'): void
}>()

const error = ref('')
const saving = ref(false)
// G-B2-22: root of the drawer's scrollable body, scoped so scroll-to-reason navigation never
// reaches outside this editor instance.
const editorBodyRef = ref<HTMLElement | null>(null)
// The refusal is written above the form, and Save is below it: whoever saved from a lower step would not see it.
watch(() => error.value || props.saveError, (message) => {
  const shown = message ? editorBodyRef.value?.querySelector('[data-field="saveError"]') : null
  if (shown && typeof shown.scrollIntoView === 'function') shown.scrollIntoView({ block: 'nearest' })
}, { flush: 'post' })
const featureFlags = useFeatureFlags()
// FWB production authoring — surfaces APPROVAL_FWB_WRITEBACK_ENABLED (default OFF).
const fwbWritebackEnabled = computed(() => featureFlags.hasFeature('approvalFwbWriteback'))
// R-69 1b-iii: run_integration_job is offered for a NEW selection only while the server switch is on
// (INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED, surfaced as the session feature integrationAutomationRunAction).
const integrationRunActionEnabled = computed(() => featureFlags.hasFeature('integrationAutomationRunAction'))
// iPaaS S3-b1: call_connection is offered for a NEW selection only while both the action switch and,
// for step names / earlier-step numbers, the step-output switch, are on. A loaded action stays listed.
const callConnectionEnabled = computed(() => featureFlags.hasFeature('integrationAutomationCallConnection'))
const stepOutputsEnabled = computed(() => featureFlags.hasFeature('automationStepOutputs'))
// Off: the server refuses to leave such a rule enabled, so it is saved switched off and previewed.
const rowWriteBackEnabled = computed(() => featureFlags.hasFeature('integrationAutomationRowWriteBack'))
const rowFillEnabled = computed(() => featureFlags.hasFeature('integrationAutomationRowFill'))
const stepOnErrorEnabled = computed(() => featureFlags.hasFeature('integrationAutomationStepOnError'))
const stepConditionsEnabled = computed(() => featureFlags.hasFeature('integrationAutomationStepConditions'))
const branchStepsEnabled = computed(() => featureFlags.hasFeature('integrationAutomationBranchSteps'))

interface DraftStep {
  type: AutomationActionType
  config: DraftActionConfig
  topIndex: number
  anchor: string
  scope?: string
  branch?: DefaultBranchDraft
  actionIndex?: number
}

// Positions keep two branches separate even while the author is editing duplicate keys.
const draftSteps = computed(() => {
  const steps: DraftStep[] = []
  draft.value.actions.forEach(({ type, config }, topIndex) => {
    const anchor = `[data-action-index="${topIndex}"]`
    steps.push({ type, config, topIndex, anchor })
    if (type !== 'condition_branch') return
    const branches = [...(config.branches ?? []), config.defaultBranch]
    branches.forEach((branch, index) => {
      if (!branch) return
      const isDefault = branch === config.defaultBranch
      const scope = anchor + (isDefault ? ' [data-field="default-branch"]' : ` [data-branch-index="${index}"]`)
      branch.actions.forEach((action, actionIndex) => {
        if (!action.config) return
        const row = `${scope} [data-${isDefault ? 'default-' : ''}branch-action-index="${actionIndex}"]`
        steps.push({ type: action.type, config: action.config, topIndex, scope, branch, actionIndex, anchor: row })
      })
    })
  })
  return steps
})

/** What a preview of this rule ends with: the columns of its last read or convert step. */
const lastResultColumns = computed<string[]>(() => {
  const last = [...draftSteps.value].reverse().find(({ type }) => type === CALL_CONNECTION_ACTION_TYPE || type === TRANSFORM_RECORDS_ACTION_TYPE)
  if (!last || last.scope) return []
  return last.type === TRANSFORM_RECORDS_ACTION_TYPE
    ? transformDraftColumns(last.config as { trMappings?: Array<{ targetField?: string }> })
    : (Array.isArray(last.config.ccColumns) ? last.config.ccColumns.filter((column): column is string => typeof column === 'string') : [])
})
const scheduledReadsEnabled = computed(() => featureFlags.hasFeature('integrationAutomationCallConnectionSchedule'))
// R-69 I6d fix round 2 (F2): run_integration_job is its rule's ONLY action (server: validateRunIntegrationJobSoleAction).
// While the draft carries one, no action is added beside it; a LOADED rule that already has others is shown whole
// and blocked at save (runIntegrationJobSaveBlockReasons) until they are removed.
const draftCarriesRunIntegrationJob = computed(() => draft.value.actions.some((action) => action.type === RUN_INTEGRATION_JOB_ACTION_TYPE))
const draftCarriesCallConnection = computed(() => draftSteps.value.some((action) => action.type === CALL_CONNECTION_ACTION_TYPE))
// Integration assistant 1b (R-99 ③): which layout the actions section shows. Form is the default and the
// only place config is edited; Flow is a second view of the same draft (see MetaAutomationFlowEditPanel).
const EDITOR_MODES = ['form', 'flow'] as const
const editorMode = ref<(typeof EDITOR_MODES)[number]>('form')
// R-69 1c: integration.run_finished is offered for a NEW rule only while the server switch is on
// (INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED, surfaced as the session feature integrationAutomationRunEvent).
const integrationRunEventEnabled = computed(() => featureFlags.hasFeature('integrationAutomationRunEvent'))
const integrationRunFinishedSelectable = computed(() => (
  isIntegrationRunFinishedTriggerSelectable(integrationRunEventEnabled.value, draft.value.triggerType)
  || props.rule?.triggerType === INTEGRATION_RUN_FINISHED_TRIGGER_TYPE
))
function runFinishedJob(): Record<string, unknown> {
  const job = draft.value.triggerConfig.job
  if (job && typeof job === 'object' && !Array.isArray(job)) return job as Record<string, unknown>
  const fresh: Record<string, unknown> = { kind: 'stock_prep_pull' }
  draft.value.triggerConfig.job = fresh
  return fresh
}
const runFinishedJobKind = computed<string>({
  get: () => {
    const job = draft.value.triggerConfig.job as Record<string, unknown> | undefined
    return typeof job?.kind === 'string' ? job.kind : 'stock_prep_pull'
  },
  set: (kind) => {
    const job = runFinishedJob()
    const id = typeof job.pipelineId === 'string' ? job.pipelineId : typeof job.actionId === 'string' ? job.actionId : ''
    draft.value.triggerConfig.job = kind === 'pipeline' ? { kind, pipelineId: id } : { kind, ...(id ? { actionId: id } : {}) }
  },
})
const runFinishedJobId = computed<string>({
  get: () => {
    const job = draft.value.triggerConfig.job as Record<string, unknown> | undefined
    if (!job) return ''
    const id = job.kind === 'pipeline' ? job.pipelineId : job.actionId
    return typeof id === 'string' ? id : ''
  },
  set: (value) => {
    const job = runFinishedJob()
    if (job.kind === 'pipeline') draft.value.triggerConfig.job = { kind: 'pipeline', pipelineId: value }
    else draft.value.triggerConfig.job = { kind: 'stock_prep_pull', ...(value.trim() ? { actionId: value } : {}) }
  },
})
const runFinishedStatuses = computed<string[]>({
  get: () => {
    const raw = draft.value.triggerConfig.statuses
    return Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : [...INTEGRATION_RUN_FINISHED_DEFAULT_STATUSES]
  },
  set: (value) => {
    draft.value.triggerConfig.statuses = [...value]
  },
})
// The client mirror of the server save gate (closed config, no conditions, notification-family actions only).
const integrationRunFinishedBlockReason = computed<string>(() => integrationRunFinishedRuleBlockReason({
  triggerType: draft.value.triggerType,
  triggerConfig: draft.value.triggerType === INTEGRATION_RUN_FINISHED_TRIGGER_TYPE
    ? normalizeIntegrationRunFinishedTriggerConfig({ ...draft.value.triggerConfig, job: draft.value.triggerConfig.job ?? { kind: 'stock_prep_pull' } })
    : draft.value.triggerConfig,
  conditionsCount: draft.value.conditions.conditions.length,
  actionTypes: draft.value.actions.map((action) => action.type),
  isZh: isZh.value,
  actionLabel: (type) => automationActionTypeLabel(type, isZh.value),
}))
const canApplyRunFinishedAlertTemplate = computed(() => (
  draft.value.actions.some((action) => action.type === INTEGRATION_RUN_FINISHED_ALERT_TEMPLATE.actionType)
  || draft.value.actions.length < 3
))
// ADR §4.3 alert template: fills the first DingTalk group message (or adds one) with run.* title / body templates.
// The destination group is still the author's choice (bound per sheet + creator on the server).
function applyRunFinishedAlertTemplate(): void {
  let target = draft.value.actions.find((action) => action.type === INTEGRATION_RUN_FINISHED_ALERT_TEMPLATE.actionType)
  if (!target) {
    if (draft.value.actions.length >= 3) return
    const blank = draft.value.actions.length === 1 && draft.value.actions[0].type === 'update_record' && !draft.value.actions[0].persisted
    target = createDraftAction(INTEGRATION_RUN_FINISHED_ALERT_TEMPLATE.actionType as AutomationActionType)
    if (blank) draft.value.actions.splice(0, 1, target)
    else draft.value.actions.push(target)
  }
  target.config.titleTemplate = INTEGRATION_RUN_FINISHED_ALERT_TEMPLATE.titleTemplate
  target.config.bodyTemplate = INTEGRATION_RUN_FINISHED_ALERT_TEMPLATE.bodyTemplate
}
const fwbTemplateFields = ref<Array<{ id: string; label: string }>>([])
const fwbRecordLinkFields = ref<FwbRecordLinkOption[]>([])
type FwbTargetField = ReturnType<typeof sheetFieldsToFwbTargets>[number]
const fwbLinkedTargetFields = ref<Record<string, FwbTargetField[]>>({})
const fwbLinkedTargetErrors = ref<Record<string, string>>({})
const fwbLinkedTargetLoading = ref<Record<string, true>>({})
const fwbActiveVersionId = ref('')
const fwbConfirmingDraftId = ref<string | null>(null)
const fwbConfirmErrors = ref<Record<string, string>>({})
const fwbConfirmationGeneration = new Map<string, number>()
const fwbConfirmingRequestGeneration = new Map<string, number>()
let fwbTemplateLoadGeneration = 0
const fwbCreateTargetFields = computed(() => sheetFieldsToFwbTargets(props.fields))
const DEFAULT_CRON_PRESET = '0 * * * *'
const CRON_PRESET_VALUES: readonly string[] = ['*/5 * * * *', '0 * * * *', '0 0 * * *', '0 0 * * 1']
const cronPreset = ref(DEFAULT_CRON_PRESET)
/**
 * A7a: the preset select must open on the SAVED cron. It used to keep whatever the previous open left
 * (initially hourly), and buildPayload writes the preset over `cron`, so renaming a saved daily rule silently
 * turned it hourly. A saved expression that is not a preset opens as 'custom' (edited in place, not rewritten).
 */
function cronPresetForDraft(d: Draft): string {
  if (d.triggerType !== 'schedule.cron') return DEFAULT_CRON_PRESET
  const cron = typeof d.triggerConfig.cron === 'string' ? d.triggerConfig.cron.trim() : ''
  if (!cron) return props.rule?.id ? 'custom' : DEFAULT_CRON_PRESET
  return CRON_PRESET_VALUES.includes(cron) ? cron : 'custom'
}
const dingTalkDestinations = ref<DingTalkGroupDestination[]>([])
const dingTalkDestinationsError = ref('')
const dingTalkDestinationsReloading = ref(false)

// 客户反馈 2026-10-21 (c): after adding a group in API & Webhooks > DingTalk Groups, pick it up without
// closing the editor (and losing the unsaved draft).
async function reloadDingTalkDestinations() {
  if (!props.client || dingTalkDestinationsReloading.value) return
  dingTalkDestinationsReloading.value = true
  try {
    dingTalkDestinations.value = await props.client.listDingTalkGroups(props.sheetId)
    dingTalkDestinationsError.value = ''
  } catch (err) {
    dingTalkDestinationsError.value = err instanceof Error ? err.message : 'Failed to load DingTalk groups'
  } finally {
    dingTalkDestinationsReloading.value = false
  }
}
// start_approval template picker. Empty (incl. on a 401/403 for an author lacking `approvals:read`) →
// the config block degrades to a free-text template-id input; the select is never a hard dependency.
const approvalTemplates = ref<Array<{ id: string; name?: string }>>([])
// G-B2-27: create_record's target-sheet picker. Empty (no client, listSheets() unavailable/failed,
// or the base simply has no other sheets yet) → the config block degrades to the original free-text
// sheet-ID input further below — never a hard dependency, same shape as approvalTemplates above.
const availableSheets = ref<MetaSheet[]>([])
const targetSheetOptions = computed(() => automationTargetSheetOptions(availableSheets.value))
// Per-action manual-vs-dropdown override for the target-sheet field, keyed by the action's stable
// draftId (survives reordering, unlike an array index). Undefined means "no explicit choice yet" —
// isManualTargetSheetEntry then defaults to manual whenever the currently-configured sheet id isn't
// among targetSheetOptions, so an off-list value (cross-base sheet, or set before listSheets loaded)
// is always visible/editable rather than silently swallowed by a dropdown that can't represent it.
const manualTargetSheetOverride = ref<Record<string, boolean>>({})

/**
 * The target-sheet options for ONE create_record action. Default: the whole readable-sheet roster
 * (unchanged G-B2-27 behaviour). #5756 follow-up round-3 - when the action declares `targetBaseId`, the
 * roster is SCOPED to that base: GET /api/multitable/sheets returns sheets from every base the author can
 * read, but each row carries `baseId`, which `automationTargetSheetOptions` drops. Scoping here makes an
 * offered option provably inside the declared base (a pick cannot silently address a different one)
 * WITHOUT withholding the control from the legal `targetBaseId == this base` shape (XW-3b). Rows with no
 * baseId (legacy/null) are excluded rather than assumed local: unprovable is not the same as local. An
 * empty result degrades the field to the free-text input below - the only way to author an id you cannot
 * see. Hoisted `function` (not a computed) so it can call the equally hoisted crossBaseTargetOf without a
 * TDZ on the consts declared further down.
 */
function targetSheetOptionsFor(action: DraftAction): AutomationTargetSheetOption[] {
  const target = crossBaseTargetOf(action)
  if (!target || target.kind !== 'create') return targetSheetOptions.value
  return automationTargetSheetOptions(
    availableSheets.value.filter((sheet) => typeof sheet.baseId === 'string' && sheet.baseId.trim() === target.targetBaseId),
  )
}

function isManualTargetSheetEntry(action: DraftAction): boolean {
  const override = manualTargetSheetOverride.value[action.draftId]
  if (override !== undefined) return override
  const current = typeof action.config.targetSheetId === 'string' ? action.config.targetSheetId.trim() : ''
  if (!current) return false
  // Against the SCOPED list for a cross-base create: an id that is not provably in the declared base
  // must stay visible in the text box, not be swallowed by a dropdown that cannot represent it.
  return !targetSheetOptionsFor(action).some((opt) => opt.value === current)
}

function toggleManualTargetSheetEntry(action: DraftAction) {
  manualTargetSheetOverride.value[action.draftId] = !isManualTargetSheetEntry(action)
}
const personRecipientSuggestions = ref<Record<number, MetaSheetPermissionCandidate[]>>({})
const personRecipientLoading = ref<Record<number, boolean>>({})
const personRecipientErrors = ref<Record<number, string>>({})

type PersonRecipientDirectoryEntry = {
  label: string
  subtitle?: string
  dingtalkBound?: boolean | null
  dingtalkGrantEnabled?: boolean | null
  dingtalkPersonDeliveryAvailable?: boolean | null
}

const personRecipientDirectory = ref<Record<string, PersonRecipientDirectoryEntry>>({})
// 客户反馈 2026-10-21 item 1 (review round 1): whether the SENDER would reach each local user id of a DingTalk
// person action — from the server preflight (the sender's own query), not from the sheet roster, which only
// lists users with a multitable role. Reset on every open so a binding fixed since then is re-checked.
const personRecipientStatus = useDingTalkPersonRecipientStatus({
  client: () => props.client,
  sheetId: () => props.sheetId,
})
// send_notification recipient picker state, keyed by picker key (top-level: action.draftId;
// branch rows: see notificationPickerKey). Search text lives here rather than in the draft so
// typing a query never dirties the rule. Resolved names/emails are read from
// personRecipientDirectory (shared with the DingTalk person picker; same candidate endpoint).
const notificationRecipientSearch = ref<Record<string, string>>({})
const notificationRecipientSuggestions = ref<Record<string, MetaSheetPermissionCandidate[]>>({})
const notificationRecipientLoading = ref<Record<string, boolean>>({})
const notificationRecipientErrors = ref<Record<string, string>>({})
// ids looked up by exact id against the sheet roster and NOT found — their chip carries the
// "unmatched" badge. An id whose lookup failed (e.g. no search permission) is neither resolved nor
// a miss: it renders as a plain raw-id chip, still removable.
const notificationRecipientMisses = ref<Record<string, boolean>>({})
const notificationRecipientResolveInFlight = new Set<string>()
const notificationRecipientLookupFailedAt = new Map<string, number>()
let notificationRecipientSuggestionLoadId = 0
const copiedPreviewKey = ref('')
let personRecipientSuggestionLoadId = 0
let copiedPreviewResetTimer: ReturnType<typeof setTimeout> | null = null
const { isZh } = useLocale()

// ── T1-3 / T1-2 trigger exposure (approval.completed + webhook.received) ──
const APPROVAL_COMPLETED_OUTCOME_OPTIONS = ['approved', 'rejected', 'revoked', 'cancelled'] as const
type ApprovalCompletedOutcome = (typeof APPROVAL_COMPLETED_OUTCOME_OPTIONS)[number]
// FE mirror of the backend save allowlist (record-less v1): non-notification actions are save-rejected
// server-side; mirroring here blocks a doomed save with a visible reason instead of a round-trip error.
// FWB (write_approval_form_values) is admitted on approval.completed when the flag is ON, and also
// when a persisted FWB action is present so a flag-OFF re-open never claims the action is "disallowed"
// and silently blocks a lossless re-save of the rest of the rule.
const APPROVAL_COMPLETED_SIDE_EFFECT_ACTION_TYPES = new Set<string>([
  'send_notification',
  'send_webhook',
  'send_email',
  'send_dingtalk_group_message',
  'send_dingtalk_person_message',
])
const approvalCompletedAllowedActionTypes = computed(() => {
  const allowed = new Set<string>(APPROVAL_COMPLETED_SIDE_EFFECT_ACTION_TYPES)
  if (fwbWritebackEnabled.value || draft.value.actions.some((action) => isFwbActionType(action.type))) {
    allowed.add(FWB_ACTION_TYPE)
  }
  return allowed
})
// A-2b: the approval card additionally mounts on the pending-task trigger (and ONLY there).
const APPROVAL_TASK_CREATED_FE_ALLOWED_ACTION_TYPES = computed(() => new Set<string>([
  ...APPROVAL_COMPLETED_SIDE_EFFECT_ACTION_TYPES,
  'send_dingtalk_approval_card',
]))

function approvalCompletedOutcomeLabel(outcome: ApprovalCompletedOutcome): string {
  const zh = isZh.value
  switch (outcome) {
    case 'approved': return zh ? '通过' : 'Approved'
    case 'rejected': return zh ? '拒绝' : 'Rejected'
    case 'revoked': return zh ? '撤销' : 'Revoked'
    case 'cancelled': return zh ? '取消' : 'Cancelled'
  }
}

// Checkbox model over triggerConfig.outcomes; empty selection degrades to the backend default
// (approved-only) so an all-unchecked state can never persist a never-firing rule.
const approvalCompletedOutcomes = computed<string[]>({
  get: () => {
    const raw = draft.value.triggerConfig.outcomes
    const valid = Array.isArray(raw)
      ? raw.filter((entry): entry is string => typeof entry === 'string' && (APPROVAL_COMPLETED_OUTCOME_OPTIONS as readonly string[]).includes(entry))
      : []
    return valid.length ? valid : ['approved']
  },
  set: (value) => {
    draft.value.triggerConfig.outcomes = value
  },
})

// A-2a: same structural gates as approval.completed (templateId required, no conditions,
// notification-family actions only) — mirrored so the reason names the right trigger.
const approvalTaskCreatedBlockReason = computed<string>(() => {
  if (draft.value.triggerType !== 'approval.task_created') return ''
  const zh = isZh.value
  const templateId = typeof draft.value.triggerConfig.templateId === 'string' ? draft.value.triggerConfig.templateId.trim() : ''
  if (!templateId) return zh ? '请选择审批模板。' : 'Select an approval template.'
  if (draft.value.conditions.conditions.length > 0) {
    return zh ? '审批待办触发器不支持触发条件，请先移除所有条件。' : 'The approval-task trigger does not support conditions — remove them first.'
  }
  const disallowed = draft.value.actions.find((action) => !APPROVAL_TASK_CREATED_FE_ALLOWED_ACTION_TYPES.value.has(action.type))
  if (disallowed) {
    const label = automationActionTypeLabel(disallowed.type, zh)
    return zh
      ? `动作「${label}」不可用于审批待办触发器（仅支持通知类动作与审批卡片）。`
      : `Action "${label}" is not allowed on the approval-task trigger (notification-family actions and the approval card only).`
  }
  return ''
})

// FWB placement: write_approval_form_values is only legal on approval.completed. Surface a block
// when the draft still carries FWB under any other trigger (e.g. the author switched triggers).
const fwbWrongTriggerBlockReason = computed<string>(() => {
  if (draft.value.triggerType === 'approval.completed') return ''
  if (!draft.value.actions.some((action) => isFwbActionType(action.type))) return ''
  return isZh.value
    ? '审批数据回写仅可用于「审批完成」触发器，请切换触发器或移除该动作。'
    : 'Approval-data writeback is only allowed on the approval.completed trigger — switch the trigger or remove the action.'
})

const approvalCompletedBlockReason = computed<string>(() => {
  if (draft.value.triggerType !== 'approval.completed') return ''
  const zh = isZh.value
  const templateId = typeof draft.value.triggerConfig.templateId === 'string' ? draft.value.triggerConfig.templateId.trim() : ''
  if (!templateId) return zh ? '请选择审批模板。' : 'Select an approval template.'
  if (draft.value.conditions.conditions.length > 0) {
    return zh ? '审批完成触发器不支持触发条件，请先移除所有条件。' : 'The approval-completed trigger does not support conditions — remove them first.'
  }
  const disallowed = draft.value.actions.find((action) => !approvalCompletedAllowedActionTypes.value.has(action.type))
  if (disallowed) {
    const label = automationActionTypeLabel(disallowed.type, zh)
    return zh
      ? `动作「${label}」不可用于审批完成触发器（仅支持通知类动作${fwbWritebackEnabled.value ? '与审批回写' : ''}）。`
      : `Action "${label}" is not allowed on the approval-completed trigger (notification-family actions${fwbWritebackEnabled.value ? ' and approval writeback' : ''} only).`
  }
  // FWB D1: when a writeback action is present, outcomes must be approved-only (or default).
  if (draft.value.actions.some((action) => isFwbActionType(action.type))) {
    const outcomes = approvalCompletedOutcomes.value
    if (!(outcomes.length === 1 && outcomes[0] === 'approved')) {
      return zh
        ? '审批数据回写仅支持「通过」结果，请将完成结果设为仅通过。'
        : 'Approval-data writeback only supports the approved outcome — set completion outcomes to approved only.'
    }
  }
  return ''
})

// T1-2: the read API redacts the stored inbound-webhook secret, so a hydrated rule proves a secret
// exists without exposing it — the editor keeps it unless the user types a replacement.
const savedWebhookSecretConfigured = computed(() => {
  if (props.rule?.triggerType !== 'webhook.received') return false
  const config = props.rule?.triggerConfig as Record<string, unknown> | undefined
  return typeof config?.secret === 'string' && (config.secret as string).length > 0
})

const SUPPORTED_SELECTABLE_ACTION_TYPES: AutomationActionType[] = [
  'update_record',
  'create_record',
  'send_webhook',
  'send_notification',
  'start_approval',
  'send_email',
  'send_dingtalk_group_message',
  'send_dingtalk_person_message',
  // A-2b: approval card — recipient comes from the approval.task_created event, config is empty.
  'send_dingtalk_approval_card',
  // T0-3: the editor AUTHORS only the safe shape — a same-base trigger-record delete; there are no
  // cross-base target inputs here. #5739 泛化 changed what a SAVE does, not what it authors: a config
  // loaded with the cross-base triple (targetBaseId/targetSheetId/targetRecordId) is now PRESERVED
  // verbatim instead of being flattened to `{}` (flattening silently retargeted a foreign delete onto
  // the local trigger record). Such an action renders the cross-base banner + the cross-base warning and
  // ack wording, and its acknowledgement is NOT pre-checked — see crossBaseTargetOf().
  'delete_record',
  'wait_for_callback',
  'condition_branch',
  'parallel_branch',
  // lock_record is now a complete contract (record-locking storage + write-path enforcement, rank 8),
  // so it is a first-class selectable action — both for new rules and to keep existing lock_record rules
  // editable (it must appear in SUPPORTED so an existing rule's option isn't dropped to empty).
  'lock_record',
]

// A6-3-2a: BRANCH_AUTHORABLE_ACTION_TYPES (the v1 in-branch action subset) is imported from
// ../utils/conditionBranchAuthoring — the single source of truth shared with the seam + tests.

// lock_record is now a complete contract (record-locking storage + write-path enforcement), so it is
// re-exposed in the rule-editor dropdown (reversing the #2278 stop-gap that hid the then-broken action).
const UNSUPPORTED_SELECTABLE_ACTION_TYPES: AutomationActionType[] = []

function isUnsupportedSelectableActionType(type: AutomationActionType): boolean {
  return UNSUPPORTED_SELECTABLE_ACTION_TYPES.includes(type)
}

// 1c: `actionCount` defaults to the draft's own count (the Form rows); the node library asks for the row
// addAction() would append, counted with that row — the same list that row's select would then show.
function selectableActionTypes(
  currentType: AutomationActionType,
  actionCount: number = draft.value.actions.length,
  actionIndex?: number,
): AutomationActionType[] {
  const index = actionIndex ?? actionCount - 1
  const types: AutomationActionType[] = [...SUPPORTED_SELECTABLE_ACTION_TYPES]
  // FWB: newly selectable only when flag ON + approval.completed; a loaded FWB action always remains
  // in the option list so it is never silently dropped from the UI.
  if (isFwbActionSelectable(
    fwbWritebackEnabled.value,
    draft.value.triggerType,
    currentType,
    approvalCompletedOutcomes.value,
  )) {
    if (!types.includes(FWB_ACTION_TYPE)) types.push(FWB_ACTION_TYPE)
  }
  // R-69 1b-iii: run_integration_job — new only with the switch ON and a schedule.cron trigger; a loaded one
  // always stays listed (never silently dropped). Top-level only: not in any branch-authorable list.
  // R-69 I6d fix round 2 (F2): and only on a rule with ONE action row — the job is its rule's only action.
  if (isRunIntegrationJobSelectable(integrationRunActionEnabled.value, draft.value.triggerType, currentType, actionCount)) {
    if (!types.includes(RUN_INTEGRATION_JOB_ACTION_TYPE)) types.push(RUN_INTEGRATION_JOB_ACTION_TYPE)
  }
  // iPaaS S3-b1: new rows only with the switch on, a cron or interval trigger, and no suspending sibling.
  // A row that already is call_connection stays listed so a loaded rule is never quietly dropped.
  if (isCallConnectionSelectable({
    switchOn: callConnectionEnabled.value,
    triggerType: draft.value.triggerType,
    currentType,
    siblingTypes: callConnectionSiblingTypes(currentType),
  })) {
    if (!types.includes(CALL_CONNECTION_ACTION_TYPE)) types.push(CALL_CONNECTION_ACTION_TYPE)
  }
  // iPaaS S4-c: a new reshape step needs both switches and an earlier named read or reshape step.
  // A row that already is one stays listed, so a loaded rule is never quietly dropped.
  if (isTransformRecordsSelectable({
    callOn: callConnectionEnabled.value,
    stepOutputsOn: stepOutputsEnabled.value,
    currentType,
    earlierNamed: hasNamedProducerBefore(index),
  })) {
    if (!types.includes(TRANSFORM_RECORDS_ACTION_TYPE)) types.push(TRANSFORM_RECORDS_ACTION_TYPE)
  }
  if (draftCarriesCallConnection.value) {
    return types.filter((type) => type === currentType || !CALL_CONNECTION_SUSPENDING_TYPES.includes(type))
      .concat(isUnsupportedSelectableActionType(currentType) && !types.includes(currentType) ? [currentType] : [])
  }
  if (isUnsupportedSelectableActionType(currentType) && !types.includes(currentType)) {
    types.push(currentType)
  }
  return types
}

/** The Form type select's :disabled for one option — shared with the Flow node library (1c). */
function actionTypeOptionDisabled(type: AutomationActionType): boolean {
  return isUnsupportedSelectableActionType(type) || isDeletedTriggerBlockedActionType(type)
}

interface ActionChoice {
  type: AutomationActionType
  disabled: boolean
  label: string
}

/**
 * The options of one type select. A read or a conversion that cannot be chosen at this place stays in the list, greyed,
 * with the reason the node library gives; while its switch is off it is not there at all.
 */
function actionChoices(
  currentType: AutomationActionType,
  offered: readonly AutomationActionType[],
  { readsOn, earlierNamed }: { readsOn: boolean; earlierNamed: boolean },
): ActionChoice[] {
  const choices = offered.map((type) => ({ type, disabled: actionTypeOptionDisabled(type), label: automationActionTypeLabel(type, isZh.value) }))
  const known = !readsOn ? [] : stepOutputsEnabled.value ? [CALL_CONNECTION_ACTION_TYPE, TRANSFORM_RECORDS_ACTION_TYPE] as const : [CALL_CONNECTION_ACTION_TYPE] as const
  for (const type of known) {
    if (offered.includes(type)) continue
    const reason = flowLibraryLockReasonFor(type, { addBlockedReason: '', offered, siblingTypes: callConnectionSiblingTypes(currentType), earlierNamed })
    const name = automationActionTypeLabel(type, isZh.value)
    choices.push({ type, disabled: true, label: isZh.value ? `${name}（${reason}）` : `${name} (${reason})` })
  }
  return choices
}

const formActionChoices = (currentType: AutomationActionType, index: number) => actionChoices(
  currentType,
  selectableActionTypes(currentType, draft.value.actions.length, index),
  { readsOn: callConnectionEnabled.value, earlierNamed: hasNamedProducerBefore(index) },
)

function fwbActionReadOnly(action: DraftAction): boolean {
  return isFwbActionReadOnly(
    fwbWritebackEnabled.value,
    draft.value.triggerType,
    action.config.fwbWasPersisted === true,
    approvalCompletedOutcomes.value,
  )
}

function fwbReadOnlyMessage(_action: DraftAction): string {
  return fwbReadOnlyStatusMessage(
    isZh.value,
    fwbWritebackEnabled.value,
    draft.value.triggerType,
    approvalCompletedOutcomes.value,
  )
}

function fwbConfirmationStateFor(action: DraftAction): FwbMappingConfirmationState {
  const state = action.config.fwbConfirmationState
  if (state === 'confirming' || state === 'confirmed' || state === 'unconfirmed') return state
  return action.config.confirmationHash ? 'confirmed' : 'unconfirmed'
}

function fwbWriteModeFor(action: DraftAction): 'create' | 'update' {
  return action.config.fwbWriteMode === 'update' ? 'update' : 'create'
}

function fwbConfiguredRecordLinkFieldId(action: DraftAction): string {
  return typeof action.config.recordLinkFieldId === 'string'
    ? action.config.recordLinkFieldId.trim()
    : ''
}

function fwbRecordLinkFor(action: DraftAction): FwbRecordLinkOption | null {
  const fieldId = fwbConfiguredRecordLinkFieldId(action)
  return fwbRecordLinkFields.value.find((field) => field.id === fieldId) ?? null
}

function fwbRecordLinkOptionsFor(action: DraftAction): FwbRecordLinkOption[] {
  const options = [...fwbRecordLinkFields.value]
  const configuredId = fwbConfiguredRecordLinkFieldId(action)
  if (configuredId && !options.some((field) => field.id === configuredId)) {
    options.push({
      id: configuredId,
      label: isZh.value ? '不可用关联字段' : 'Unavailable record-link field',
      baseId: '',
      sheetId: '',
    })
  }
  return options
}

function fwbTargetFieldsFor(action: DraftAction): FwbTargetField[] {
  if (fwbWriteModeFor(action) === 'create') return fwbCreateTargetFields.value
  const link = fwbRecordLinkFor(action)
  return link ? (fwbLinkedTargetFields.value[link.sheetId] ?? []) : []
}

function fwbTargetSchemaSignatureFor(action: DraftAction): string {
  const link = fwbRecordLinkFor(action)
  return JSON.stringify({
    mode: fwbWriteModeFor(action),
    recordLinkFieldId: link?.id ?? '',
    baseId: link?.baseId ?? '',
    sheetId: link?.sheetId ?? props.sheetId,
    fields: fwbTargetFieldsFor(action),
  })
}

function fwbTargetHint(action: DraftAction): string {
  if (fwbWriteModeFor(action) === 'create') {
    return isZh.value
      ? '目标表：当前规则所属表（新建记录）'
      : 'Target sheet: this rule’s sheet (creates a new record)'
  }
  const link = fwbRecordLinkFor(action)
  if (!link) {
    if (fwbConfiguredRecordLinkFieldId(action)) {
      return isZh.value
        ? '原关联记录字段已失效，请重新选择；切换后需重新配置字段映射。'
        : 'The previous record-link field is unavailable. Select another field and reconfigure the mappings.'
    }
    return isZh.value
      ? '请选择审批表单中的关联记录字段。'
      : 'Select a record-link field from the approval form.'
  }
  return isZh.value
    ? `目标表：由「${link.label}」固定关联的表（更新所选记录）`
    : `Target sheet: the sheet pinned by “${link.label}” (updates the selected record)`
}

async function loadFwbLinkedTargetFields(sheetId: string): Promise<void> {
  const id = sheetId.trim()
  if (!id || fwbLinkedTargetFields.value[id] || fwbLinkedTargetLoading.value[id] || !props.client) return
  const templateGeneration = fwbTemplateLoadGeneration
  fwbLinkedTargetLoading.value = { ...fwbLinkedTargetLoading.value, [id]: true }
  const nextErrors = { ...fwbLinkedTargetErrors.value }
  delete nextErrors[id]
  fwbLinkedTargetErrors.value = nextErrors
  try {
    const result = await props.client.listFields(id)
    if (templateGeneration !== fwbTemplateLoadGeneration) return
    fwbLinkedTargetFields.value = {
      ...fwbLinkedTargetFields.value,
      [id]: sheetFieldsToFwbTargets(Array.isArray(result.fields) ? result.fields : []),
    }
  } catch {
    if (templateGeneration !== fwbTemplateLoadGeneration) return
    // Do not cache a transient failure as an empty schema. Confirmation and save stay fail-closed,
    // while the explicit retry lets the author recover without closing the drawer.
    fwbLinkedTargetErrors.value = {
      ...fwbLinkedTargetErrors.value,
      [id]: isZh.value
        ? '目标表字段加载失败，无法确认映射。'
        : 'Target-sheet fields could not be loaded, so the mapping cannot be confirmed.',
    }
  } finally {
    if (templateGeneration === fwbTemplateLoadGeneration) {
      const nextLoading = { ...fwbLinkedTargetLoading.value }
      delete nextLoading[id]
      fwbLinkedTargetLoading.value = nextLoading
    }
  }
}

function fwbLinkedTargetErrorFor(action: DraftAction): string {
  const link = fwbRecordLinkFor(action)
  return link ? (fwbLinkedTargetErrors.value[link.sheetId] ?? '') : ''
}

function fwbLinkedTargetLoadingFor(action: DraftAction): boolean {
  const link = fwbRecordLinkFor(action)
  return !!(link && fwbLinkedTargetLoading.value[link.sheetId])
}

function retryFwbLinkedTargetFields(action: DraftAction): void {
  const link = fwbRecordLinkFor(action)
  if (link) void loadFwbLinkedTargetFields(link.sheetId)
}

function fwbConfirmErrorFor(action: DraftAction): string {
  return fwbConfirmErrors.value[action.draftId] ?? ''
}

function setFwbConfirmError(action: DraftAction, message: string): void {
  const next = { ...fwbConfirmErrors.value }
  if (message) next[action.draftId] = message
  else delete next[action.draftId]
  fwbConfirmErrors.value = next
}

async function confirmFwbMappingReset(action: DraftAction): Promise<boolean> {
  if (!Array.isArray(action.config.fwbMappings) || action.config.fwbMappings.length === 0) return true
  try {
    await ElMessageBox.confirm(
      isZh.value
        ? '切换写入方式或关联字段会清空当前字段映射，是否继续？'
        : 'Changing the write mode or record-link field clears the current field mappings. Continue?',
      isZh.value ? '确认清空映射' : 'Clear field mappings?',
      {
        type: 'warning',
        confirmButtonText: isZh.value ? '清空并切换' : 'Clear and switch',
        cancelButtonText: isZh.value ? '取消' : 'Cancel',
      },
    )
    return true
  } catch {
    return false
  }
}

function resetFwbConfirmation(action: DraftAction): void {
  advanceFwbConfirmationGeneration(action.draftId)
  action.config.confirmationHash = ''
  action.config.fwbConfirmationState = 'unconfirmed'
}

async function onFwbWriteModeChange(action: DraftAction, value: unknown): Promise<void> {
  if (fwbActionReadOnly(action)) return
  const nextMode = value === 'update' ? 'update' : 'create'
  if (nextMode === fwbWriteModeFor(action) || !await confirmFwbMappingReset(action)) return
  action.config.fwbWriteMode = nextMode
  if (action.config.fwbWriteMode === 'create') action.config.recordLinkFieldId = ''
  action.config.fwbMappings = []
  setFwbConfirmError(action, '')
  resetFwbConfirmation(action)
}

async function onFwbRecordLinkFieldChange(action: DraftAction, value: unknown): Promise<void> {
  if (fwbActionReadOnly(action)) return
  const nextFieldId = typeof value === 'string' ? value : ''
  if (nextFieldId === fwbConfiguredRecordLinkFieldId(action) || !await confirmFwbMappingReset(action)) return
  action.config.recordLinkFieldId = nextFieldId
  action.config.fwbMappings = []
  setFwbConfirmError(action, '')
  resetFwbConfirmation(action)
  const link = fwbRecordLinkFor(action)
  if (link) void loadFwbLinkedTargetFields(link.sheetId)
}

function advanceFwbConfirmationGeneration(draftId: string): number {
  const next = (fwbConfirmationGeneration.get(draftId) ?? 0) + 1
  fwbConfirmationGeneration.set(draftId, next)
  return next
}

function onFwbMappingsUpdate(action: DraftAction, next: FwbMappingDraft[]): void {
  if (fwbActionReadOnly(action)) return
  advanceFwbConfirmationGeneration(action.draftId)
  action.config.fwbMappings = next
  setFwbConfirmError(action, '')
  action.config.confirmationHash = ''
  action.config.fwbConfirmationState = 'unconfirmed'
}

function onFwbInvalidateConfirmation(action: DraftAction): void {
  if (fwbActionReadOnly(action)) return
  advanceFwbConfirmationGeneration(action.draftId)
  setFwbConfirmError(action, '')
  action.config.confirmationHash = ''
  action.config.fwbConfirmationState = 'unconfirmed'
}

async function onFwbRequestConfirmation(action: DraftAction, mappings: FwbExecutorMapping[]): Promise<void> {
  if (fwbActionReadOnly(action) || !props.client) return
  if (!canSelectNewFwbAction(
    fwbWritebackEnabled.value,
    draft.value.triggerType,
    approvalCompletedOutcomes.value,
  ) && !action.config.fwbWasPersisted) {
    return
  }
  const templateId = typeof draft.value.triggerConfig.templateId === 'string'
    ? draft.value.triggerConfig.templateId.trim()
    : ''
  const sourceTemplateVersionId = (typeof action.config.sourceTemplateVersionId === 'string'
    && action.config.sourceTemplateVersionId.trim())
    || fwbActiveVersionId.value
  if (!templateId || !sourceTemplateVersionId) {
    setFwbConfirmError(action, isZh.value
      ? '请先选择审批模板（需有已发布版本）。'
      : 'Select an approval template with an active published version first.')
    return
  }
  const writeMode = fwbWriteModeFor(action)
  const recordLink = writeMode === 'update' ? fwbRecordLinkFor(action) : null
  if (writeMode === 'update' && !recordLink) {
    setFwbConfirmError(action, isZh.value
      ? '请先选择审批表单中的关联记录字段。'
      : 'Select an approval-form record-link field first.')
    return
  }
  try {
    await ElMessageBox.confirm(
      isZh.value
        ? (writeMode === 'update'
            ? '审批表单中的已映射值将更新关联记录，并按目标表的现有权限向读者可见。确认继续吗？'
            : '审批表单中的已映射值将写入当前多维表，并按该表的现有权限向读者可见。确认继续吗？')
        : (writeMode === 'update'
            ? 'Mapped approval-form values will update the linked record and become visible under the target sheet’s access rules. Continue?'
            : 'Mapped approval-form values will be written to this table and become visible under its current access rules. Continue?'),
      isZh.value ? '确认审批数据回写' : 'Confirm approval data writeback',
      {
        type: 'warning',
        confirmButtonText: isZh.value ? '确认并生成凭据' : 'Confirm and generate confirmation',
        cancelButtonText: isZh.value ? '取消' : 'Cancel',
      },
    )
  } catch {
    return
  }
  setFwbConfirmError(action, '')
  const requestGeneration = advanceFwbConfirmationGeneration(action.draftId)
  const requestSubject = {
    templateId,
    sourceTemplateVersionId,
    targetSchemaSignature: fwbTargetSchemaSignatureFor(action),
    writeMode,
    recordLinkFieldId: recordLink?.id ?? '',
    draftMappings: JSON.stringify(action.config.fwbMappings ?? []),
    executorMappings: JSON.stringify(mappings),
  }
  fwbConfirmingDraftId.value = action.draftId
  fwbConfirmingRequestGeneration.set(action.draftId, requestGeneration)
  action.config.fwbConfirmationState = 'confirming'
  action.config.sourceTemplateVersionId = sourceTemplateVersionId
  try {
    // Server owns the hash — never compute confirmationHash on the client.
    const result = await props.client.confirmFwbWriteback(props.sheetId, {
      templateId,
      sourceTemplateVersionId,
      mappings,
      ...(writeMode === 'update'
        ? { mode: 'update' as const, recordLinkFieldId: recordLink!.id }
        : {}),
    })
    const currentAction = draft.value.actions.find((candidate) => candidate.draftId === action.draftId)
    const currentTemplateId = typeof draft.value.triggerConfig.templateId === 'string'
      ? draft.value.triggerConfig.templateId.trim()
      : ''
    const subjectStillCurrent =
      currentAction === action
      && isFwbActionType(currentAction.type)
      && fwbConfirmationGeneration.get(action.draftId) === requestGeneration
      && currentTemplateId === requestSubject.templateId
      && currentAction.config.sourceTemplateVersionId === requestSubject.sourceTemplateVersionId
      && JSON.stringify(currentAction.config.fwbMappings ?? []) === requestSubject.draftMappings
      && JSON.stringify(mappings) === requestSubject.executorMappings
      && fwbWriteModeFor(currentAction) === requestSubject.writeMode
      && (typeof currentAction.config.recordLinkFieldId === 'string'
        ? currentAction.config.recordLinkFieldId
        : '') === requestSubject.recordLinkFieldId
      && fwbTargetSchemaSignatureFor(currentAction) === requestSubject.targetSchemaSignature
      && result.templateId === requestSubject.templateId
      && result.sourceTemplateVersionId === requestSubject.sourceTemplateVersionId
      && result.targetSheetId === (recordLink?.sheetId ?? props.sheetId)
    if (!subjectStillCurrent) return
    action.config.confirmationHash = result.confirmationHash
    action.config.sourceTemplateVersionId = result.sourceTemplateVersionId
    action.config.fwbConfirmationState = 'confirmed'
    // Keep a snapshot of the confirmed executor mappings for lossless re-save if the flag later flips off.
    action.config.fwbPersistedMappings = mappings
  } catch (e: unknown) {
    if (fwbConfirmationGeneration.get(action.draftId) !== requestGeneration) return
    action.config.confirmationHash = ''
    action.config.fwbConfirmationState = 'unconfirmed'
    setFwbConfirmError(action, e instanceof Error
      ? e.message
      : (isZh.value ? '确认失败，请重试。' : 'Confirmation failed — try again.'))
  } finally {
    if (fwbConfirmingRequestGeneration.get(action.draftId) === requestGeneration) {
      fwbConfirmingRequestGeneration.delete(action.draftId)
    }
    if (fwbConfirmingDraftId.value === action.draftId && !fwbConfirmingRequestGeneration.has(action.draftId)) {
      fwbConfirmingDraftId.value = null
    }
  }
}

async function loadFwbTemplateSource(templateId: string): Promise<void> {
  const loadGeneration = ++fwbTemplateLoadGeneration
  const id = templateId.trim()
  if (!id) {
    fwbTemplateFields.value = []
    fwbRecordLinkFields.value = []
    fwbActiveVersionId.value = ''
    return
  }
  try {
    const detail = await getTemplate(id)
    const currentTemplateId = typeof draft.value.triggerConfig.templateId === 'string'
      ? draft.value.triggerConfig.templateId.trim()
      : ''
    if (loadGeneration !== fwbTemplateLoadGeneration || currentTemplateId !== id) return
    fwbTemplateFields.value = templateSchemaToFwbFields(detail.formSchema)
    fwbRecordLinkFields.value = templateSchemaToFwbRecordLinks(detail.formSchema)
    fwbActiveVersionId.value = typeof detail.activeVersionId === 'string' ? detail.activeVersionId : ''
    // Bind every FWB draft that lacks a version to the currently active one; a version drift
    // invalidates confirmation (hash subject includes sourceTemplateVersionId).
    for (const action of draft.value.actions) {
      if (!isFwbActionType(action.type)) continue
      if (!fwbActionReadOnly(action)) {
        const current = typeof action.config.sourceTemplateVersionId === 'string'
          ? action.config.sourceTemplateVersionId
          : ''
        if (!current && fwbActiveVersionId.value) {
          action.config.sourceTemplateVersionId = fwbActiveVersionId.value
        } else if (current && fwbActiveVersionId.value && current !== fwbActiveVersionId.value) {
          advanceFwbConfirmationGeneration(action.draftId)
          action.config.sourceTemplateVersionId = fwbActiveVersionId.value
          action.config.confirmationHash = ''
          action.config.fwbConfirmationState = 'unconfirmed'
        }
      }
      const link = fwbRecordLinkFor(action)
      if (fwbWriteModeFor(action) === 'update' && link) {
        void loadFwbLinkedTargetFields(link.sheetId)
      }
    }
  } catch {
    if (loadGeneration !== fwbTemplateLoadGeneration) return
    fwbTemplateFields.value = []
    fwbRecordLinkFields.value = []
    fwbActiveVersionId.value = ''
  }
}

const formViews = computed(() => (props.views ?? []).filter((view) =>
  view.type === 'form' && (!view.sheetId || view.sheetId === props.sheetId),
))
const internalViews = computed(() => (props.views ?? []).filter((view) => !view.sheetId || view.sheetId === props.sheetId))
const mergeViews = computed(() => mergeGridViews(props.views ?? [], props.sheetId))
const groupDestinationCandidateFields = computed(() => props.fields)
const recipientCandidateFields = computed(() => props.fields.filter((field) => field.type === 'user'))
const memberGroupRecipientCandidateFields = computed(() => props.fields.filter(isDingTalkMemberGroupRecipientField))
const dateReminderCandidateFields = computed(() => props.fields.filter((field) => field.type === 'date' || field.type === 'dateTime'))

// A7a (客户反馈 2026-09-24 #4c): the timezone this schedule trigger will be SAVED with, i.e. the clock the
// backend will run it on. The UI labels and buildPayload read the same helper, so what the editor shows is
// what gets saved: new schedule config → the business timezone; a saved rule of this schedule type with no
// stored timezone → stays UTC (legacy-preserve) until the explicit switch below.
const scheduleTriggerTimezone = computed(() => effectiveTriggerTimezone({
  triggerType: draft.value.triggerType,
  draftTimezone: draft.value.triggerConfig.timezone,
  storedRule: props.rule ?? null,
}))
// The cron expression that will be saved (buildPayload writes a non-custom preset over `cron`).
const effectiveCronExpression = computed(() => (
  cronPreset.value !== 'custom'
    ? cronPreset.value
    : (typeof draft.value.triggerConfig.cron === 'string' ? draft.value.triggerConfig.cron.trim() : '')
))
const cronSwitchImpact = computed(() => analyzeCronForBusinessSwitch(effectiveCronExpression.value, automationBusinessTimezone()))
const scheduleOnLegacyUtc = computed(() =>
  isTimezoneAwareTriggerType(draft.value.triggerType)
  && isUtcTriggerTimezone(scheduleTriggerTimezone.value)
  && !isUtcTriggerTimezone(automationBusinessTimezone())
  // N1: a cron expression that fires at the same instants on either clock (every 5 minutes, hourly, …)
  // needs no warning and no switch — the rule stays exactly as it is.
  && !(draft.value.triggerType === 'schedule.cron' && cronSwitchImpact.value.timezoneIndependent),
)
const dateReminderFieldType = computed(() => {
  const fieldId = typeof draft.value.triggerConfig.dateFieldId === 'string' ? draft.value.triggerConfig.dateFieldId : ''
  const type = props.fields.find((field) => field.id === fieldId)?.type
  return type === 'date' || type === 'dateTime' ? type : null
})
const timeOfDayModel = computed<string>({
  get: () => (typeof draft.value.triggerConfig.timeOfDay === 'string' ? draft.value.triggerConfig.timeOfDay : ''),
  // Cleared (Element Plus emits undefined/null) → '' = the backend's 09:00 default, as the old input saved.
  set: (value) => { draft.value.triggerConfig.timeOfDay = typeof value === 'string' ? value : '' },
})
const timeOfDayOptions = computed(() => triggerTimeOfDayOptions(draft.value.triggerConfig.timeOfDay))
const dateReminderExampleText = computed(() => automationDateReminderExampleText(
  dateReminderExample({
    offsetDays: draft.value.triggerConfig.offsetDays,
    direction: draft.value.triggerConfig.direction,
    timeOfDay: draft.value.triggerConfig.timeOfDay,
    timezone: scheduleTriggerTimezone.value,
    businessTimezone: automationBusinessTimezone(),
  }),
  scheduleTriggerTimezone.value,
  isZh.value,
))

/**
 * The ONLY path that moves a legacy UTC schedule onto the business timezone: explicit, confirmed, and for a
 * date reminder it re-expresses the stored time as the same instant ((hh + 8) mod 24 for Asia/Shanghai; an
 * empty time was the 09:00 UTC default → 17:00). A cron expression is kept verbatim and re-read on the
 * business clock (the confirm text says so).
 */
async function switchScheduleToBusinessTimezone(): Promise<void> {
  const triggerType = draft.value.triggerType
  if (triggerType !== 'schedule.date_field' && triggerType !== 'schedule.cron') return
  const businessTimezone = automationBusinessTimezone()
  const impact = triggerType === 'schedule.date_field'
    ? legacyUtcSwitchImpact(draft.value.triggerConfig.timeOfDay, businessTimezone)
    : null
  try {
    await ElMessageBox.confirm(
      impact
        ? automationSwitchToBusinessTimezoneConfirm({
          triggerType: 'schedule.date_field',
          impact,
          fieldType: dateReminderFieldType.value,
        }, isZh.value)
        : automationSwitchToBusinessTimezoneConfirm({ triggerType: 'schedule.cron', cron: cronSwitchImpact.value }, isZh.value),
      automationSwitchToBusinessTimezoneTitle(isZh.value),
      {
        type: 'warning',
        confirmButtonText: automationSwitchToBusinessTimezoneLabel(isZh.value),
        cancelButtonText: automationLabel('editor.cancel', isZh.value),
      },
    )
  } catch {
    return
  }
  if (impact) draft.value.triggerConfig.timeOfDay = impact.toTimeOfDay
  draft.value.triggerConfig.timezone = businessTimezone
}
const savedRuleHasDingTalkActions = computed(() => ruleHasDingTalkActions(props.rule))
// #5859: Test Run always executes the PERSISTED rule (client.testAutomationRule sends no body),
// so an already-saved rule with unsaved draft edits must not offer Test Run — it would silently
// run the stale saved version (e.g. empty notification recipients) instead of what's on screen.
// Reuses the B1-07 open-time snapshot as the dirty baseline (same one requestClose() uses).
const isDraftDirty = computed(() => draftFingerprint() !== draftSnapshot.value)
/** The draft without what the connection panel only shows: its list arrives later and changes nothing the rule holds. */
function draftFingerprint(): string {
  return JSON.stringify(draft.value, (_key, value: unknown) => {
    if (!isPlainRecord(value) || value.type !== CALL_CONNECTION_ACTION_TYPE || !isPlainRecord(value.config) || value.config.ccConfigId === undefined) return value
    return { ...value, config: buildCallConnectionConfig(value.config), rowLines: value.config.ccRowColumns ?? [] }
  })
}
const testRunBlockedBySavedRuleDirty = computed(() => !!props.rule?.id && isDraftDirty.value)
function dingTalkTestRunConfirmMessage(): string {
  const separator = isZh.value ? '' : ' '
  const messages = [automationLabel('testRun.warning', isZh.value)]
  if (hasMergedDraft.value) messages.push(automationLabel('mergeRows.simulated', isZh.value))
  return [...messages, automationLabel('testRun.confirmSuffix', isZh.value)].join(separator)
}

type ConditionOperatorOption = { value: ConditionOperator; label: string }
type ConditionPath = number[]
type ConditionEditorEntry =
  | {
    kind: 'group'
    group: ConditionGroup
    path: ConditionPath
    pathKey: string
    depth: number
    canAddGroup: boolean
  }
  | {
    kind: 'condition'
    condition: AutomationCondition
    path: ConditionPath
    pathKey: string
    depth: number
  }

const conditionOperators: ConditionOperatorOption[] = [
  { value: 'equals', label: 'Equals' },
  { value: 'not_equals', label: 'Not equals' },
  { value: 'contains', label: 'Contains' },
  { value: 'not_contains', label: 'Not contains' },
  { value: 'greater_than', label: 'Greater than' },
  { value: 'less_than', label: 'Less than' },
  { value: 'greater_or_equal', label: 'Greater or equal' },
  { value: 'less_or_equal', label: 'Less or equal' },
  { value: 'is_empty', label: 'Is empty' },
  { value: 'is_not_empty', label: 'Is not empty' },
  { value: 'in', label: 'In list' },
  { value: 'not_in', label: 'Not in list' },
]

const CONDITION_OPERATOR_LOOKUP = new Map(conditionOperators.map((operator) => [operator.value, operator]))
const EMPTY_VALUE_OPERATOR_OPTIONS = ['is_empty', 'is_not_empty'] as const
const EQUALITY_OPERATOR_OPTIONS = ['equals', 'not_equals', 'in', 'not_in', 'is_empty', 'is_not_empty'] as const
const TEXT_OPERATOR_OPTIONS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'in',
  'not_in',
  'is_empty',
  'is_not_empty',
] as const
const COMPARABLE_OPERATOR_OPTIONS = [
  'equals',
  'not_equals',
  'greater_than',
  'less_than',
  'greater_or_equal',
  'less_or_equal',
  'in',
  'not_in',
  'is_empty',
  'is_not_empty',
] as const
const MULTI_VALUE_OPERATOR_OPTIONS = [
  'contains',
  'not_contains',
  'in',
  'not_in',
  'is_empty',
  'is_not_empty',
] as const
const MAX_CONDITION_GROUP_DEPTH = 5

function optionsFromOperators(operators: readonly ConditionOperator[]): ConditionOperatorOption[] {
  return operators
    .map((operator) => CONDITION_OPERATOR_LOOKUP.get(operator))
    .filter((operator): operator is ConditionOperatorOption => !!operator)
}

function conditionOperatorsForField(fieldId: string): ConditionOperatorOption[] {
  const fieldType = (props.fields.find((field) => field.id === fieldId) ?? stepConditionField(fieldId))?.type
  if (!fieldType) return optionsFromOperators(EMPTY_VALUE_OPERATOR_OPTIONS)

  switch (fieldType) {
    case 'number':
    case 'currency':
    case 'percent':
    case 'rating':
    case 'duration':
    case 'date':
    case 'dateTime':
    case 'createdTime':
    case 'modifiedTime':
    case 'autoNumber':
      return optionsFromOperators(COMPARABLE_OPERATOR_OPTIONS)
    case 'boolean':
      return optionsFromOperators(EQUALITY_OPERATOR_OPTIONS)
    case 'select':
    case 'person':
    case 'link':
    case 'lookup':
    case 'rollup':
    case 'createdBy':
    case 'modifiedBy':
      return optionsFromOperators(EQUALITY_OPERATOR_OPTIONS)
    case 'multiSelect':
      return optionsFromOperators(MULTI_VALUE_OPERATOR_OPTIONS)
    case 'attachment':
      return optionsFromOperators(EMPTY_VALUE_OPERATOR_OPTIONS)
    default:
      return optionsFromOperators(TEXT_OPERATOR_OPTIONS)
  }
}

function firstOperatorForField(fieldId: string): ConditionOperator {
  return conditionOperatorsForField(fieldId)[0]?.value ?? 'is_empty'
}

function conditionField(condition: AutomationCondition): AutomationRuleEditorField | undefined {
  return props.fields.find((field) => field.id === condition.fieldId) ?? stepConditionField(condition.fieldId) ?? undefined
}

// 客户反馈 2026-09-24 #4b: the value control (ConditionValueInput.vue) and the saved value shape per field
// type (../utils/automation-condition-values.ts) are shared by the rule-level rows and the condition_branch
// rows, so both kinds of row save the same value for the same input.
/** A row with no field chosen yet: operator and value stay disabled and ask for a field first. */
function isConditionRowPending(condition: AutomationCondition): boolean {
  return !condition.fieldId || isPendingConditionOperator(condition.operator)
}

/**
 * The operator choices of a row: the field type's operators, plus the row's current operator when the field
 * no longer allows it (a deleted / retyped field) so the select shows its label instead of the raw code.
 */
function conditionOperatorOptionsForRow(condition: AutomationCondition): ConditionOperatorOption[] {
  const options = conditionOperatorsForField(condition.fieldId)
  if (!condition.fieldId || isPendingConditionOperator(condition.operator)) return options
  if (options.some((option) => option.value === condition.operator)) return options
  const current = CONDITION_OPERATOR_LOOKUP.get(condition.operator)
  return current ? [...options, current] : options
}

/** Operator label for a row: on a date / date-time field the ordering operators read 晚于 / 早于 (after / before). */
function conditionOperatorLabelForRow(condition: AutomationCondition, operator: ConditionOperator): string {
  return automationConditionOperatorLabel(operator, isZh.value, conditionField(condition)?.type)
}

function resetConditionValue(condition: AutomationCondition) {
  if (isUnaryOperator(condition.operator)) {
    delete condition.value
  } else {
    condition.value = ''
  }
}

function onConditionFieldChange(condition: AutomationCondition, fieldId: string) {
  const previousFieldId = condition.fieldId
  condition.fieldId = fieldId
  if (!fieldId) {
    // Back to "-- field --": the row is pending again (no operator, no value) until a field is chosen.
    condition.operator = PENDING_CONDITION_OPERATOR
    condition.value = ''
    return
  }
  const allowedOperators = conditionOperatorsForField(fieldId)
  if (
    !previousFieldId
    || isPendingConditionOperator(condition.operator)
    || !allowedOperators.some((operator) => operator.value === condition.operator)
  ) {
    condition.operator = firstOperatorForField(fieldId)
  }
  if (previousFieldId !== fieldId) {
    resetConditionValue(condition)
  }
}

function onConditionOperatorChange(condition: AutomationCondition, operator: ConditionOperator) {
  condition.operator = operator
  resetConditionValue(condition)
}

function isUnaryOperator(op: ConditionOperator): boolean {
  return isUnaryConditionOperator(op)
}

function isArrayOperator(op: ConditionOperator): boolean {
  return isArrayConditionOperator(op)
}

function isConditionGroupNode(node: AutomationConditionNode): node is ConditionGroup {
  return Array.isArray((node as ConditionGroup).conditions)
}

function normalizeConditionConjunction(group: ConditionGroup | undefined): 'AND' | 'OR' {
  if (group?.conjunction === 'OR') return 'OR'
  if (group?.conjunction === 'AND') return 'AND'
  return group?.logic === 'or' ? 'OR' : 'AND'
}

function cloneConditionLeaf(condition: AutomationCondition): AutomationCondition {
  const cloned: AutomationCondition = {
    fieldId: condition.fieldId,
    operator: condition.operator,
  }
  if (condition.value !== undefined) {
    cloned.value = isArrayOperator(condition.operator) && Array.isArray(condition.value)
      ? condition.value.join(', ')
      : condition.value
  }
  return cloned
}

function cloneConditionNode(node: AutomationConditionNode): AutomationConditionNode {
  if (isConditionGroupNode(node)) {
    const cloned: ConditionGroup = {
      conjunction: normalizeConditionConjunction(node),
      conditions: node.conditions.map(cloneConditionNode),
    }
    return cloned
  }
  return cloneConditionLeaf(node)
}

function conditionGroupFromRule(group: ConditionGroup | undefined): Draft['conditions'] {
  return {
    conjunction: normalizeConditionConjunction(group),
    conditions: group?.conditions.map(cloneConditionNode) ?? [],
  }
}

/** The value a rule-level condition is saved with, in its field type's shape (automation-condition-values.ts). */
function buildConditionValuePayload(condition: AutomationCondition): unknown {
  const result = coerceConditionValue(condition, conditionField(condition))
  // Not coercible → save is blocked (isConditionLeafComplete); never invent a null / [] in its place.
  return result.ok ? result.value : condition.value
}

function isConditionLeafComplete(condition: AutomationCondition): boolean {
  return isConditionValueComplete(condition, conditionField(condition))
}

function areConditionsComplete(node: AutomationConditionNode): boolean {
  if (isConditionGroupNode(node)) return node.conditions.length > 0 && node.conditions.every(areConditionsComplete)
  return isConditionLeafComplete(node)
}

function buildConditionNodePayload(node: AutomationConditionNode): AutomationConditionNode {
  if (isConditionGroupNode(node)) {
    const group: ConditionGroup = {
      conjunction: normalizeConditionConjunction(node),
      conditions: node.conditions.map(buildConditionNodePayload),
    }
    return group
  }

  const condition: AutomationCondition = {
    fieldId: node.fieldId.trim(),
    operator: node.operator,
  }
  if (!isUnaryOperator(node.operator)) {
    condition.value = buildConditionValuePayload(node)
  }
  return condition
}

function emptyDraft(): Draft {
  return {
    name: '',
    triggerType: 'record.created',
    triggerConfig: {},
    conditions: { conjunction: 'AND', conditions: [] },
    actions: [createDraftAction('update_record')],
    executionMode: null,
  }
}

let draftActionIdSequence = 0
function createDraftAction(
  type: AutomationActionType,
  config: DraftActionConfig = defaultConfigForActionType(type),
  persisted = false,
  // #5739 泛化: raw loaded config snapshot; null for actions the author just added (nothing to preserve).
  originalConfig: Record<string, unknown> | null = null,
): DraftAction {
  draftActionIdSequence += 1
  return {
    draftId: `draft-action-${draftActionIdSequence}`, type, config, persisted, originalConfig,
    mergeRows: isMergeMessage(type) ? storedMergeRows(config) : undefined,
    mergeApproval: type === 'start_approval' && originalConfig ? storedMergeApproval(originalConfig) : undefined,
  }
}

function draftConfigFromAction(type: AutomationActionType, config: Record<string, unknown>): DraftActionConfig {
  if (type === 'condition_branch') {
    const reason = conditionBranchUnsupportedReason(config)
    if (reason) {
      // A6-3-2a point #3: a loaded shape the v1 UI can't faithfully round-trip → read-only.
      // Preserve the ORIGINAL config verbatim; buildPayload re-emits it unchanged — never flatten.
      return { branchUnsupportedReason: reason, branchOriginal: config, branches: [], defaultBranch: null }
    }
    const parsed = parseConditionBranchDraft(config)
    return { branches: parsed.branches, defaultBranch: parsed.defaultBranch, branchUnsupportedReason: null, branchOriginal: null }
  }
  if (type === 'parallel_branch') {
    const reason = parallelBranchUnsupportedReason(config)
    if (reason) {
      return { parallelBranchUnsupportedReason: reason, parallelBranchOriginal: config, parallelBranches: [] }
    }
    const parsed = parseParallelBranchDraft(config)
    return { parallelBranches: parsed.branches, parallelBranchUnsupportedReason: null, parallelBranchOriginal: null }
  }
  if (type === 'update_record') {
    const fields = isPlainRecord(config.fields)
      ? config.fields
      : isPlainRecord(config.fieldUpdates)
        ? config.fieldUpdates
        : {}
    const fieldUpdates = Array.isArray(config.fieldUpdates)
      ? config.fieldUpdates
      : Object.entries(fields).map(([fieldId, value]) => fieldPairFromStored(fieldId, value))
    return { ...config, fieldUpdates }
  }
  if (type === 'create_record') {
    const data = isPlainRecord(config.data)
      ? config.data
      : isPlainRecord(config.fieldValues)
        ? config.fieldValues
        : {}
    const fieldValues = Array.isArray(config.fieldValues)
      ? config.fieldValues
      : Object.entries(data).map(([fieldId, value]) => fieldPairFromStored(fieldId, value))
    return {
      ...config,
      targetSheetId: typeof config.sheetId === 'string' ? config.sheetId : typeof config.targetSheetId === 'string' ? config.targetSheetId : '',
      fieldValues,
    }
  }
  if (type === 'send_notification') {
    return {
      ...config,
      userId: Array.isArray(config.userIds)
        ? config.userIds.join(', ')
        : typeof config.userId === 'string'
          ? config.userId
          : '',
      message: typeof config.message === 'string' ? config.message : config.mergeRows ? mergeTitle(config) : '',
    }
  }
  if (type === 'start_approval') {
    // Backfill: disassemble the persisted formDataMapping object into editable {fieldId, value} rows
    // (inverse of buildActionPayload's fieldPairsToRecord). templateId loads as-is.
    const mapping = isPlainRecord(config.formDataMapping) ? config.formDataMapping : {}
    const formDataMappingPairs = Array.isArray(config.formDataMappingPairs)
      ? config.formDataMappingPairs
      : Object.entries(mapping).map(([fieldId, value]) => ({ fieldId, value: String(value ?? '') }))
    // W7: backfill the optional result-writeback pickers from config.resultWriteback (empty string when absent).
    const writeback = isPlainRecord(config.resultWriteback) ? config.resultWriteback : {}
    return {
      ...config,
      templateId: typeof config.templateId === 'string' ? config.templateId : '',
      formDataMappingPairs,
      resultWritebackStatusField: typeof writeback.statusField === 'string' ? writeback.statusField : '',
      resultWritebackApproverField: typeof writeback.approverField === 'string' ? writeback.approverField : '',
      resultWritebackCompletedAtField: typeof writeback.completedAtField === 'string' ? writeback.completedAtField : '',
      // #5742: the non-approved opt-in and the outcome→value mapping are now edited by the UI.
      resultWritebackOnNonApproved: writeback.onNonApproved === true,
      resultWritebackOutcomeValues: readResultWritebackOutcomeValues(writeback.outcomeValues),
      // (#5739 泛化) The loaded-config snapshot that the save rebuild spreads back is no longer stored here:
      // `draftActionFromStored` puts it on DraftAction.originalConfig for every action type.
    }
  }
  if (type === 'send_dingtalk_group_message') {
    // The executor combines both sources, even when a stored plural list is empty.
    return {
      ...config,
      destinationIds: groupTargets(config.destinationIds, config.destinationId),
      destinationFieldPath: groupTargets(config.destinationIdFieldPaths, config.destinationIdFieldPath).join(', '),
      // A saved batch can carry static text under the old aliases. Show it when opting out.
      titleTemplate: groupMessageText(config.titleTemplate, config.title),
      bodyTemplate: groupMessageText(config.bodyTemplate, config.content),
      destinationPickerId: '',
    }
  }
  if (type === 'send_dingtalk_person_message') {
    return {
      ...config,
      userIdsText: Array.isArray(config.userIds)
        ? config.userIds.join(', ')
        : '',
      memberGroupIdsText: Array.isArray(config.memberGroupIds)
        ? config.memberGroupIds.join(', ')
        : '',
      recipientFieldPath: Array.isArray(config.userIdFieldPaths)
        ? config.userIdFieldPaths.join(', ')
        : typeof config.userIdFieldPath === 'string'
          ? config.userIdFieldPath
          : '',
      memberGroupRecipientFieldPath: Array.isArray(config.memberGroupIdFieldPaths)
        ? config.memberGroupIdFieldPaths.join(', ')
        : typeof config.memberGroupIdFieldPath === 'string'
          ? config.memberGroupIdFieldPath
          : '',
      userIdsSearch: '',
    }
  }
  if (type === 'send_email') {
    return {
      ...config,
      recipientsText: Array.isArray(config.recipients)
        ? config.recipients.join(', ')
        : '',
    }
  }
  if (type === 'write_approval_form_values') {
    // Spread into a plain record so the draft config stays assignable to DraftActionConfig
    // (FwbDraftActionConfig is a closed interface without a string index signature).
    return { ...draftConfigFromFwbAction(config, { persisted: true }) }
  }
  if (type === RUN_INTEGRATION_JOB_ACTION_TYPE) {
    // R-69 1b-iii: UI keys only (rij*); the stamped `binding` is not carried — the server re-stamps it.
    return { ...runIntegrationJobDraftFromConfig(config) }
  }
  if (type === CALL_CONNECTION_ACTION_TYPE) {
    // Client draft keys only. Server-stamped fields stay on originalConfig and are not sent back.
    return { ...callConnectionDraftFromConfig(config) }
  }
  if (type === TRANSFORM_RECORDS_ACTION_TYPE) {
    return { ...transformRecordsDraftFromConfig(config) }
  }
  return { ...config }
}

/**
 * F9: fold the v0 aliases onto the canonical action the editor can actually render. A stored `notify`
 * matches NO option in the action select (UNSUPPORTED_SELECTABLE_ACTION_TYPES is empty) and the backend
 * rejects it on save (validateActionObject accepts canonical types only), so a legacy rule used to be
 * neither runnable nor editable. Mirrors the backend's normalizeLegacyActionPair — including its refusal
 * to convert an `update_field` that has no fieldId (never guess the target field).
 */
function normalizeLegacyEditorAction(
  type: AutomationActionType,
  config: Record<string, unknown> | null | undefined,
): { type: AutomationActionType; config: Record<string, unknown> } {
  const raw = isPlainRecord(config) ? config : {}
  if (type === 'notify') {
    const userIds = Array.isArray(raw.userIds)
      ? (raw.userIds as unknown[]).filter((entry): entry is string => typeof entry === 'string' && !!entry.trim())
      : []
    return { type: 'send_notification', config: { ...raw, userIds } }
  }
  if (type === 'update_field') {
    const fieldId = typeof raw.fieldId === 'string' ? raw.fieldId.trim() : ''
    if (!fieldId) return { type, config: raw }
    const fields = isPlainRecord(raw.fields) ? raw.fields : {}
    return { type: 'update_record', config: { ...raw, fields: { ...fields, [fieldId]: raw.value ?? null } } }
  }
  return { type, config: raw }
}

function draftActionFromStored(type: AutomationActionType, config: Record<string, unknown> | null | undefined): DraftAction {
  const normalized = normalizeLegacyEditorAction(type, config)
  return createDraftAction(
    normalized.type,
    draftConfigFromAction(normalized.type, normalized.config),
    true,
    // #5739 泛化: snapshot the config BEFORE the per-type draft overlay — `draftConfigFromAction` returns
    // `{ ...config, <UI-only draft keys> }` for most types, so the draft config is NOT a clean original.
    // Taken from the NORMALIZED config so a folded v0 alias (notify / update_field) preserves the keys of
    // the shape the editor actually renders.
    cloneRawActionConfig(normalized.config),
  )
}

function draftFromRule(rule: AutomationRule): Draft {
  const triggerConfig = { ...rule.triggerConfig, ...(rule.trigger?.config ?? {}) }
  // T1-2: the read API returns the inbound-webhook secret as the '<redacted>' placeholder — never let
  // the placeholder reach the input (or round-trip into a save, which would corrupt the real secret).
  if (triggerConfig.secret === '<redacted>') triggerConfig.secret = ''
  // schedule.interval: the stored field is intervalMs (what the scheduler arms); the input edits minutes.
  // Show the stored period in minutes (it wins over any stale stored intervalMinutes); buildPayload sends
  // minutes only and the backend converts them back to intervalMs.
  if (rule.triggerType === 'schedule.interval' && typeof triggerConfig.intervalMs === 'number') {
    triggerConfig.intervalMinutes = triggerConfig.intervalMs / 60000
  }
  return {
    name: rule.name,
    triggerType: rule.triggerType,
    triggerConfig,
    conditions: conditionGroupFromRule(rule.conditions),
    actions: rule.actions && rule.actions.length
      ? rule.actions.map((a) => draftActionFromStored(a.type, a.config))
      : [draftActionFromStored(rule.actionType, rule.actionConfig)],
    executionMode: rule.executionMode ?? null,
  }
}

/**
 * 1d: a template seed → a NEW rule's draft. Built by draftFromRule (no id, so every "saved rule" branch — legacy
 * UTC, keep-stored-secret, test run — stays off), then each action is marked as authored-now rather than loaded:
 * `persisted: false` (expanded, like a fresh row). A copied merged action keeps its raw shape, including
 * extensions and omitted defaults. Other templates use the same canonical config as a hand-built row.
 */
function draftFromTemplateSeed(seed: AutomationRuleTemplateSeed): Draft {
  const seeded = draftFromRule({ ...seed, id: '', sheetId: props.sheetId, enabled: false })
  for (const action of seeded.actions) {
    action.persisted = false
    // A template creates a new rule under a new creator. Only copy its workflow and waits.
    if (action.mergeApproval) {
      delete action.config.batchApprovalPin
      action.mergeApproval.keepStoredPin = false
    }
    if (!action.mergeRows) action.originalConfig = null
  }
  return seeded
}

const draft = ref<Draft>(emptyDraft())
const hasBatchApproval = computed(() => draft.value.actions.some(action => !!action.mergeApproval))
const hasMergedDraft = computed(() => hasBatchApproval.value || draft.value.actions.some(action => !!action.mergeRows))
const { list: batchWorkflows, reload: reloadBatchWorkflows } = useBatchWorkflowList(
  () => props.visible && hasBatchApproval.value ? props.sheetId : '', () => props.client, isZh,
)
const mergeErrors = computed(() => draft.value.actions.map(action => {
  if (action.mergeApproval) {
    return mergeApprovalErrors(action.mergeApproval, draft.value.triggerType, draft.value.actions.length, batchWorkflows.value, isZh.value)
  }
  const errors = mergeRowsErrors(action.mergeRows, draft.value.triggerType, mergeViews.value, isZh.value)
  // The worker also checks an old DingTalk internal link. Reselecting the batch view retires it.
  if (action.mergeRows?.keepStoredView && isDingTalkActionType(action.type)
    && internalViewLinkBlockingErrors(action.config.internalViewId).length) {
    errors.mergeRowsViewId = automationLabel('mergeRows.missingView', isZh.value)
  }
  return errors
}))
const conditionBranchHintKey = computed<AutomationLabelKey>(() => {
  const readable = isCallConnectionSelectable({
    switchOn: branchStepsEnabled.value && callConnectionEnabled.value,
    triggerType: draft.value.triggerType,
    currentType: '',
    siblingTypes: draftSteps.value.map(({ type }) => type),
  })
  if (!readable) return 'conditionBranch.hint'
  return stepOutputsEnabled.value ? 'conditionBranch.hintReadAndTransform' : 'conditionBranch.hintRead'
})
// B1-07: serialized snapshot taken when the editor opens — the dirty check for close-path
// discard protection. JSON.stringify is stable here: the draft is rebuilt from the same
// builders on every open, so key order is deterministic.
const draftSnapshot = ref('')
const deleteRecordAcknowledgements = ref<Record<string, boolean>>({})
const conditionEditorEntries = computed(() => collectConditionEditorEntries(draft.value.conditions.conditions))

// A6-2b/A6-3-2a/A6-3-4 + start_approval (W6-1): wait_for_callback, condition_branch, parallel_branch, AND
// start_approval all REQUIRE execution_mode 'workflow_job_v1' — the backend (collectNestedAutomationActions /
// validateStartApprovalActionConfigs) fail-closes a legacy rule that contains any of them. So whenever such an
// action is present the job-mode toggle is forced on (and disabled), and buildPayload enforces it regardless
// of toggle/loaded state. (start_approval MUST be here, else the editor would save executionMode:null and the
// server would reject the rule — breaking the "form.submitted → start_approval" authoring path.)
const JOB_MODE_REQUIRING_ACTION_TYPES: AutomationActionType[] = ['wait_for_callback', 'condition_branch', 'parallel_branch', 'start_approval']
const requiresJobMode = computed(() =>
  draft.value.actions.some((a) => JOB_MODE_REQUIRING_ACTION_TYPES.includes(a.type)),
)
// G-B2-24: the Advanced section is collapsed by default (keeps the engine-term execution-mode
// toggle off the first screen) but force-opens when job mode is REQUIRED, so a forced-on toggle is
// never hidden behind a collapsed panel. Modeled as a writable computed rather than a watched ref
// so expansion is a pure reactive dependency of requiresJobMode (no load-order/tick races): until
// the user manually toggles it, "open" == requiresJobMode; a manual toggle then takes over.
const advancedManualOpen = ref<string[] | null>(null)
const advancedSectionOpen = computed<string[]>({
  get: () => advancedManualOpen.value ?? (requiresJobMode.value ? ['advanced'] : []),
  set: (value) => { advancedManualOpen.value = value },
})
const hasDeleteRecordAction = computed(() => draft.value.actions.some((a) => a.type === 'delete_record'))

// A6-3-2a: empty drafts for a fresh condition_branch action.
function createEmptyBranchActionDraft(): BranchActionDraft {
  return { type: 'update_record', fieldUpdates: [] }
}
function createEmptyBranchDraft(index = 1): BranchDraft {
  return { key: `branch_${index}`, label: '', conjunction: 'AND', conditions: [], actions: [createEmptyBranchActionDraft()] }
}
function createEmptyDefaultBranchDraft(): DefaultBranchDraft {
  return { key: 'default', label: '', actions: [createEmptyBranchActionDraft()] }
}
function createEmptyParallelBranchDraft(index = 1): ParallelBranchDraft {
  return { key: `branch_${index}`, label: '', actions: [createEmptyBranchActionDraft()] }
}

// A6-3-2a read-only guard (point #3) + branch-key validation (point #1) over the draft's
// condition_branch actions. Both feed canSave (block-save) and the template (alert).
const conditionBranchReadOnlyReason = computed<string | null>(() => {
  for (const a of draft.value.actions) {
    if (a.type === 'condition_branch' && a.config.branchUnsupportedReason) return a.config.branchUnsupportedReason
  }
  return null
})
/**
 * #4b (review of #6107): a condition_branch row whose field is not among the sheet's fields. The backend save
 * gate (#6107 `validateConditionGroupAgainstFields`) refuses such a row with a 400 on EVERY save of the rule,
 * even a rename, and its message is an English JSON path. The editor instead flags the row (its own message)
 * and counts it as incomplete, so save is blocked with the row anchored. Caveat: `fields` is the grid's field
 * list, which omits a field hidden at the property level (layer-2 `hidden` / `visible: false`), so a row on
 * such a field is flagged too — the message says 已删除（或已被隐藏）. An empty `fields` (not loaded yet)
 * flags nothing: every row would otherwise read as deleted.
 */
function isBranchConditionFieldMissing(condition: AutomationCondition): boolean {
  if (!condition.fieldId || props.fields.length === 0) return false
  return conditionField(condition) === undefined
}

/** What a branch of the step at `index` can ask about the steps before it, and what `current` already asks. */
function stepConditionOptions(index: number, current: string): Array<{ id: string; label: string }> {
  const ids = stepConditionsEnabled.value
    ? producerStepsBefore(index).flatMap(({ stepKey, columns }) => [`steps.${stepKey}.output.count`, ...columns.map((column) => `steps.${stepKey}.output.first.${column}`)])
    : []
  if (namesAStep(current) && !ids.includes(current) && !props.fields.some((field) => field.id === current)) ids.push(current)
  return ids.map((id) => {
    const field = stepConditionField(id)
    if (!field) return { id, label: id }
    return { id, label: `${field.stepKey} · ${field.column ?? automationLabel('conditionBranch.stepRowCount', isZh.value)}` }
  })
}

function branchConditionProblem(condition: AutomationCondition, index: number): 'condition.fieldMissing' | 'conditionBranch.stepOff' | 'conditionBranch.stepMissing' | null {
  if (!namesAStep(condition.fieldId) || props.fields.some((field) => field.id === condition.fieldId)) return isBranchConditionFieldMissing(condition) ? 'condition.fieldMissing' : null
  if (!stepConditionsEnabled.value) return 'conditionBranch.stepOff'
  const field = stepConditionField(condition.fieldId)
  const step = producerStepsBefore(index).find(({ stepKey }) => stepKey === field?.stepKey)
  // A step whose columns are not loaded yet says nothing about them; the save asks the server.
  const known = step && field && (field.column === null || step.columns.length === 0 || step.columns.includes(field.column))
  return known ? null : 'conditionBranch.stepMissing'
}

// 客户反馈 2026-09-24 #4b: a condition_branch condition row must be complete (field + operator + a value in its
// field type's shape) exactly like a rule-level row — the branch rows used to save whatever the text box held
// (and a blank row reached the backend as a 400). A row on a field the sheet no longer has is incomplete too
// (isBranchConditionFieldMissing). Anchor = the first incomplete branch row, in render order.
const firstIncompleteBranchConditionAnchor = computed<string | undefined>(() => {
  for (const [actionIndex, action] of draft.value.actions.entries()) {
    if (action.type !== 'condition_branch' || action.config.branchUnsupportedReason) continue
    for (const [branchIndex, branch] of (action.config.branches ?? []).entries()) {
      for (const [conditionIndex, condition] of branch.conditions.entries()) {
        if (branchConditionProblem(condition, actionIndex) || !isConditionLeafComplete(condition)) {
          return `[data-action-index="${actionIndex}"] [data-branch-index="${branchIndex}"] [data-branch-condition-index="${conditionIndex}"]`
        }
      }
    }
  }
  return undefined
})
const conditionBranchKeyError = computed<string | null>(() => {
  for (const a of draft.value.actions) {
    if (a.type === 'condition_branch' && !a.config.branchUnsupportedReason) {
      const err = validateConditionBranchKeys({
        branches: a.config.branches ?? [],
        defaultBranch: a.config.defaultBranch ?? null,
      })
      if (err) return err
    }
  }
  return null
})
const parallelBranchReadOnlyReason = computed<string | null>(() => {
  for (const a of draft.value.actions) {
    if (a.type === 'parallel_branch' && a.config.parallelBranchUnsupportedReason) return a.config.parallelBranchUnsupportedReason
  }
  return null
})
const parallelBranchKeyError = computed<string | null>(() => {
  for (const a of draft.value.actions) {
    if (a.type === 'parallel_branch' && !a.config.parallelBranchUnsupportedReason) {
      const err = validateParallelBranchKeys({ branches: a.config.parallelBranches ?? [] })
      if (err) return err
    }
  }
  return null
})
const parallelBranchActionError = computed<string | null>(() => {
  for (const a of draft.value.actions) {
    if (a.type === 'parallel_branch' && !a.config.parallelBranchUnsupportedReason) {
      const err = validateParallelBranchActions({ branches: a.config.parallelBranches ?? [] })
      if (err) return err
    }
  }
  return null
})

// A6-3-2a branch-builder mutations (operate on the draft action's config in place; Vue deep-reactive).
function addBranch(action: DraftAction): void {
  const branches = action.config.branches ?? (action.config.branches = [])
  branches.push(createEmptyBranchDraft(branches.length + 1))
}
function removeBranch(action: DraftAction, index: number): void {
  action.config.branches?.splice(index, 1)
}
function addBranchCondition(branch: BranchDraft): void {
  // #4b: pending until a field is chosen (see createBlankCondition).
  branch.conditions.push({ fieldId: '', operator: PENDING_CONDITION_OPERATOR, value: '' })
}
function removeBranchCondition(branch: BranchDraft, index: number): void {
  branch.conditions.splice(index, 1)
}
function addBranchAction(branch: BranchDraft | DefaultBranchDraft | ParallelBranchDraft): void {
  branch.actions.push(createEmptyBranchActionDraft())
}
function removeBranchAction(branch: BranchDraft | DefaultBranchDraft | ParallelBranchDraft, index: number): void {
  branch.actions.splice(index, 1)
}
function onBranchActionTypeChange(action: BranchActionDraft): void {
  delete action.config
  if (action.type === CALL_CONNECTION_ACTION_TYPE || action.type === TRANSFORM_RECORDS_ACTION_TYPE) {
    delete action.fieldUpdates
    delete action.userId
    delete action.message
    action.config = defaultConfigForActionType(action.type)
  } else if (action.type === 'update_record') {
    action.fieldUpdates = action.fieldUpdates ?? []
    delete action.userId
    delete action.message
  } else if (action.type === 'wait_for_callback') {
    // A6-3-3b: zero-param suspend point — clear every field so the draft round-trips to `config: {}`.
    delete action.fieldUpdates
    delete action.userId
    delete action.message
  } else {
    action.userId = action.userId ?? ''
    action.message = action.message ?? ''
    delete action.fieldUpdates
  }
}
function addBranchFieldPair(action: BranchActionDraft): void {
  action.fieldUpdates = action.fieldUpdates ?? []
  action.fieldUpdates.push({ fieldId: '', value: '' })
}
function removeBranchFieldPair(action: BranchActionDraft, index: number): void {
  action.fieldUpdates?.splice(index, 1)
}
function addDefaultBranch(action: DraftAction): void {
  action.config.defaultBranch = createEmptyDefaultBranchDraft()
}
function removeDefaultBranch(action: DraftAction): void {
  action.config.defaultBranch = null
}
function addParallelBranch(action: DraftAction): void {
  const branches = action.config.parallelBranches ?? (action.config.parallelBranches = [])
  branches.push(createEmptyParallelBranchDraft(branches.length + 1))
}
function removeParallelBranch(action: DraftAction, index: number): void {
  action.config.parallelBranches?.splice(index, 1)
}

function setExecutionMode(checked: boolean): void {
  // A6-1 opt-in: checkbox → the rule's persistent WorkflowJob mode (off = legacy/null).
  // A6-2b/A6-3-2a: cannot turn it off while a required-job-mode action is present.
  if (requiresJobMode.value) {
    draft.value.executionMode = 'workflow_job_v1'
    return
  }
  draft.value.executionMode = checked ? 'workflow_job_v1' : null
}

function conditionPathKey(path: ConditionPath): string {
  return path.join('-') || 'root'
}

function conditionIndentStyle(depth: number): Record<string, string> {
  return { '--condition-depth': String(Math.max(0, depth)) }
}

// 客户反馈 2026-09-24 #4b: a new row has NO operator until a field is chosen — seeding 'equals' made the
// field-less operator select show the raw code. The row is incomplete (save blocked) while pending.
function createBlankCondition(): AutomationCondition {
  return { fieldId: '', operator: PENDING_CONDITION_OPERATOR, value: '' }
}

function createBlankConditionGroup(): ConditionGroup {
  return {
    conjunction: 'AND',
    conditions: [createBlankCondition()],
  }
}

function collectConditionEditorEntries(
  nodes: AutomationConditionNode[],
  parentPath: ConditionPath = [],
): ConditionEditorEntry[] {
  const entries: ConditionEditorEntry[] = []
  nodes.forEach((node, index) => {
    const path = [...parentPath, index]
    const pathKey = conditionPathKey(path)
    const depth = Math.max(0, path.length - 1)
    if (isConditionGroupNode(node)) {
      entries.push({
        kind: 'group',
        group: node,
        path,
        pathKey,
        depth,
        canAddGroup: canAddGroupToPath(path),
      })
      entries.push(...collectConditionEditorEntries(node.conditions, path))
      return
    }
    entries.push({
      kind: 'condition',
      condition: node,
      path,
      pathKey,
      depth,
    })
  })
  return entries
}

function canAddGroupToPath(path: ConditionPath): boolean {
  return path.length < MAX_CONDITION_GROUP_DEPTH
}

function groupAtPath(path: ConditionPath): ConditionGroup | null {
  let group: ConditionGroup = draft.value.conditions
  for (const index of path) {
    const node = group.conditions[index]
    if (!node || !isConditionGroupNode(node)) return null
    group = node
  }
  return group
}

function parentGroupForPath(path: ConditionPath): { group: ConditionGroup; index: number } | null {
  const index = path[path.length - 1]
  if (index === undefined) return null
  const group = groupAtPath(path.slice(0, -1))
  return group ? { group, index } : null
}

function setGroupConjunction(group: ConditionGroup, conjunction: 'AND' | 'OR') {
  group.conjunction = conjunction
  delete group.logic
}

watch(
  () => props.visible,
  async (v) => {
    if (v) {
      draft.value = props.rule ? draftFromRule(props.rule) : props.seedRule ? draftFromTemplateSeed(props.seedRule) : emptyDraft()
      editorMode.value = 'form' // 1b: the layout is per open, never persisted
      cronPreset.value = cronPresetForDraft(draft.value)
      draftSnapshot.value = draftFingerprint() // B1-07: dirty baseline per open
      resetDeleteRecordAcknowledgements()
      error.value = ''
      saving.value = false
      fwbConfirmErrors.value = {}
      fwbConfirmingDraftId.value = null
      fwbConfirmationGeneration.clear()
      fwbConfirmingRequestGeneration.clear()
      fwbLinkedTargetFields.value = {}
      fwbLinkedTargetErrors.value = {}
      fwbLinkedTargetLoading.value = {}
      dingTalkDestinationsError.value = ''
      personRecipientSuggestions.value = {}
      personRecipientLoading.value = {}
      personRecipientErrors.value = {}
      notificationRecipientSearch.value = {}
      notificationRecipientSuggestions.value = {}
      notificationRecipientLoading.value = {}
      notificationRecipientErrors.value = {}
      notificationRecipientMisses.value = {}
      // Resolve persisted notification recipient ids to names/emails so an existing rule opens with
      // readable chips; ids the roster does not know get the "unmatched" badge.
      void resolveNotificationRecipientIds(collectDraftNotificationRecipientIds())
      // 客户反馈 2026-10-21 (a): a saved person-message recipient shows its DingTalk link status on open too —
      // review round 1: from the sender-side preflight, forgetting what an earlier open learned.
      personRecipientStatus.reset()
      void personRecipientStatus.check(collectDraftPersonRecipientIds())
      // Round 1b: names still come from the roster (exact-id lookup), as before — the preflight only answers
      // link/active status. A saved recipient must reopen as a name, never as a bare id.
      void resolveNotificationRecipientIds(collectDraftPersonRecipientIds())
      // FWB template source: load active version + form fields for the mapping editor.
      const triggerTemplateId = typeof draft.value.triggerConfig.templateId === 'string'
        ? draft.value.triggerConfig.templateId
        : ''
      void loadFwbTemplateSource(triggerTemplateId)
      if (props.client) {
        try {
          dingTalkDestinations.value = await props.client.listDingTalkGroups(props.sheetId)
        } catch (err) {
          dingTalkDestinations.value = []
          dingTalkDestinationsError.value = err instanceof Error ? err.message : 'Failed to load DingTalk groups'
        }
        try {
          // Best-effort: a 401/403 (author lacks approvals:read) or any error → empty → text-input fallback.
          const res = await props.client.listApprovalTemplates()
          approvalTemplates.value = Array.isArray(res?.data) ? res.data : []
        } catch {
          approvalTemplates.value = []
        }
        try {
          // Best-effort: any error (network, older host without the endpoint, etc.) → empty →
          // the create_record target-sheet field falls back to its original free-text input.
          const res = await props.client.listSheets()
          availableSheets.value = Array.isArray(res?.sheets) ? res.sheets : []
        } catch {
          availableSheets.value = []
        }
      } else {
        dingTalkDestinations.value = []
        approvalTemplates.value = []
        availableSheets.value = []
      }
    }
  },
  { immediate: true },
)

// FWB: template/version is part of the confirmation subject — reload fields and drop stale hashes
// whenever the approval.completed template id changes.
watch(
  () => (typeof draft.value.triggerConfig.templateId === 'string' ? draft.value.triggerConfig.templateId : ''),
  (templateId, previous) => {
    if (templateId === previous) return
    fwbLinkedTargetFields.value = {}
    fwbLinkedTargetErrors.value = {}
    fwbLinkedTargetLoading.value = {}
    void loadFwbTemplateSource(templateId)
    for (const action of draft.value.actions) {
      if (!isFwbActionType(action.type) || fwbActionReadOnly(action)) continue
      action.config.confirmationHash = ''
      action.config.fwbConfirmationState = 'unconfirmed'
      action.config.sourceTemplateVersionId = ''
      advanceFwbConfirmationGeneration(action.draftId)
    }
  },
)

// Target sheet/schema is part of the server confirmation subject. Clear any editable confirmation
// as soon as the host replaces the sheet field model; the save gate remains the final race-safe
// authority if the schema changes after this client-side observation.
watch(() => JSON.stringify(fwbCreateTargetFields.value), (next, previous) => {
  if (next === previous) return
  for (const action of draft.value.actions) {
    if (
      !isFwbActionType(action.type)
      || fwbActionReadOnly(action)
      || fwbWriteModeFor(action) !== 'create'
    ) continue
    action.config.confirmationHash = ''
    action.config.fwbConfirmationState = 'unconfirmed'
    advanceFwbConfirmationGeneration(action.draftId)
  }
})

// UF-8: ElMessageBox.confirm replaces window.confirm (design-lock §3.6 "确认一律 ElMessageBox").
// CFG-3 precedent (DirectoryManagementView.vue confirmApprovalCardSecretRegenerate): service-style
// import works even off the EP-managed overlay chrome; the promise rejects on cancel/overlay-click.
async function confirmDiscardChanges(): Promise<boolean> {
  try {
    await ElMessageBox.confirm(
      automationLabel('editor.discardConfirm', isZh.value),
      automationLabel('editor.discardConfirmTitle', isZh.value),
      { type: 'warning', confirmButtonText: automationLabel('editor.discardConfirmButton', isZh.value), cancelButtonText: automationLabel('editor.cancel', isZh.value) },
    )
    return true
  } catch {
    return false
  }
}

// B1-07: discard protection — all three close paths (overlay click, ×, cancel) route here.
// A successful save is closed by the parent on the 'save' emit and never passes through this guard.
async function requestClose(): Promise<void> {
  if (isDraftDirty.value && !(await confirmDiscardChanges())) return
  emit('close')
}

function resetDeleteRecordAcknowledgements(): void {
  const next: Record<string, boolean> = {}
  for (const action of draft.value.actions) {
    // #5739 泛化 round-2: a persisted same-base delete keeps its acknowledgement (the author already
    // confirmed exactly this action). A CROSS-BASE delete does not: the confirmation the author gave was
    // for "the trigger record in this table" — the wording this screen showed while the triple was being
    // dropped on save — so it must be re-asked against the cross-base wording before the rule can be saved.
    if (action.type === 'delete_record') {
      next[action.draftId] = action.persisted === true && !crossBaseTargetOf(action)
    }
  }
  deleteRecordAcknowledgements.value = next
}

function isDeleteRecordAcknowledged(action: DraftAction): boolean {
  return deleteRecordAcknowledgements.value[action.draftId] === true
}

function setDeleteRecordAcknowledged(action: DraftAction, checked: boolean): void {
  deleteRecordAcknowledgements.value = {
    ...deleteRecordAcknowledgements.value,
    [action.draftId]: checked,
  }
}

// G-B2-22: per-action data needed by saveBlockReasons, captured as plain snapshots (counts + raw
// template strings, not pre-combined booleans) so the AND/OR/negation for "is this action
// configured" lives in computeSaveBlockReasons (automationSaveBlockReasons.ts) — the one place
// that can be unit-tested without this 3000+ line component. The parsing calls themselves
// (parseGroupDestinationIds etc.) stay here unchanged: this is exactly what canSave read before,
// just captured instead of immediately branching on it.
// #5739 泛化 round-2 — the T3-5 cross-base target triple. update_record / delete_record / lock_record may
// carry `targetBaseId` (+ the required `targetSheetId`/`targetRecordId`) to mutate a record in ANOTHER base
// (automation-actions.ts, gated by automation-service.ts validateCrossBaseWriteConfig and re-checked per run
// by the executor write-gate). This editor authors none of the three and preserves all three on save, so it
// must at least TELL the author the action leaves this table — the delete warning/ack text is otherwise a
// false statement, and an incomplete triple would arrive as an opaque 400.
// #5756 follow-up — create_record is the FOURTH cross-base writer and it opts in with `targetBaseId`
// ALONE: automation-actions.ts CreateRecordConfig types no targetSheetId/targetRecordId siblings (the
// target sheet is its own `sheetId`, and there is no target record — the run creates one), and
// automation-service.ts validateCrossBaseWriteConfig lists only update/delete/lock, so the server saves
// `targetBaseId` without demanding anything else. `kind` keeps the two shapes apart everywhere the
// mutate wording would be false for a create (no record id, and the sheet id IS editable on this screen).
interface CrossBaseTarget {
  kind: 'mutate' | 'create'
  targetBaseId: string
  targetSheetId: string
  /** Always '' for kind === 'create': the record does not exist yet. */
  targetRecordId: string
}

/**
 * The cross-base target of a LOADED action config, or null for a same-base / newly authored action.
 * Deliberately a hoisted function over a literal list (NOT a module-level `const Set`): the immediate
 * `props.rule` watcher calls this through resetDeleteRecordAcknowledgements during setup, i.e. before a
 * const declared further down would be initialized (TDZ ReferenceError, caught the first time by the
 * "pre-checks the destructive acknowledgement" spec).
 */
function crossBaseTargetOf(action: DraftAction): CrossBaseTarget | null {
  const isMutate = action.type === 'update_record' || action.type === 'delete_record' || action.type === 'lock_record'
  if (!isMutate && action.type !== 'create_record') return null
  const config = isPlainRecord(action.originalConfig) ? action.originalConfig : null
  if (!config) return null
  const text = (key: string): string => (typeof config[key] === 'string' ? (config[key] as string).trim() : '')
  const targetBaseId = text('targetBaseId')
  if (!targetBaseId) return null
  if (!isMutate) {
    // create_record: the target sheet is `sheetId` (CreateRecordConfig.sheetId), which the draft loads
    // into `config.targetSheetId` (see draftConfigFromAction) and this editor DOES author — so read
    // the LIVE draft value, not the loaded one, or the banner would keep quoting a sheet id the author
    // just replaced. targetBaseId itself is unauthorable here and stays read from originalConfig.
    const draftSheetId = typeof action.config.targetSheetId === 'string' ? action.config.targetSheetId.trim() : ''
    return { kind: 'create', targetBaseId, targetSheetId: draftSheetId, targetRecordId: '' }
  }
  return { kind: 'mutate', targetBaseId, targetSheetId: text('targetSheetId'), targetRecordId: text('targetRecordId') }
}

/**
 * Is the cross-base target missing an id the RUN needs? The mutate triple needs both siblings (and the
 * server 400s without them); a create needs only the target sheet id (the server accepts it either way —
 * see the 'actionConfig.crossBaseCreateTargetIncomplete' copy for what the run does instead).
 */
function crossBaseTargetIncomplete(target: CrossBaseTarget): boolean {
  if (target.kind === 'create') return !target.targetSheetId
  return !target.targetSheetId || !target.targetRecordId
}

const crossBaseTargets = computed<Record<string, CrossBaseTarget>>(() => {
  const out: Record<string, CrossBaseTarget> = {}
  for (const action of draft.value.actions) {
    const target = crossBaseTargetOf(action)
    if (target) out[action.draftId] = target
  }
  return out
})

// 客户反馈 2026-09-24 #3 (裁定 PR #6074) — under a `record.deleted` trigger the trigger record no longer exists,
// so a SAME-BASE update_record / delete_record / lock_record (which the executor addresses at
// `context.recordId`) can only be a 0-row no-op; before the executor fix it also re-emitted a ghost
// record.deleted and chained itself to the depth cap (ONE user delete ⇒ THREE execution logs). The backend
// now refuses that shape at save (automation-service.ts validateDeletedTriggerSelfMutation, code
// DELETED_TRIGGER_SELF_MUTATION); this editor mirrors it three ways: the option is disabled while the trigger
// is record.deleted, the action card shows the same sentence as a hint, and save is blocked with an anchored
// reason. A LOADED rule of that shape stays loadable (its type is still rendered/selected) — it just cannot be
// saved forward until the action or the trigger changes; switching it off and back on goes through the manager
// toggle, which the backend lets through (#6155). The decision itself lives in automationSaveBlockReasons.ts
// (isDeletedTriggerSelfMutation), shared with the manager's notice so the two cannot drift.

function isDeletedTriggerBlockedActionType(type: string): boolean {
  return draft.value.triggerType === 'record.deleted' && TRIGGER_RECORD_MUTATING_ACTION_TYPES.has(type)
}

/**
 * Does this draft action (or a branch sub-action inside it) mutate the trigger record under a
 * `record.deleted` trigger? The draft's adapter onto the shared rule: the cross-base triple is read from the
 * config AS LOADED (this editor never authors it — see crossBaseTargetOf), and branch sub-actions are
 * editor-authored and carry no cross-base target, so their type alone decides.
 */
function deletedTriggerSelfMutationOf(action: DraftAction): boolean {
  return isDeletedTriggerSelfMutation(draft.value.triggerType, {
    type: action.type,
    completeCrossBaseTarget: hasCompleteCrossBaseTarget(action.originalConfig),
    nestedActionTypes: [
      ...(action.config.branches ?? []).flatMap((branch) => branch.actions.map((sub) => sub.type)),
      ...(action.config.defaultBranch?.actions ?? []).map((sub) => sub.type),
      ...(action.config.parallelBranches ?? []).flatMap((branch) => branch.actions.map((sub) => sub.type)),
      // A loaded branch the v1 UI cannot round-trip is kept READ-ONLY with its raw config preserved verbatim
      // (branchOriginal / parallelBranchOriginal); its sub-actions still run, so they still count here.
      ...rawBranchActionTypes(action.config.branchOriginal),
      ...rawBranchActionTypes(action.config.parallelBranchOriginal),
    ],
  })
}

const saveBlockActionSnapshots = computed<SaveBlockActionSnapshot[]>(() => {
  return draft.value.actions.map((action, index) => {
    const snapshot: SaveBlockActionSnapshot = { index, type: action.type }
    if (deletedTriggerSelfMutationOf(action)) snapshot.deletedTriggerSelfMutation = true
    if (action.type === 'send_dingtalk_group_message') {
      const destinationIds = parseGroupDestinationIds(action.config.destinationIds ?? action.config.destinationId)
      const destinationFieldPaths = parseRecipientFieldPathsText(action.config.destinationFieldPath)
      snapshot.groupMessage = {
        merged: !!action.mergeRows,
        destinationIdCount: destinationIds.length,
        destinationFieldPathCount: destinationFieldPaths.length,
        titleTemplate: typeof action.config.titleTemplate === 'string' ? action.config.titleTemplate : '',
        bodyTemplate: typeof action.config.bodyTemplate === 'string' ? action.config.bodyTemplate : '',
        publicFormBlockingErrorCount: publicFormLinkBlockingErrors(action.config.publicFormViewId).length,
        internalViewBlockingErrorCount: internalViewLinkBlockingErrors(action.config.internalViewId).length,
      }
    }
    if (action.type === 'send_dingtalk_person_message') {
      const userIds = parseUserIdsText(action.config.userIdsText)
      const memberGroupIds = parseMemberGroupIdsText(action.config.memberGroupIdsText)
      const recipientFieldPaths = parseRecipientFieldPathsText(action.config.recipientFieldPath)
      const memberGroupRecipientFieldPaths = parseRecipientFieldPathsText(action.config.memberGroupRecipientFieldPath)
      snapshot.personMessage = {
        merged: !!action.mergeRows,
        userIdCount: userIds.length,
        memberGroupIdCount: memberGroupIds.length,
        recipientFieldPathCount: recipientFieldPaths.length,
        memberGroupRecipientFieldPathCount: memberGroupRecipientFieldPaths.length,
        titleTemplate: typeof action.config.titleTemplate === 'string' ? action.config.titleTemplate : '',
        bodyTemplate: typeof action.config.bodyTemplate === 'string' ? action.config.bodyTemplate : '',
        publicFormBlockingErrorCount: publicFormLinkBlockingErrors(action.config.publicFormViewId).length,
        internalViewBlockingErrorCount: internalViewLinkBlockingErrors(action.config.internalViewId).length,
      }
    }
    if (action.type === 'send_email') {
      const recipients = parseEmailRecipientsText(action.config.recipientsText)
      snapshot.email = {
        recipientCount: recipients.length,
        subjectTemplate: typeof action.config.subjectTemplate === 'string' ? action.config.subjectTemplate : '',
        bodyTemplate: typeof action.config.bodyTemplate === 'string' ? action.config.bodyTemplate : '',
      }
    }
    if (action.type === 'send_notification') {
      snapshot.notification = {
        userIdCount: parseUserIdsText(action.config.userId).length,
        needsMessageOnOptOut: !!action.originalConfig?.mergeRows && !action.mergeRows && !action.config.message?.trim(),
      }
    }
    if (action.type === 'delete_record') {
      snapshot.deleteRecord = { acknowledged: isDeleteRecordAcknowledged(action) }
    }
    const crossBaseTarget = crossBaseTargetOf(action)
    // Only the MUTATE triple is a SAVE blocker. computeSaveBlockReasons blocks on "targetBaseId without
    // BOTH siblings" because automation-service.ts validateCrossBaseWriteConfig 400s exactly that shape —
    // and that validator skips create_record, so a cross-base create (targetBaseId alone, no targetRecordId
    // ever) saves fine on the server. Handing it to the save gate would make such a rule permanently
    // unsavable in this editor; the create case is surfaced by the banner instead (#5756 follow-up).
    if (crossBaseTarget && crossBaseTarget.kind === 'mutate') snapshot.crossBaseTarget = crossBaseTarget
    if (action.type === 'write_approval_form_values') {
      snapshot.fwbWriteback = {
        mappingCount: Array.isArray(action.config.fwbMappings) ? action.config.fwbMappings.length : 0,
        confirmed: fwbConfirmationStateFor(action) === 'confirmed',
        readOnly: fwbActionReadOnly(action),
      }
    }
    return snapshot
  })
})

// G-B2-25: resolves a field id authored in an action's config to its display name, for the
// one-line summary only (never used for save/validation — buildPayload keeps working off raw
// fieldIds). '' input or an id no longer present in `fields` falls back to the raw id itself, so
// the summary still shows SOMETHING real instead of silently blanking a valid reference.
function fieldLabelById(fieldId: unknown): string {
  const trimmed = typeof fieldId === 'string' ? fieldId.trim() : ''
  if (!trimmed) return ''
  return props.fields.find((f) => f.id === trimmed)?.name ?? trimmed
}

function countAuthoredFieldPairs(pairs: unknown): number {
  if (!Array.isArray(pairs)) return 0
  return pairs.filter((pair) => isPlainRecord(pair) && typeof pair.fieldId === 'string' && pair.fieldId.trim()).length
}

// G-B2-25: builds the plain, Vue-free snapshot automationActionSummary.ts turns into a sentence.
// Only the field/approval-template NAME lookups happen here (this component already has them);
// everything else is a pass-through of the same config/parse-helper values saveBlockActionSnapshots
// uses above, so the summary and the save-block reasons can never silently disagree about counts.
function buildActionSummarySnapshot(action: DraftAction): ActionSummarySnapshot {
  const snapshot: ActionSummarySnapshot = { type: action.type }
  if (action.mergeApproval) return { ...snapshot, mergedApproval: true }
  if (action.mergeRows) snapshot.mergedTitle = action.mergeRows.title
  if (action.type === 'update_record') {
    const pairs = (action.config.fieldUpdates as FieldPair[] | undefined) ?? []
    snapshot.updateRecord = {
      fieldUpdates: pairs.map((pair) => ({
        fieldLabel: fieldLabelById(pair.fieldId),
        value: typeof pair.value === 'string' ? pair.value : '',
      })),
    }
  } else if (action.type === 'create_record') {
    snapshot.createRecord = {
      targetSheetId: typeof action.config.targetSheetId === 'string' ? action.config.targetSheetId : '',
      fieldValueCount: countAuthoredFieldPairs(action.config.fieldValues),
    }
  } else if (action.type === 'send_webhook') {
    snapshot.webhook = {
      url: typeof action.config.url === 'string' ? action.config.url : '',
      method: typeof action.config.method === 'string' ? action.config.method : '',
    }
  } else if (action.type === 'send_notification') {
    snapshot.notification = {
      userId: typeof action.config.userId === 'string' ? action.config.userId : '',
      message: typeof action.config.message === 'string' ? action.config.message : '',
    }
  } else if (action.type === 'start_approval') {
    const templateId = typeof action.config.templateId === 'string' ? action.config.templateId.trim() : ''
    const templateName = approvalTemplates.value.find((t) => t.id === templateId)?.name
    snapshot.startApproval = {
      templateLabel: templateName || templateId,
      mappingCount: countAuthoredFieldPairs(action.config.formDataMappingPairs),
    }
  } else if (action.type === 'write_approval_form_values') {
    snapshot.fwbWriteback = {
      mappingCount: Array.isArray(action.config.fwbMappings) ? action.config.fwbMappings.length : 0,
      confirmed: fwbConfirmationStateFor(action) === 'confirmed',
      mode: fwbWriteModeFor(action),
    }
  } else if (action.type === 'send_email') {
    snapshot.email = {
      recipientCount: parseEmailRecipientsText(action.config.recipientsText).length,
      subjectTemplate: typeof action.config.subjectTemplate === 'string' ? action.config.subjectTemplate : '',
    }
  } else if (action.type === 'send_dingtalk_group_message') {
    const destinationIds = parseGroupDestinationIds(action.config.destinationIds ?? action.config.destinationId)
    const destinationFieldPaths = parseRecipientFieldPathsText(action.config.destinationFieldPath)
    snapshot.dingTalkGroupMessage = {
      destinationCount: destinationIds.length + destinationFieldPaths.length,
      titleTemplate: typeof action.config.titleTemplate === 'string' ? action.config.titleTemplate : '',
    }
  } else if (action.type === 'send_dingtalk_person_message') {
    const userIds = parseUserIdsText(action.config.userIdsText)
    const memberGroupIds = parseMemberGroupIdsText(action.config.memberGroupIdsText)
    const recipientFieldPaths = parseRecipientFieldPathsText(action.config.recipientFieldPath)
    const memberGroupRecipientFieldPaths = parseRecipientFieldPathsText(action.config.memberGroupRecipientFieldPath)
    snapshot.dingTalkPersonMessage = {
      recipientCount: userIds.length + memberGroupIds.length + recipientFieldPaths.length + memberGroupRecipientFieldPaths.length,
      titleTemplate: typeof action.config.titleTemplate === 'string' ? action.config.titleTemplate : '',
    }
  } else if (action.type === 'lock_record') {
    snapshot.lockRecord = { locked: action.config.locked === true }
  } else if (action.type === 'delete_record') {
    snapshot.deleteRecord = { acknowledged: isDeleteRecordAcknowledged(action) }
  } else if (action.type === 'condition_branch') {
    snapshot.conditionBranch = {
      branchCount: (action.config.branches as BranchDraft[] | undefined)?.length ?? 0,
      hasDefaultBranch: !!action.config.defaultBranch,
    }
  } else if (action.type === 'parallel_branch') {
    snapshot.parallelBranch = {
      branchCount: (action.config.parallelBranches as ParallelBranchDraft[] | undefined)?.length ?? 0,
    }
  }
  return snapshot
}

const actionSummaries = computed<string[]>(() =>
  draft.value.actions.map((action) => {
    if (action.type === CALL_CONNECTION_ACTION_TYPE) {
      const label = typeof action.config.ccObjectLabel === 'string' ? action.config.ccObjectLabel : ''
      return callConnectionSummaryText(label, isZh.value)
    }
    if (action.type === TRANSFORM_RECORDS_ACTION_TYPE) {
      const count = Array.isArray(action.config.trMappings) ? action.config.trMappings.length : 0
      return transformRecordsSummaryText(count, isZh.value)
    }
    return summarizeAutomationAction(buildActionSummarySnapshot(action), isZh.value)
  }),
)

// G-B2-25: per-action collapse state. DEFAULT policy: an action loaded from an already-saved rule
// (action.persisted === true) starts COLLAPSED behind its one-line summary; a brand-new action
// (the starter action in a fresh rule, or one pushed by addAction()) starts EXPANDED so its config
// is visible immediately. onDraftActionTypeChange() already flips `persisted` back to false on a
// type change (pre-existing, used for the delete-record-ack reset) — reused here as-is, so
// switching an existing action's type also re-expands it (the old config is gone; the author needs
// to see the new one) with zero extra bookkeeping. A manual toggle always overrides this default
// for THAT action from then on, mirroring the advancedSectionOpen precedent (G-B2-24): once the
// author has interacted with a card's collapse state directly, the heuristic stops fighting them.
const actionManualExpandOverrides = ref<Record<string, boolean>>({})

function isActionExpanded(action: DraftAction): boolean {
  const override = actionManualExpandOverrides.value[action.draftId]
  if (override === true) return true
  if (override === false) return false
  return action.persisted !== true
}

function setActionExpanded(action: DraftAction, expanded: boolean): void {
  actionManualExpandOverrides.value = { ...actionManualExpandOverrides.value, [action.draftId]: expanded }
}

function clearActionExpandOverride(draftId: string): void {
  if (actionManualExpandOverrides.value[draftId] === undefined) return
  const next = { ...actionManualExpandOverrides.value }
  delete next[draftId]
  actionManualExpandOverrides.value = next
}

// Integration assistant 1b (R-99 ③): the Flow layout's view of the draft. Read-only derivations — the step
// summary is actionSummaries[idx] itself, so both layouts always say the same thing about a step.
const flowTrigger = computed(() => {
  const triggerConfig = { ...draft.value.triggerConfig }
  // The draft edits schedule.interval in minutes (buildPayload sends minutes); describe what would be saved.
  if (draft.value.triggerType === 'schedule.interval') {
    const minutes = Number(triggerConfig.intervalMinutes)
    triggerConfig.intervalMs = Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : 0
  }
  // schedule.cron: describe the expression and timezone the save path will write — the preset over `cron`
  // (effectiveCronExpression, as buildPayload does) and the effective timezone (legacy UTC rules stay UTC).
  if (draft.value.triggerType === 'schedule.cron') {
    delete triggerConfig.expression
    triggerConfig.cron = effectiveCronExpression.value
    triggerConfig.timezone = scheduleTriggerTimezone.value
  }
  return flowTriggerCard({ triggerType: draft.value.triggerType, triggerConfig }, {
    isZh: isZh.value,
    fieldLabel: (id: string) => props.fields.find((field) => field.id === id)?.name ?? id,
  })
})

const flowSteps = computed<FlowEditStep[]>(() =>
  draft.value.actions.map((action, idx) => ({
    id: action.draftId,
    type: action.type,
    label: action.mergeApproval ? automationLabel('mergeApproval.short', isZh.value) : automationActionTypeLabel(action.type, isZh.value),
    summary: actionSummaries.value[idx] ?? '',
    category: flowStepCategory(action.type),
  })),
)

// Mirrors addAction()'s own refusals (and the Form layout hiding its add button) — never a third rule.
const flowAddBlockedReason = computed(() => {
  if (hasBatchApproval.value) return automationLabel('mergeApproval.only', isZh.value)
  if (draftCarriesRunIntegrationJob.value) return automationLabel('editor.flowAddStepIntegrationOnly', isZh.value)
  if (draft.value.actions.length >= 3) return automationLabel('editor.flowAddStepMaxReached', isZh.value)
  return ''
})

// Integration assistant 1c (R-99 ③): the node library. The catalog is every top-level type a Form row can
// ever offer; whether one is open right now is the Form's own answer for the row addAction() would append.
const FLOW_LIBRARY_CATALOG: readonly AutomationActionType[] = [
  ...SUPPORTED_SELECTABLE_ACTION_TYPES,
  FWB_ACTION_TYPE,
  RUN_INTEGRATION_JOB_ACTION_TYPE,
]

/** Why `type` cannot be chosen; '' when it can. Without a place given, for the row addAction() would append. */
function flowLibraryLockReasonFor(type: AutomationActionType, place: {
  addBlockedReason: string
  offered: readonly AutomationActionType[]
  siblingTypes: readonly string[]
  earlierNamed: boolean
} = {
  addBlockedReason: flowAddBlockedReason.value,
  offered: selectableActionTypes(NEW_ACTION_TYPE, draft.value.actions.length + 1),
  siblingTypes: callConnectionSiblingTypes(NEW_ACTION_TYPE),
  earlierNamed: hasNamedProducerBefore(draft.value.actions.length),
}): string {
  return flowLibraryLockReason(type, {
    addBlockedReason: place.addBlockedReason,
    offered: place.offered,
    optionDisabled: actionTypeOptionDisabled,
    deletedTriggerBlocked: isDeletedTriggerBlockedActionType,
    fwb: { flagOn: fwbWritebackEnabled.value, triggerType: draft.value.triggerType, outcomes: approvalCompletedOutcomes.value },
    runIntegrationJob: { switchOn: integrationRunActionEnabled.value, triggerType: draft.value.triggerType, actionCount: draft.value.actions.length + 1 },
    callConnection: {
      switchOn: callConnectionEnabled.value,
      triggerType: draft.value.triggerType,
      blockedBySuspending: place.siblingTypes.some((sibling) => CALL_CONNECTION_SUSPENDING_TYPES.includes(sibling)),
    },
    transformRecords: {
      callOn: callConnectionEnabled.value,
      stepOutputsOn: stepOutputsEnabled.value,
      hasEarlierNamed: place.earlierNamed,
    },
  }, isZh.value)
}

const flowLibraryGroups = computed(() => buildFlowLibrary({
  catalog: callConnectionEnabled.value ? [...FLOW_LIBRARY_CATALOG, CALL_CONNECTION_ACTION_TYPE, TRANSFORM_RECORDS_ACTION_TYPE] : FLOW_LIBRARY_CATALOG,
  isZh: isZh.value,
  lockReason: flowLibraryLockReasonFor,
}))

const flowLibraryComingSoonEntries = computed(() => flowLibraryComingSoon(isZh.value)
  // The real entries take their place.
  .filter(({ id }) => !callConnectionEnabled.value || (id !== 'connection_call' && id !== 'field_transform')))

// 1c: 上线门 — read-only; only the switches this editor already reads, plus the rule's loaded enabled state.
const flowGates = computed(() => buildFlowGates({
  actionTypes: draft.value.actions.map((action) => action.type),
  triggerType: draft.value.triggerType,
  features: {
    runAction: integrationRunActionEnabled.value,
    runEvent: integrationRunEventEnabled.value,
    fwb: fwbWritebackEnabled.value,
  },
  ruleEnabled: props.rule ? props.rule.enabled === true : null,
  isZh: isZh.value,
}))

/** 「配置」: back to Form with that action expanded and scrolled into view (the save-block-reason path). */
function configureFlowStep(idx: number): void {
  scrollToSaveBlockAnchor(`[data-action-index="${idx}"]`)
}

function editFlowTrigger(): void {
  scrollToSaveBlockAnchor('[data-field="triggerType"]')
}

// G-B2-22: locates the first entry collectConditionEditorEntries would flag as incomplete, in the
// same depth-first order areConditionsComplete's recursive `.every()` short-circuits on — so this
// always names the same condition/group the boolean check would have failed on first.
const firstIncompleteConditionAnchor = computed<string | undefined>(() => {
  for (const entry of conditionEditorEntries.value) {
    if (entry.kind === 'group') {
      if (entry.group.conditions.length === 0) return `[data-condition-group-path="${entry.pathKey}"]`
      continue
    }
    if (!isConditionLeafComplete(entry.condition)) return `[data-condition-path="${entry.pathKey}"]`
  }
  return undefined
})

// R-69 1b-iii: the client mirror of the server's run_integration_job save gate (validateRunIntegrationJobConfig
// + validateRunIntegrationJobTriggerCoupling, pinned byte-identical by the core-backend web-parity test), run on
// exactly what buildPayload would send: the rebuilt config and the trigger timezone triggerTimezoneForSave
// writes. A refusal becomes an inline save-block line instead of an opaque 400. The switch itself (403) is the
// server's: the action is not offered for a new selection while it is off.
// R-69 I6d: after the pure mirror, the count half of the server's rule-sheet guard (register R-90: EXACTLY ONE
// project per rule, the sheet's registered one) — checkRunIntegrationJobRuleSheetProjects, same server order.
// R-69 I6d fix round 2 (F2): before all of them, as on the server, the job must be the rule's ONLY action
// (checkRunIntegrationJobSoleAction, the mirror of validateRunIntegrationJobSoleAction).
const runIntegrationJobSaveBlockReasons = computed<SaveBlockReason[]>(() => {
  const indexes = draft.value.actions
    .map((action, idx) => (action.type === RUN_INTEGRATION_JOB_ACTION_TYPE ? idx : -1))
    .filter((idx) => idx >= 0)
  if (indexes.length === 0) return []
  const reasons: SaveBlockReason[] = []
  // R-69 I6d fix round 2 (F2), first as on the server: the job is its rule's ONLY action. The mirror is given what
  // buildPayload sends — the action list, and its first action's type as the legacy pair. Reachable from a LOADED
  // rule only (one stored before this rule, or written by hand): this editor adds nothing beside the job.
  const sole = checkRunIntegrationJobSoleAction(
    draft.value.actions[0]?.type ?? '',
    draft.value.actions.map((action) => ({ type: action.type })),
  )
  if (sole) {
    reasons.push({
      key: 'runIntegrationJobSole',
      message: isZh.value
        ? '「运行集成任务」必须是规则里唯一的动作：请移除其他动作（其他动作请另建一条规则）。'
        : 'Run integration job must be the only action of its rule: remove the other actions (give them a rule of their own).',
      anchor: `[data-action-index="${indexes[0]}"] [data-action-config="run_integration_job"]`,
    })
  }
  // Then the switch (its 403 RUN_ACTION_DISABLED). A loaded action stays listed
  // while the switch is off, but the rule cannot be saved with it — say so instead of an opaque 403.
  if (!integrationRunActionEnabled.value) {
    reasons.push({
      key: 'runIntegrationJobSwitch',
      message: isZh.value
        ? '此服务器未开启「运行集成任务」动作，带此动作的规则不能保存；请移除该动作或请管理员开启。'
        : 'The run integration job action is switched off on this server, so a rule with it cannot be saved; remove the action or ask an administrator.',
      anchor: `[data-action-index="${indexes[0]}"] [data-action-config="run_integration_job"]`,
    })
  }
  for (const idx of indexes) {
    const config = buildRunIntegrationJobConfig(draft.value.actions[idx].config)
    const check = checkRunIntegrationJobConfig(config, `actions[${idx}].config`) ?? checkRunIntegrationJobRuleSheetProjects(config)
    if (check) {
      reasons.push({
        key: `runIntegrationJob:${idx}`,
        message: runIntegrationJobConfigBlockText(check.code, idx),
        anchor: `[data-action-index="${idx}"] [data-action-config="run_integration_job"]`,
      })
    }
  }
  const triggerTimezone = triggerTimezoneForSave({
    triggerType: draft.value.triggerType,
    draftTimezone: draft.value.triggerConfig.timezone,
    storedRule: props.rule ?? null,
  })
  const coupling = checkRunIntegrationJobTriggerCoupling(
    draft.value.triggerType,
    triggerTimezone ? { ...draft.value.triggerConfig, timezone: triggerTimezone } : { ...draft.value.triggerConfig, timezone: undefined },
  )
  if (coupling) {
    reasons.push({
      key: 'runIntegrationJobTrigger',
      message: runIntegrationJobCouplingBlockText(coupling.code),
      anchor: `[data-action-index="${indexes[0]}"] [data-action-config="run_integration_job"]`,
    })
  }
  // R-69 1b-ii (owner-approved 2026-11-11): a job rule carries no conditions — its schedule trigger fires with an
  // empty record, so a condition would skip every run (checkRunIntegrationJobConditions, the mirror of the server's
  // validateRunIntegrationJobConditions), given what buildPayload sends: the group only when it has a node.
  const conditionsCheck = checkRunIntegrationJobConditions(
    draft.value.conditions.conditions.length > 0 ? { conjunction: draft.value.conditions.conjunction, conditions: draft.value.conditions.conditions } : null,
  )
  if (conditionsCheck) {
    reasons.push({
      key: 'runIntegrationJobConditions',
      message: isZh.value
        ? '带「运行集成任务」的规则不能设置触发条件（定时触发没有记录可判断，条件会让每次运行都被跳过）：请移除所有条件。'
        : 'A rule with run integration job cannot have conditions (a schedule trigger has no record to test, so every run would be skipped): remove all conditions.',
      anchor: `[data-action-index="${indexes[0]}"] [data-action-config="run_integration_job"]`,
    })
  }
  return reasons
})

function runIntegrationJobConfigBlockText(code: string, idx: number): string {
  const zh = isZh.value
  const step = zh ? `动作 ${idx + 1}（运行集成任务）：` : `Action ${idx + 1} (run integration job): `
  switch (code) {
    case 'projects_empty':
      return step + (zh ? '请填写项目号（恰一个：本表登记的项目）。' : 'enter the project number (exactly one: the project this sheet is registered to).')
    // R-69 I6d: one rule, one project (the server's rule-sheet guard). The pure mirror's own cap answers
    // `projects_too_many` first for a very long list; for the author it is the same thing to fix.
    case 'projects_too_many':
    case 'projects_not_single':
      return step + (zh ? '只能填写一个项目号：本表登记的项目。' : 'list exactly one project number: the project this sheet is registered to.')
    case 'project_shape':
      return step + (zh ? '项目号只能是 1–128 个可见 ASCII 字符（不含空格，不含 ://）。' : 'a project number must be 1–128 visible ASCII characters (no spaces, no "://").')
    case 'project_repeat':
      return step + (zh ? '项目号不能重复。' : 'a project number is listed twice.')
    case 'timeout_integer':
    case 'timeout_min':
    case 'timeout_max':
      return step + (zh
        ? `超时须为 1–${RUN_INTEGRATION_JOB_TIMEOUT_MAX_MINUTES} 分钟。`
        : `the timeout must be 1–${RUN_INTEGRATION_JOB_TIMEOUT_MAX_MINUTES} minutes.`)
    case 'pipeline_key':
    case 'pipeline_dry_run':
    case 'pipeline_not_deliverable':
      return step + (zh ? '「管道」任务种类暂不可用，请选择「备料拉取」。' : 'the pipeline job kind is not available yet; choose stock-prep pull.')
    case 'apply_mode':
    case 'apply_when_ready':
      return step + (zh ? '只支持「仅预演」。' : 'only dry run is supported.')
    default:
      return step + (zh ? '配置无效，请重新选择任务种类与项目。' : 'the configuration is invalid; choose the job kind and projects again.')
  }
}

function runIntegrationJobCouplingBlockText(code: string): string {
  const zh = isZh.value
  if (code === 'trigger_not_cron') {
    return zh ? '运行集成任务只能用于「定时（Cron）」触发器。' : 'Run integration job needs a scheduled (cron) trigger.'
  }
  if (code === 'timezone_invalid') {
    return zh ? '定时触发器的时区无效。' : 'The schedule trigger timezone is not a valid timezone.'
  }
  return zh
    ? '运行集成任务要求定时触发器声明时区：请先点「切换到业务时区」。'
    : 'Run integration job needs the schedule trigger to declare a timezone: use "switch to business time" first.'
}

function callConnectionSiblingTypes(currentType: string): string[] {
  const types = draft.value.actions.flatMap(({ type, config }) => type === 'condition_branch' ? [
    type,
    ...(config.branches ?? []).flatMap((branch) => branch.actions.map((action) => action.type)),
    ...(config.defaultBranch?.actions ?? []).map((action) => action.type),
  ] : [type])
  const idx = types.indexOf(currentType as AutomationActionType)
  return types.filter((_, index) => index !== idx)
}

function conditionBranchActionTypes(index: number, branch: DefaultBranchDraft, actionIndex: number) {
  const currentType = branch.actions[actionIndex].type
  return CONDITION_BRANCH_AUTHORABLE_ACTION_TYPES.filter((type) => {
    if (type === currentType) return true
    if (type === 'wait_for_callback') return !draftCarriesCallConnection.value
    if (type === CALL_CONNECTION_ACTION_TYPE) {
      return isCallConnectionSelectable({
        switchOn: branchStepsEnabled.value && callConnectionEnabled.value,
        triggerType: draft.value.triggerType,
        currentType,
        siblingTypes: callConnectionSiblingTypes(currentType),
      })
    }
    if (type === TRANSFORM_RECORDS_ACTION_TYPE) {
      return isTransformRecordsSelectable({
        callOn: branchStepsEnabled.value && callConnectionEnabled.value,
        stepOutputsOn: stepOutputsEnabled.value,
        currentType,
        earlierNamed: producerStepsBefore(index, branch, actionIndex).length > 0,
      })
    }
    return true
  })
}

const branchActionChoices = (index: number, branch: DefaultBranchDraft, actionIndex: number) => actionChoices(
  branch.actions[actionIndex].type,
  conditionBranchActionTypes(index, branch, actionIndex),
  { readsOn: branchStepsEnabled.value && callConnectionEnabled.value, earlierNamed: producerStepsBefore(index, branch, actionIndex).length > 0 },
)

function producerStepsBefore(index: number, branch?: DefaultBranchDraft, actionIndex = 0): Array<{ stepKey: string; columns: string[] }> {
  const steps: Array<{ stepKey: string; columns: string[] }> = []
  for (const action of draftSteps.value) {
    if (action.scope ? action.branch !== branch || action.actionIndex! >= actionIndex : action.topIndex >= index) continue
    // A partial rename can temporarily duplicate an option key.
    if (steps.some(({ stepKey }) => stepKey === (action.config.ccStepKey ?? action.config.trStepKey))) continue
    if (action.type === CALL_CONNECTION_ACTION_TYPE) {
      const stepKey = action.config.ccStepKey
      if (typeof stepKey !== 'string' || !isCallConnectionStepKey(stepKey)) continue
      const columns = Array.isArray(action.config.ccColumns)
        ? action.config.ccColumns.filter((column): column is string => typeof column === 'string')
        : []
      steps.push({ stepKey, columns })
      continue
    }
    if (action.type !== TRANSFORM_RECORDS_ACTION_TYPE) continue
    const stepKey = action.config.trStepKey
    if (typeof stepKey !== 'string' || !isTransformStepKey(stepKey)) continue
    steps.push({ stepKey, columns: transformDraftColumns(action.config as { trMappings?: Array<{ targetField?: string }> }) })
  }
  return steps
}

function hasNamedProducerBefore(index: number): boolean {
  return producerStepsBefore(index).length > 0
}

const firstCallConnectionIndex = computed(() => draft.value.actions.findIndex((action) => action.type === CALL_CONNECTION_ACTION_TYPE))

function pickedRowColumnsForReshape(): Array<{ name: string; type: string }> {
  const first = draft.value.actions.find((action) => action.type === CALL_CONNECTION_ACTION_TYPE)
  const columns = Array.isArray(first?.config.ccRowColumns) ? first.config.ccRowColumns as CallConnectionRowColumn[] : []
  return columns
    .filter((column) => isUsableColumnName(column.name))
    .map((column) => ({
      name: column.name,
      type: props.fields.find((field) => field.id === column.fieldId)?.type ?? '',
    }))
}

function columnsReadWithPickedRow(): string[] {
  return draftSteps.value.flatMap(({ type, config, topIndex, branch, actionIndex }) => {
    if (type !== TRANSFORM_RECORDS_ACTION_TYPE || config.trWithRow !== true) return []
    return producerStepsBefore(topIndex, branch, actionIndex).find(({ stepKey }) => stepKey === config.trFromStep)?.columns ?? []
  })
}

// A panel holds the draft it mounted with. Removing the row before it must not give it another row's draft.
const readStepIds = new WeakMap<object, symbol>()
function readStepId(config: DraftActionConfig): symbol {
  if (!readStepIds.has(config)) readStepIds.set(config, Symbol())
  return readStepIds.get(config)!
}

function readStepProps(index: number, current: DraftActionConfig, branch?: DefaultBranchDraft, actionIndex = 0) {
  const takenNames = draftSteps.value.flatMap(({ config }) => {
    const name = config.ccStepKey ?? config.trStepKey ?? config.stepKey
    return config !== current && typeof name === 'string' && name !== '' ? [name] : []
  })
  return {
    isZh: isZh.value,
    fields: props.fields,
    callConnectionEnabled: callConnectionEnabled.value,
    branchDisabled: !!branch && !branchStepsEnabled.value,
    stepOutputsEnabled: stepOutputsEnabled.value,
    rowWriteBackEnabled: rowWriteBackEnabled.value,
    rowFillEnabled: rowFillEnabled.value,
    scheduledReadsEnabled: scheduledReadsEnabled.value,
    stepOnErrorEnabled: stepOnErrorEnabled.value,
    earlierSteps: producerStepsBefore(index, branch, actionIndex),
    takenNames,
    rowColumns: pickedRowColumnsForReshape(),
    mergedColumns: columnsReadWithPickedRow(),
    resultColumns: lastResultColumns.value,
    isFirstRead: !branch && index === firstCallConnectionIndex.value,
    inBranch: !!branch,
  }
}

function onProducerRename(current: DraftActionConfig, payload: { from: string; to: string }): void {
  const steps = draftSteps.value
  const index = steps.findIndex(({ config }) => config === current)
  if (index < 0) return
  const { scope } = steps[index]
  steps.forEach((action, actionIndex) => {
    if (actionIndex <= index || (scope && action.scope !== scope)) return
    if (action.type === CALL_CONNECTION_ACTION_TYPE && typeof action.config.ccKey === 'string') {
      action.config.ccKey = rewriteCallConnectionStepKey(action.config.ccKey, payload.from, payload.to)
    }
    if (action.type === TRANSFORM_RECORDS_ACTION_TYPE && action.config.trFromStep === payload.from) {
      action.config.trFromStep = payload.to
    }
    for (const branch of action.type === 'condition_branch' ? action.config.branches ?? [] : []) {
      for (const condition of branch.conditions) {
        if (stepConditionField(condition.fieldId)?.stepKey === payload.from) condition.fieldId = condition.fieldId.replace(`steps.${payload.from}.`, `steps.${payload.to}.`)
      }
    }
  })
}

function onRowColumnRename(payload: { from: string; to: string }): void {
  draftSteps.value.forEach((action) => {
    if (action.type === CALL_CONNECTION_ACTION_TYPE && typeof action.config.ccKey === 'string') {
      action.config.ccKey = rewriteCallConnectionRowColumn(action.config.ccKey, payload.from, payload.to)
    }
    if (action.type === TRANSFORM_RECORDS_ACTION_TYPE) {
      rewriteTransformRowColumn(action.config as unknown as TransformRecordsDraft, payload.from, payload.to)
    }
  })
}

function callConnectionTriggerConfigForCheck(): Record<string, unknown> {
  const triggerConfig: Record<string, unknown> = { ...draft.value.triggerConfig }
  if (draft.value.triggerType === 'schedule.cron' && cronPreset.value !== 'custom') {
    triggerConfig.cron = cronPreset.value
  }
  if (draft.value.triggerType === 'schedule.interval') {
    delete triggerConfig.intervalMs
    const minutes = triggerConfig.intervalMinutes
    if (typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0) {
      const ms = Math.round(minutes * 60_000)
      if (Number.isFinite(ms) && ms >= 1000) triggerConfig.intervalMs = ms
    }
  }
  if (draft.value.triggerType === 'schedule.cron' || draft.value.triggerType === 'schedule.interval') {
    const timezone = triggerTimezoneForSave({
      triggerType: draft.value.triggerType,
      draftTimezone: triggerConfig.timezone,
      storedRule: props.rule ?? null,
    })
    if (timezone) triggerConfig.timezone = timezone
  }
  return triggerConfig
}

function callConnectionDraftOf(action: DraftStep): CallConnectionDraft {
  return action.config as unknown as CallConnectionDraft
}

function writeBackRowsOf(action: DraftStep): Array<{ fieldId?: string; column?: string }> {
  const rows = callConnectionDraftOf(action).ccWriteBack
  return Array.isArray(rows) ? rows : []
}

function configWithoutWriteBack(config: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainRecord(config.rowInput)) return config
  const rowInput = { ...config.rowInput }
  delete rowInput.writeBack
  delete rowInput.forEditors
  return { ...config, rowInput }
}

/** Columns of the last top-level read or convert step, or null when they are not known. */
function knownLastProducerColumns(actions: DraftStep[]): readonly string[] | null {
  const last = [...actions].reverse().find(({ type }) => type === CALL_CONNECTION_ACTION_TYPE || type === TRANSFORM_RECORDS_ACTION_TYPE)
  if (!last || last.scope) return null
  if (last.type === TRANSFORM_RECORDS_ACTION_TYPE) {
    return transformDraftColumns(last.config as { trMappings?: Array<{ targetField?: string }> })
  }
  const row = callConnectionDraftOf(last)
  if (row.ccColumnsKnown !== true || !Array.isArray(row.ccColumns)) return null
  return row.ccColumns.filter((column): column is string => typeof column === 'string')
}

function referenceStepsOf(actions: DraftStep[]): CallConnectionDraftStep[] {
  return actions.map((action) => {
    if (action.type === CALL_CONNECTION_ACTION_TYPE) {
      const row = callConnectionDraftOf(action)
      return {
        type: action.type, scope: action.scope,
        ...(row.ccStepKey !== '' ? { stepKey: row.ccStepKey } : {}),
        ...(row.ccKey !== '' ? { key: row.ccKey } : {}),
        columns: row.ccColumnsKnown ? row.ccColumns : null,
      }
    }
    if (action.type === TRANSFORM_RECORDS_ACTION_TYPE) {
      const stepKey = typeof action.config.trStepKey === 'string' ? action.config.trStepKey : ''
      const fromStep = typeof action.config.trFromStep === 'string' ? action.config.trFromStep : ''
      return {
        type: action.type, scope: action.scope,
        ...(stepKey !== '' ? { stepKey } : {}),
        ...(fromStep !== '' ? { fromStep } : {}),
        columns: transformDraftColumns(action.config as { trMappings?: Array<{ targetField?: string }> }),
      }
    }
    const stepKey = action.config.stepKey
    return {
      type: action.type, scope: action.scope,
      ...(typeof stepKey === 'string' && stepKey !== '' ? { stepKey } : {}),
      columns: null,
    }
  })
}

function pushReferenceIssue(reasons: SaveBlockReason[], issue: ReturnType<typeof checkCallConnectionDraftReferences>): void {
  if (!issue) return
  const fromStep = issue.via === 'fromStep'
  const step = draftSteps.value[issue.index]
  reasons.push({
    key: fromStep ? `reshape:ref:${issue.code}:${issue.index}` : `callConnection:${issue.code}:${issue.index}`,
    message: fromStep
      ? transformBlockText(issue.code, step.topIndex, isZh.value, issue.name)
      : callConnectionBlockText(issue.code, step.topIndex, isZh.value, issue.name),
    anchor: `${step.anchor} [data-action-config="${step.type}"]`,
  })
}

function reshapeSourceColumns(index: number, stepKey: string): { columns: readonly string[] } | 'unknown' | null {
  const steps = draftSteps.value
  for (let i = 0; i < index; i += 1) {
    const action = steps[i]
    if (action.scope && action.scope !== steps[index].scope) continue
    if (action.type === CALL_CONNECTION_ACTION_TYPE && action.config.ccStepKey === stepKey && isCallConnectionStepKey(stepKey)) {
      if (action.config.ccColumnsKnown !== true) return 'unknown'
      const columns = Array.isArray(action.config.ccColumns)
        ? action.config.ccColumns.filter((column): column is string => typeof column === 'string')
        : []
      return { columns }
    }
    if (action.type === TRANSFORM_RECORDS_ACTION_TYPE && action.config.trStepKey === stepKey && isTransformStepKey(stepKey)) {
      return { columns: transformDraftColumns(action.config as { trMappings?: Array<{ targetField?: string }> }) }
    }
  }
  return null
}

/** Two lines of one table for the same value: a save would keep the last one only. */
function repeatedDictionaryValue(config: Record<string, unknown>): string | undefined {
  const mappings = Array.isArray(config.trMappings) ? config.trMappings as TransformRecordsDraft['trMappings'] : []
  for (const { fns } of mappings) {
    for (const { fn, pairs } of fns) {
      if (fn !== 'dictMap') continue
      const repeated = pairs.find(({ from }, index) => pairs.findIndex((pair) => pair.from === from) !== index)
      if (repeated) return repeated.from
    }
  }
  return undefined
}

function repeatedTargetName(config: Record<string, unknown>): string | undefined {
  const mapping = isPlainRecord(config.mapping) ? config.mapping : null
  const rows = mapping && Array.isArray(mapping.fieldMappings) ? mapping.fieldMappings as Array<{ targetField?: unknown }> : []
  const names = rows.map((row) => (typeof row?.targetField === 'string' ? row.targetField : ''))
  return names.find((name, nameIndex) => name !== '' && names.indexOf(name) !== nameIndex)
}

const callConnectionSaveBlockReasons = computed<SaveBlockReason[]>(() => {
  const actions = draftSteps.value
  const indexes = actions
    .map((action, idx) => (action.type === CALL_CONNECTION_ACTION_TYPE ? idx : -1))
    .filter((idx) => idx >= 0)
  const reasons: SaveBlockReason[] = []
  const anchorFor = (idx: number) => `${actions[idx].anchor} [data-action-config="call_connection"]`
  const branchStep = actions.find((action) => action.scope)
  if (branchStep && !branchStepsEnabled.value) {
    reasons.push({ key: 'callConnection:branch_off', message: callConnectionBlockText('branch_off', null, isZh.value), anchor: branchStep.anchor })
  }
  // A rule without the action is left to the server: its drafts keep earlier text the save does not send.
  if (indexes.length === 0) {
    if (actions.some((action) => action.type === TRANSFORM_RECORDS_ACTION_TYPE)) {
      pushReferenceIssue(reasons, checkCallConnectionDraftReferences(referenceStepsOf(actions)))
    }
    return reasons
  }
  const push = (key: string, code: string, index: number | null, detail?: string) => {
    reasons.push({
      key,
      message: callConnectionBlockText(code, index === null ? null : actions[index].topIndex, isZh.value, detail),
      anchor: index === null ? anchorFor(indexes[0]) : anchorFor(index),
    })
  }
  if (!callConnectionEnabled.value) push('callConnection:switch', 'switch_off', null)
  // Judged on what the save would send, not on the draft.
  const sent = buildPayload().actions ?? []
  const shape = { actionType: sent[0]?.type ?? '', actionConfig: sent[0]?.config, actions: sent }
  const placement = checkCallConnectionPlacement(shape)
  if (placement?.at !== undefined) {
    reasons.push({
      key: `callConnection:placement:${placement.code}`,
      message: callConnectionBlockText(placement.code, placement.at, isZh.value),
      anchor: `[data-action-index="${placement.at}"]`,
    })
  } else if (placement && placement.code !== 'transform_first') push(`callConnection:placement:${placement.code}`, placement.code, indexes[0])
  const built = indexes.map((idx) => ({ idx, config: buildCallConnectionConfig(actions[idx].config) }))
  const firstRead = indexes.find((index) => !actions[index].scope)
  const firstColumns = firstRead === undefined ? [] : callConnectionDraftOf(actions[firstRead]).ccRowColumns ?? []
  let anyStepOutputs = false
  for (const entry of built) {
    const parsed = checkCallConnectionRequest(entry.config, `actions[${entry.idx}].config`)
    if (!('request' in parsed)) {
      if (parsed.code === 'row_input' && entry.idx !== firstRead) {
        // The names and the write-back lines show only on the first read, so this is the one thing to put right here.
        push(`callConnection:row_late:${entry.idx}`, 'row_late', entry.idx)
      } else if (parsed.code === 'row_input') {
        const rows = writeBackRowsOf(actions[entry.idx])
        const incomplete = writeBackRowsIncomplete(rows)
        const names = checkCallConnectionRequest(configWithoutWriteBack(entry.config), `actions[${entry.idx}].config`)
        const namesBad = !('request' in names) && names.code === 'row_input'
        if (namesBad || !incomplete) push(`callConnection:row_input:${entry.idx}`, 'row_input', entry.idx)
      } else {
        const code = parsed.code === 'config_id' || parsed.code === 'not_object' || parsed.code === 'kind' || parsed.code === 'operation_required'
          ? 'choose_read'
          : parsed.code === 'step_key'
            ? 'step_key'
            : parsed.code === 'key_reference' || parsed.code === 'key_type'
              ? 'key_reference'
              : parsed.code === 'key_plain'
                ? 'key_plain'
                : 'invalid'
        push(`callConnection:${code}:${entry.idx}`, code, entry.idx)
      }
      continue
    }
    if (usesStepOutputs(parsed.request)) anyStepOutputs = true
    const draftRow = callConnectionDraftOf(actions[entry.idx])
    const rowColumns = Array.isArray(draftRow.ccRowColumns) ? draftRow.ccRowColumns : []
    if (entry.idx === firstRead) {
      const names = rowColumns.map((column) => column.name)
      if (names.some((name, nameIndex) => name !== '' && names.indexOf(name) !== nameIndex)) {
        push(`callConnection:row_duplicate:${entry.idx}`, 'row_duplicate', entry.idx)
      }
      const wrong = rowColumns.find((column) => {
        if (!isUsableColumnName(column.name)) return false
        const field = props.fields.find((item) => item.id === column.fieldId)
        return !field || !PICKED_ROW_FIELD_TYPES.has(field.type)
      })
      if (wrong) push(`callConnection:row_field:${entry.idx}`, 'row_field', entry.idx, wrong.name)
      for (const { fieldId } of writeBackRowsOf(actions[entry.idx])) {
        const target = props.fields.find((item) => item.id === fieldId)
        if (!fieldId || (target && PICKED_ROW_FIELD_TYPES.has(target.type) && !isFieldReadOnlyForPeople(target))) continue
        push(`callConnection:write_back_field:${entry.idx}`, 'write_back_field', entry.idx, target?.name)
        break
      }
    } else if (rowColumns.length > 0 || isPlainRecord(draftRow.ccRowInput)) {
      push(`callConnection:row_late:${entry.idx}`, 'row_late', entry.idx)
    }
    const keyColumn = typeof parsed.request.inputs.key === 'string' ? rowReferenceColumn(parsed.request.inputs.key) : null
    if (keyColumn !== null) {
      const declared = firstColumns.find((column) => column.name === keyColumn)
      if (!declared) push(`callConnection:row_undeclared:${entry.idx}`, 'row_undeclared', entry.idx)
      else if (props.fields.find((field) => field.id === declared.fieldId)?.type === 'boolean') {
        push(`callConnection:row_checkbox:${entry.idx}`, 'row_checkbox', entry.idx)
      }
    }
    if (draftRow.ccNeedsKey !== null) {
      const keyUse = callConnectionKeyUseMessage(
        `actions[${entry.idx}].config`,
        draftRow.ccNeedsKey,
        parsed.request.inputs.key !== undefined,
      )
      if (keyUse) {
        const code = draftRow.ccNeedsKey ? 'key_required' : 'key_unused'
        push(`callConnection:${code}:${entry.idx}`, code, entry.idx)
      }
    }
  }
  if (firstRead !== undefined && writeBackRowsIncomplete(writeBackRowsOf(actions[firstRead]))) {
    push(`callConnection:write_back_incomplete:${firstRead}`, 'write_back_incomplete', firstRead)
  }
  if (firstRead !== undefined && writeBackColumnMissing(writeBackRowsOf(actions[firstRead]), knownLastProducerColumns(actions))) {
    push(`callConnection:write_back_column:${firstRead}`, 'write_back_column', firstRead)
  }
  if (!stepOutputsEnabled.value && anyStepOutputs) push('callConnection:stepOutputs', 'step_outputs', null)
  if (props.rule?.enabled === true && built.some((entry) => isPlainRecord(entry.config.rowInput))) {
    push('callConnection:preview_only', 'preview_only', null)
  } else if (props.rule?.enabled === true && !scheduledReadsEnabled.value) {
    push('callConnection:schedule_off', 'schedule_off', null)
  }
  pushReferenceIssue(reasons, checkCallConnectionDraftReferences(referenceStepsOf(actions)))
  const trigger = checkCallConnectionTrigger(draft.value.triggerType, callConnectionTriggerConfigForCheck())
  if (trigger) {
    const code = trigger.code === 'too_often'
      ? (draft.value.triggerType === 'schedule.interval' ? 'too_often_interval' : 'too_often_cron')
      : trigger.code
    push(`callConnection:trigger:${code}`, code, null)
  }
  const conditions = checkCallConnectionConditions(
    draft.value.conditions.conditions.length > 0
      ? { conjunction: draft.value.conditions.conjunction, conditions: draft.value.conditions.conditions }
      : null,
  )
  if (conditions) push('callConnection:conditions', 'conditions', null)
  return reasons
})

const transformRecordsSaveBlockReasons = computed<SaveBlockReason[]>(() => {
  const actions = draftSteps.value
  const indexes = actions
    .map((action, idx) => (action.type === TRANSFORM_RECORDS_ACTION_TYPE ? idx : -1))
    .filter((idx) => idx >= 0)
  if (indexes.length === 0) return []
  const reasons: SaveBlockReason[] = []
  const anchorFor = (idx: number) => `${actions[idx].anchor} [data-action-config="transform_records"]`
  if (!callConnectionEnabled.value || !stepOutputsEnabled.value) {
    reasons.push({
      key: 'reshape:disabled',
      message: transformBlockText(callConnectionEnabled.value ? 'step_outputs' : 'switch_off', null, isZh.value),
      anchor: anchorFor(indexes[0]),
    })
  }
  if (!actions.some((action) => action.type === CALL_CONNECTION_ACTION_TYPE)) {
    reasons.push({
      key: 'reshape:needs_call',
      message: transformBlockText('needs_call', null, isZh.value),
      anchor: anchorFor(indexes[0]),
    })
  }
  if (actions[0]?.type === TRANSFORM_RECORDS_ACTION_TYPE) {
    reasons.push({
      key: 'reshape:transform_first',
      message: transformBlockText('transform_first', null, isZh.value),
      anchor: anchorFor(0),
    })
  }
  const firstCall = actions.findIndex((action) => !action.scope && action.type === CALL_CONNECTION_ACTION_TYPE)
  const firstBuilt = firstCall >= 0 ? buildCallConnectionConfig(actions[firstCall].config) : null
  const rowInput = isPlainRecord(firstBuilt?.rowInput) ? firstBuilt.rowInput : null
  const rowColumnNames = rowInput && isPlainRecord(rowInput.columns) ? Object.keys(rowInput.columns) : []
  for (const idx of indexes) {
    const built = buildTransformRecordsConfig(actions[idx].config)
    const parsed = checkTransformRecordsConfig(built, `actions[${idx}].config`)
    if (!('config' in parsed)) {
      const code = parsed.code === 'duplicate_target' || parsed.code === 'target_field' || parsed.code === 'step_key'
        ? parsed.code
        : 'invalid'
      reasons.push({
        key: `reshape:${code}:${idx}`,
        message: transformBlockText(code, actions[idx].topIndex, isZh.value, code === 'duplicate_target' ? repeatedTargetName(built) : undefined),
        anchor: anchorFor(idx),
      })
      continue
    }
    const repeated = repeatedDictionaryValue(actions[idx].config)
    if (repeated !== undefined) {
      reasons.push({ key: `reshape:dict_duplicate:${idx}`, message: transformBlockText('dict_duplicate', actions[idx].topIndex, isZh.value, repeated), anchor: anchorFor(idx) })
      continue
    }
    const path = `actions[${idx}].config`
    if (transformWithRowError(path, parsed.config.source.withRow === true, rowInput !== null)) {
      reasons.push({
        key: `reshape:with_row:${idx}`,
        message: transformBlockText('with_row', actions[idx].topIndex, isZh.value),
        anchor: anchorFor(idx),
      })
      continue
    }
    const source = reshapeSourceColumns(idx, parsed.config.source.fromStep)
    if (source === null || source === 'unknown') continue
    const columnIssue = checkTransformColumns(
      path,
      parsed.config,
      source.columns,
      parsed.config.source.withRow === true ? rowColumnNames : [],
    )
    if (!columnIssue) continue
    reasons.push({
      key: `reshape:${columnIssue.code}:${idx}`,
      message: transformBlockText(columnIssue.code, actions[idx].topIndex, isZh.value, columnIssue.column),
      anchor: anchorFor(idx),
    })
  }
  return reasons
})

// The server refuses a date reminder without its date column; say it before the request.
const dateFieldSaveBlockReasons = computed<SaveBlockReason[]>(() => {
  const { triggerType, triggerConfig } = draft.value
  if (triggerType !== 'schedule.date_field') return []
  if (typeof triggerConfig.dateFieldId === 'string' && triggerConfig.dateFieldId.trim()) return []
  return [{
    key: 'dateFieldId',
    message: isZh.value ? '还没有选择日期字段。' : 'No date field is selected.',
    anchor: '[data-field="dateFieldId"]',
  }]
})

// A notification inside a condition branch without a recipient or a text fails at every run, and the server's
// save check only reads the top-level actions, so say it here, as for a top-level notification.
const branchNotificationSaveBlockReasons = computed<SaveBlockReason[]>(() => {
  if (conditionBranchReadOnlyReason.value) return []
  const reasons: SaveBlockReason[] = []
  draft.value.actions.forEach(({ type, config }, index) => {
    if (type !== 'condition_branch') return
    const check = (branch: { actions: Array<{ type: string; userId?: string; message?: string }> }, scope: string, row: string, key: string) => {
      branch.actions.forEach((action, actionIndex) => {
        if (action.type !== 'send_notification') return
        const noRecipient = parseUserIdsText(action.userId).length === 0
        if (!noRecipient && action.message?.trim()) return
        reasons.push({
          key: `action-${index}-${key}-notification-${actionIndex}`,
          message: noRecipient
            ? (isZh.value ? '分支里的「发送通知」还没有选接收人。' : 'A notification inside a branch has no recipient.')
            : (isZh.value ? '分支里的「发送通知」还没有写内容。' : 'A notification inside a branch has no message.'),
          anchor: `[data-action-index="${index}"] ${scope} [${row}="${actionIndex}"]`,
        })
      })
    }
    ;(config.branches ?? []).forEach((branch, branchIndex) =>
      check(branch, `[data-branch-index="${branchIndex}"]`, 'data-branch-action-index', `branch-${branchIndex}`))
    if (config.defaultBranch) check(config.defaultBranch, '[data-field="default-branch"]', 'data-default-branch-action-index', 'default')
  })
  return reasons
})

// G-B2-22: saveBlockReasons is the single source of truth for "why can't I save" — canSave is
// derived from it below so the button's disabled state and the reasons shown to the author can
// never disagree. See automationSaveBlockReasons.ts for the aggregation itself; every condition
// here is the exact condition the old canSave silently checked (kept in the same order).
const saveBlockReasons = computed<SaveBlockReason[]>(() => {
  const secret = typeof draft.value.triggerConfig.secret === 'string' ? draft.value.triggerConfig.secret.trim() : ''
  const reasons = computeSaveBlockReasons({
    isZh: isZh.value,
    name: draft.value.name,
    actionsCount: draft.value.actions.length,
    triggerType: draft.value.triggerType,
    // T1-3: mirror the backend save gate (templateId / no-conditions / notification-only actions).
    approvalCompletedBlockReason: approvalCompletedBlockReason.value,
    approvalTaskCreatedBlockReason: approvalTaskCreatedBlockReason.value,
    fwbWrongTriggerBlockReason: fwbWrongTriggerBlockReason.value,
    // T1-2: a signing secret is required; an existing rule with a stored (redacted-on-read) secret
    // may leave the field blank to keep it.
    webhookSecretPresent: !!secret,
    ruleHasId: !!props.rule?.id,
    savedWebhookSecretConfigured: savedWebhookSecretConfigured.value,
    conditionBranchReadOnlyReason: conditionBranchReadOnlyReason.value, // A6-3-2a #3: never save a non-round-trippable loaded branch
    conditionBranchKeyError: conditionBranchKeyError.value, // A6-3-2a #1: branch key safe/unique mirror
    parallelBranchReadOnlyReason: parallelBranchReadOnlyReason.value, // A6-3-4/W3-2a: never save a non-round-trippable loaded join
    parallelBranchKeyError: parallelBranchKeyError.value, // W3-2a: frontend mirror of backend branch bounds/keys
    parallelBranchActionError: parallelBranchActionError.value, // W3-2a: nested branch actions must be executable, not executor-failing shells
    conditionsComplete: draft.value.conditions.conditions.every(areConditionsComplete),
    firstIncompleteConditionAnchor: firstIncompleteConditionAnchor.value,
    // #4b: condition_branch rows must be complete like the rule-level rows.
    branchConditionsComplete: firstIncompleteBranchConditionAnchor.value === undefined,
    firstIncompleteBranchConditionAnchor: firstIncompleteBranchConditionAnchor.value,
    actions: saveBlockActionSnapshots.value,
    // #5742: client mirror of the backend select-option check on the approval-result writeback.
    startApprovalOutcomeValueBlocks: resultWritebackOutcomeBlocks.value,
  }).concat(branchNotificationSaveBlockReasons.value).concat(dateFieldSaveBlockReasons.value).concat(runIntegrationJobSaveBlockReasons.value).concat(callConnectionSaveBlockReasons.value).concat(transformRecordsSaveBlockReasons.value).concat(integrationRunFinishedBlockReason.value
    ? [{ key: 'integrationRunFinished', message: integrationRunFinishedBlockReason.value, anchor: '[data-field="integrationRunFinishedBlockReason"]' }]
    : [])
  if (!hasMergedDraft.value) return reasons
  mergeErrors.value.forEach((errors, index) => {
    for (const [field, message] of Object.entries(errors)) {
      if (!message) continue
      reasons.push({ key: `action-${index}-${field}`, message, anchor: `[data-action-index="${index}"] [data-field="${field}"]` })
    }
  })
  // Only the saved representation matters. Hidden per-row templates may refer to steps.
  if (!reasons.length) {
    const steps = buildPayload().actions ?? []
    const index = steps.findIndex(({ config }) => (config.mergeRows && Object.hasOwn(config, 'stepKey')) || usesStepOutput(config))
    if (index >= 0) reasons.push({
      key: 'mergeRowsStep', message: automationLabel('mergeRows.stepError', isZh.value), anchor: `[data-action-index="${index}"]`,
    })
  }
  return reasons
})

const canSave = computed(() => saveBlockReasons.value.length === 0)

// G-B2-22: click-to-scroll for a save-block reason. Scoped to this drawer's own body so it can
// never jump to a same-named element in some other open surface. A reason without an anchor (see
// automationSaveBlockReasons.ts) is a no-op here rather than a guess.
//
// G-B2-25 addendum: an action-scoped anchor (`[data-action-index="N"] ...`) can now live inside a
// COLLAPSED action card. The element is still in the DOM (el-collapse-item keeps content mounted),
// but scrollIntoView is a no-op on a display:none subtree — so a collapsed card would silently
// swallow the click. Expand that action first (never re-collapse it automatically afterward — see
// isActionExpanded/setActionExpanded) and scroll on the next tick once it has re-rendered.
function scrollToSaveBlockAnchor(anchor?: string): void {
  if (!anchor) return
  // 1b: every anchor lives in the Form layout — leave Flow mode first, then scroll once it has rendered.
  if (editorMode.value !== 'form') {
    editorMode.value = 'form'
    void nextTick().then(() => scrollToSaveBlockAnchor(anchor))
    return
  }
  const actionIndexMatch = anchor.match(/data-action-index="(\d+)"/)
  const action = actionIndexMatch ? draft.value.actions[Number(actionIndexMatch[1])] : undefined
  if (action && !isActionExpanded(action)) {
    setActionExpanded(action, true)
    void nextTick().then(() => {
      const target = editorBodyRef.value?.querySelector(anchor)
      if (target instanceof HTMLElement) target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
    return
  }
  const target = editorBodyRef.value?.querySelector(anchor)
  if (target instanceof HTMLElement) target.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function addCondition() {
  addConditionToGroup([])
}

function addConditionToGroup(path: ConditionPath) {
  const group = groupAtPath(path)
  if (!group) return
  group.conditions.push(createBlankCondition())
}

function addGroupToGroup(path: ConditionPath) {
  if (!canAddGroupToPath(path)) return
  const group = groupAtPath(path)
  if (!group) return
  group.conditions.push(createBlankConditionGroup())
}

function removeConditionNode(path: ConditionPath) {
  const parent = parentGroupForPath(path)
  if (!parent) return
  parent.group.conditions.splice(parent.index, 1)
}

// The type addAction() gives a new row (the Form author then changes it through the row's type select).
const NEW_ACTION_TYPE: AutomationActionType = 'update_record'

function addAction() {
  if (draft.value.actions.length >= 3 || hasBatchApproval.value) return
  // R-69 I6d fix round 2 (F2): run_integration_job is its rule's only action — nothing is added beside it.
  if (draftCarriesRunIntegrationJob.value) return
  draft.value.actions.push(createDraftAction(NEW_ACTION_TYPE))
}

/**
 * Integration assistant 1c: add a step of `type` from the Flow node library — exactly what a Form author does:
 * 「添加动作」 (addAction) and then pick `type` in the new row's select (v-model sets the type, @change runs
 * onDraftActionTypeChange; an el-select emits no change when the value is already selected). Locked entries
 * (the same lock the library shows) add nothing.
 */
function addActionFromLibrary(type: AutomationActionType): void {
  if (flowLibraryLockReasonFor(type) !== '') return
  const before = draft.value.actions.length
  addAction()
  if (draft.value.actions.length !== before + 1) return
  const action = draft.value.actions[before]
  if (action.type === type) return
  action.type = type
  onDraftActionTypeChange(action)
}

function parseUserIdsText(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return value
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * #5739 泛化 round-2: one editable row for a stored `fields` / `data` entry. The row SHOWS the value as
 * text (this editor has no typed value control), but remembers what was actually stored so an untouched
 * row saves back exactly that — see the FieldPair comment for why the stringification is lossy.
 */
function fieldPairFromStored(fieldId: string, value: unknown): FieldPair {
  const text = String(value ?? '')
  return { fieldId, value: text, rawFieldId: fieldId, rawText: text, rawValue: value }
}

/**
 * The value one row contributes to the saved config: the RAW loaded value while the row is UNTOUCHED
 * (same fieldId, same text as loaded), otherwise the text the author typed. Rows the author added have no
 * raw value and always save as text, exactly as before.
 */
function savedFieldPairValue(pair: Record<string, unknown>, fieldId: string): unknown {
  const rawText = typeof pair.rawText === 'string' ? pair.rawText : null
  const rawFieldId = typeof pair.rawFieldId === 'string' ? pair.rawFieldId : null
  if (rawText !== null && rawFieldId === fieldId && pair.value === rawText && pair.rawValue !== undefined) {
    return pair.rawValue
  }
  return pair.value ?? ''
}

function fieldPairsToRecord(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return {}
  const fields: Record<string, unknown> = {}
  for (const pair of value) {
    if (!isPlainRecord(pair)) continue
    const fieldId = typeof pair.fieldId === 'string' ? pair.fieldId.trim() : ''
    if (!fieldId) continue
    fields[fieldId] = savedFieldPairValue(pair, fieldId)
  }
  return fields
}

function groupTargets(plural: unknown, singular: unknown): string[] {
  return Array.from(new Set([...parseGroupDestinationIds(plural), ...parseGroupDestinationIds(singular)]))
}

function groupMessageText(template: unknown, alias: unknown): string {
  const text = typeof template === 'string' ? template : ''
  return !text.trim() && typeof alias === 'string' ? alias : text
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

function parseMemberGroupIdsText(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return value
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function parseEmailRecipientsText(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return Array.from(new Set(
    value
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  ))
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

function rememberPersonRecipientSuggestions(items: MetaSheetPermissionCandidate[]) {
  const next = { ...personRecipientDirectory.value }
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
  personRecipientDirectory.value = next
}

// 客户反馈 2026-10-21 item 1 follow-up (review round 1): every local user id — picked, typed or saved — gets the
// sender-side preflight (on pick, on blur of the 本地用户 ID box, on open). A known answer wins over the roster:
// 未找到该用户 / 已停用 / 未绑定钉钉 badges, and "linked" only when the sender would really reach the user.
// Until the answer arrives (or if the lookup fails) the roster's own flags are shown as before.
const PERSON_RECIPIENT_STATE_LABELS: Partial<Record<DingTalkPersonRecipientState, AutomationLabelKey>> = {
  missing: 'dingtalk.recipientMissing',
  inactive: 'dingtalk.recipientInactive',
  unlinked: 'dingtalk.recipientNotLinked',
  checking: 'dingtalk.recipientChecking',
  failed: 'dingtalk.recipientCheckFailed',
}

function selectedPersonRecipients(action: DraftAction) {
  return Array.from(new Set(parseUserIdsText(action.config.userIdsText))).map((id) => {
    const directoryEntry = personRecipientDirectory.value[personRecipientDirectoryKey('user', id)]
    const state = personRecipientStatus.stateOf(id)
    const stateLabelKey = PERSON_RECIPIENT_STATE_LABELS[state]
    const known = state === 'missing' || state === 'inactive' || state === 'unlinked' || state === 'ready'
    return {
      id,
      // Round 1b: a name only when the roster knows the user; otherwise the chip shows the id in its usual
      // place (the subtitle line) plus the status badge — never the bare id dressed up as a name.
      // Round 2: the roster labels an unnamed user with its id — that is not a name either.
      named: Boolean(directoryEntry?.label) && directoryEntry?.label !== id,
      // Round 1c: the sender sees this user (status: exists) but the member search found no such member —
      // a user with no multitable role. Say so; an unnamed chip alone would read like a mistyped id.
      outsideMemberList: !directoryEntry && notificationRecipientMisses.value[id] === true && (state === 'ready' || state === 'unlinked' || state === 'inactive'),
      label: directoryEntry?.label ?? id,
      subtitle: directoryEntry?.subtitle,
      dingtalkBound: directoryEntry?.dingtalkBound ?? null,
      dingtalkGrantEnabled: directoryEntry?.dingtalkGrantEnabled ?? null,
      dingtalkPersonDeliveryAvailable: known ? state === 'ready' : directoryEntry?.dingtalkPersonDeliveryAvailable ?? null,
      state,
      stateLabel: stateLabelKey ? automationLabel(stateLabelKey, isZh.value) : '',
    }
  })
}

// Round 1b: typed ids get their name from the roster and their link/active status from the preflight.
function onPersonRecipientIdsBlur(action: DraftAction) {
  const ids = parseUserIdsText(action.config.userIdsText)
  void personRecipientStatus.check(ids)
  void resolveNotificationRecipientIds(ids)
}

function selectedPersonRecipientCounts(action: DraftAction) {
  const recipients = selectedPersonRecipients(action)
  const counts = personRecipientStatus.counts(recipients.map((recipient) => recipient.id))
  // Not answered by the preflight (no client method / lookup failed): the roster's own flag, as before.
  counts.notLinked += recipients.filter((recipient) => recipient.state === 'unknown' && recipient.dingtalkPersonDeliveryAvailable === false).length
  return counts
}

// 客户反馈 2026-10-21 (a): visible BEFORE saving — selected users the sender will skip, as counts.
function selectedPersonNotLinkedSummary(action: DraftAction): string {
  return automationDingTalkSelectedNotLinkedSummary(selectedPersonRecipientCounts(action), isZh.value)
}

// Review round 1 F7: saving is never blocked, but a rule saved while recipients are still being checked or
// are known to be unreachable says so.
function personRecipientSaveNotice(): string {
  const total = { notLinked: 0, inactive: 0, notFound: 0, checking: 0, unchecked: 0 }
  for (const action of draft.value.actions) {
    if (action.type !== 'send_dingtalk_person_message') continue
    const counts = selectedPersonRecipientCounts(action)
    total.notLinked += counts.notLinked
    total.inactive += counts.inactive
    total.notFound += counts.notFound
    total.checking += counts.checking
    total.unchecked += counts.unchecked
  }
  return automationDingTalkSaveNotice(total, isZh.value)
}

function selectedPersonRecipientGroups(action: DraftAction) {
  return parseMemberGroupIdsText(action.config.memberGroupIdsText).map((id) => {
    const directoryEntry = personRecipientDirectory.value[personRecipientDirectoryKey('member-group', id)]
    return {
      id,
      label: directoryEntry?.label ?? id,
      subtitle: directoryEntry?.subtitle,
      dingtalkBound: directoryEntry?.dingtalkBound ?? null,
      dingtalkGrantEnabled: directoryEntry?.dingtalkGrantEnabled ?? null,
      dingtalkPersonDeliveryAvailable: directoryEntry?.dingtalkPersonDeliveryAvailable ?? null,
    }
  })
}

function availablePersonRecipientSuggestions(idx: number, action: DraftAction) {
  const selected = new Set(parseUserIdsText(action.config.userIdsText))
  const selectedGroups = new Set(parseMemberGroupIdsText(action.config.memberGroupIdsText))
  return (personRecipientSuggestions.value[idx] ?? []).filter((candidate) => {
    if (!isPersonRecipientCandidate(candidate)) return false
    if (candidate.subjectType === 'member-group') return !selectedGroups.has(candidate.subjectId)
    return !selected.has(candidate.subjectId)
  })
}

async function loadPersonRecipientSuggestions(idx: number, action: DraftAction) {
  const query = typeof action.config.userIdsSearch === 'string' ? action.config.userIdsSearch.trim() : ''
  if (!props.client || !query) {
    personRecipientSuggestions.value = { ...personRecipientSuggestions.value, [idx]: [] }
    personRecipientErrors.value = { ...personRecipientErrors.value, [idx]: '' }
    personRecipientLoading.value = { ...personRecipientLoading.value, [idx]: false }
    return
  }

  const requestId = ++personRecipientSuggestionLoadId
  personRecipientLoading.value = { ...personRecipientLoading.value, [idx]: true }
  personRecipientErrors.value = { ...personRecipientErrors.value, [idx]: '' }
  try {
    const response = await props.client.listFormShareCandidates(props.sheetId, {
      q: query,
      limit: 8,
    })
    if (requestId !== personRecipientSuggestionLoadId) return
    rememberPersonRecipientSuggestions(response.items)
    personRecipientSuggestions.value = { ...personRecipientSuggestions.value, [idx]: response.items }
  } catch (error) {
    if (requestId !== personRecipientSuggestionLoadId) return
    personRecipientSuggestions.value = { ...personRecipientSuggestions.value, [idx]: [] }
    personRecipientErrors.value = {
      ...personRecipientErrors.value,
      [idx]: error instanceof Error ? error.message : 'Failed to search users and member groups',
    }
  } finally {
    if (requestId === personRecipientSuggestionLoadId) {
      personRecipientLoading.value = { ...personRecipientLoading.value, [idx]: false }
    }
  }
}

function addPersonRecipient(action: DraftAction, candidate: MetaSheetPermissionCandidate, idx: number) {
  if (!isPersonRecipientCandidate(candidate)) return
  if (isInactivePersonRecipientCandidate(candidate)) return
  if (candidate.subjectType === 'member-group') {
    const ids = new Set(parseMemberGroupIdsText(action.config.memberGroupIdsText))
    ids.add(candidate.subjectId)
    action.config.memberGroupIdsText = Array.from(ids).join(', ')
  } else {
    const ids = new Set(parseUserIdsText(action.config.userIdsText))
    ids.add(candidate.subjectId)
    action.config.userIdsText = Array.from(ids).join(', ')
    void personRecipientStatus.check([candidate.subjectId])
  }
  action.config.userIdsSearch = ''
  rememberPersonRecipientSuggestions([candidate])
  personRecipientSuggestions.value = { ...personRecipientSuggestions.value, [idx]: [] }
  personRecipientErrors.value = { ...personRecipientErrors.value, [idx]: '' }
}

function removePersonRecipient(action: DraftAction, userId: string) {
  action.config.userIdsText = parseUserIdsText(action.config.userIdsText)
    .filter((id) => id !== userId)
    .join(', ')
}

// ---------------------------------------------------------------------------
// send_notification recipient picker. Works over any "holder" that carries the comma-joined
// user-id string — the top-level action config (`action.config.userId`) and branch-row drafts
// (`bAct.userId`) — so the top-level and nested notification actions share one implementation.
// Data source: the same form-share candidate endpoint the DingTalk person picker uses, filtered
// to users; the backend save gate validates against exactly that roster.
// ---------------------------------------------------------------------------
type NotificationRecipientHolder = { userId?: string }

function notificationPickerKey(action: DraftAction, ...parts: Array<string | number>): string {
  return [action.draftId, ...parts].join(':')
}

function notificationRecipientSearchActive(key: string): boolean {
  return (notificationRecipientSearch.value[key] ?? '').trim().length > 0
}

function selectedNotificationRecipients(holder: NotificationRecipientHolder) {
  return Array.from(new Set(parseUserIdsText(holder.userId))).map((id) => {
    const directoryEntry = personRecipientDirectory.value[personRecipientDirectoryKey('user', id)]
    return {
      id,
      label: directoryEntry?.label ?? id,
      subtitle: directoryEntry?.subtitle,
      unresolved: !directoryEntry && notificationRecipientMisses.value[id] === true,
    }
  })
}

function availableNotificationRecipientSuggestions(key: string, holder: NotificationRecipientHolder) {
  const selected = new Set(parseUserIdsText(holder.userId))
  return (notificationRecipientSuggestions.value[key] ?? []).filter(
    (candidate) => candidate.subjectType === 'user' && !selected.has(candidate.subjectId),
  )
}

async function loadNotificationRecipientSuggestions(key: string) {
  const query = (notificationRecipientSearch.value[key] ?? '').trim()
  if (!props.client || !query) {
    notificationRecipientSuggestions.value = { ...notificationRecipientSuggestions.value, [key]: [] }
    notificationRecipientErrors.value = { ...notificationRecipientErrors.value, [key]: '' }
    notificationRecipientLoading.value = { ...notificationRecipientLoading.value, [key]: false }
    return
  }

  const requestId = ++notificationRecipientSuggestionLoadId
  notificationRecipientLoading.value = { ...notificationRecipientLoading.value, [key]: true }
  notificationRecipientErrors.value = { ...notificationRecipientErrors.value, [key]: '' }
  try {
    const response = await props.client.listFormShareCandidates(props.sheetId, { q: query, limit: 8 })
    if (requestId !== notificationRecipientSuggestionLoadId) return
    const users = response.items.filter((candidate) => candidate.subjectType === 'user')
    rememberPersonRecipientSuggestions(users)
    notificationRecipientSuggestions.value = { ...notificationRecipientSuggestions.value, [key]: users }
  } catch (error) {
    if (requestId !== notificationRecipientSuggestionLoadId) return
    notificationRecipientSuggestions.value = { ...notificationRecipientSuggestions.value, [key]: [] }
    notificationRecipientErrors.value = {
      ...notificationRecipientErrors.value,
      [key]: error instanceof Error ? error.message : 'Failed to search users',
    }
  } finally {
    if (requestId === notificationRecipientSuggestionLoadId) {
      notificationRecipientLoading.value = { ...notificationRecipientLoading.value, [key]: false }
    }
  }
}

function addNotificationRecipient(key: string, holder: NotificationRecipientHolder, candidate: MetaSheetPermissionCandidate) {
  if (candidate.subjectType !== 'user') return
  if (isInactivePersonRecipientCandidate(candidate)) return
  const ids = new Set(parseUserIdsText(holder.userId))
  ids.add(candidate.subjectId)
  holder.userId = Array.from(ids).join(', ')
  rememberPersonRecipientSuggestions([candidate])
  if (notificationRecipientMisses.value[candidate.subjectId]) {
    const rest = { ...notificationRecipientMisses.value }
    delete rest[candidate.subjectId]
    notificationRecipientMisses.value = rest
  }
  notificationRecipientSearch.value = { ...notificationRecipientSearch.value, [key]: '' }
  notificationRecipientSuggestions.value = { ...notificationRecipientSuggestions.value, [key]: [] }
  notificationRecipientErrors.value = { ...notificationRecipientErrors.value, [key]: '' }
}

function removeNotificationRecipient(holder: NotificationRecipientHolder, userId: string) {
  holder.userId = parseUserIdsText(holder.userId)
    .filter((id) => id !== userId)
    .join(', ')
}

function collectDraftPersonRecipientIds(): string[] {
  const ids: string[] = []
  for (const action of draft.value.actions) {
    if (action.type === 'send_dingtalk_person_message') ids.push(...parseUserIdsText(action.config.userIdsText))
  }
  return Array.from(new Set(ids))
}

function collectDraftNotificationRecipientIds(): string[] {
  const ids: string[] = []
  for (const action of draft.value.actions) {
    if (action.type === 'send_notification') ids.push(...parseUserIdsText(action.config.userId))
    const branchGroups: Array<{ actions: BranchActionDraft[] } | null | undefined> = [
      ...(Array.isArray(action.config.branches) ? action.config.branches : []),
      action.config.defaultBranch,
      ...(Array.isArray(action.config.parallelBranches) ? action.config.parallelBranches : []),
    ]
    for (const group of branchGroups) {
      if (!group || !Array.isArray(group.actions)) continue
      for (const branchAction of group.actions) {
        if (branchAction.type === 'send_notification') ids.push(...parseUserIdsText(branchAction.userId))
      }
    }
  }
  return Array.from(new Set(ids))
}

// Look each id up by exact match (the candidate search matches on id/email/name substrings, so
// q=id with the max page size finds the id itself when it is a roster member). Found → directory
// entry (name + email chip); not found → miss (raw chip + "unmatched" badge); lookup error → left
// undecided so the chip stays a plain raw id. Never retried within one open of the dialog.
async function resolveNotificationRecipientIds(ids: string[]) {
  const client = props.client
  if (!client) return
  const now = Date.now()
  const pending = Array.from(new Set(ids)).filter((id) =>
    !personRecipientDirectory.value[personRecipientDirectoryKey('user', id)]
    && notificationRecipientMisses.value[id] === undefined
    && !notificationRecipientResolveInFlight.has(id)
    && !(now - (notificationRecipientLookupFailedAt.get(id) ?? -Infinity) < RECIPIENT_NAME_LOOKUP_RETRY_AFTER_MS),
  )
  for (const id of pending) notificationRecipientResolveInFlight.add(id)
  // Round 1b (F10): at most RECIPIENT_NAME_LOOKUP_CONCURRENCY lookups in flight; a failed one waits before a retry.
  await forEachWithConcurrency(pending, RECIPIENT_NAME_LOOKUP_CONCURRENCY, async (id) => {
    try {
      const response = await client.listFormShareCandidates(props.sheetId, { q: id, limit: 50 })
      const matches = response.items.filter((item) => item.subjectType === 'user' && item.subjectId === id)
      if (matches.length) {
        rememberPersonRecipientSuggestions(matches)
      } else {
        notificationRecipientMisses.value = { ...notificationRecipientMisses.value, [id]: true }
      }
      notificationRecipientLookupFailedAt.delete(id)
    } catch {
      // Lookup unavailable (no search permission, projection sheet, network): keep the raw id chip.
      notificationRecipientLookupFailedAt.set(id, Date.now())
    } finally {
      notificationRecipientResolveInFlight.delete(id)
    }
  })
}

function groupDestinationScope(destination?: DingTalkGroupDestination): 'private' | 'sheet' | 'org' {
  if (!destination) return 'private'
  if (destination.scope === 'org' || destination.orgId) return 'org'
  if (destination.scope === 'sheet' || destination.sheetId) return 'sheet'
  return 'private'
}

function groupDestinationScopeLabel(destination?: DingTalkGroupDestination): string {
  const scope = groupDestinationScope(destination)
  return automationDingTalkDestinationScopeLabel(scope, isZh.value)
}

function groupDestinationSubtitle(destination?: DingTalkGroupDestination): string | undefined {
  const scope = groupDestinationScope(destination)
  return automationDingTalkDestinationSubtitle(scope, scope === 'org' ? destination?.orgId ?? '' : destination?.sheetId ?? '', isZh.value)
}

function selectedGroupDestinations(action: DraftAction) {
  return parseGroupDestinationIds(action.config.destinationIds ?? action.config.destinationId).map((id) => {
    const destination = dingTalkDestinations.value.find((item) => item.id === id)
    return {
      id,
      label: destination?.name ?? id,
      subtitle: groupDestinationSubtitle(destination),
    }
  })
}

function selectedGroupDestinationFields(action: DraftAction) {
  return parseRecipientFieldPathsText(action.config.destinationFieldPath)
    .map((path) => ({
      id: path,
      label: recipientFieldSummaryLabel(path),
    }))
    .filter((item) => item.label)
}

function availableGroupDestinations(action: DraftAction) {
  const selected = new Set(parseGroupDestinationIds(action.config.destinationIds ?? action.config.destinationId))
  return dingTalkDestinations.value.filter((destination) => !selected.has(destination.id))
}

function appendGroupDestination(action: DraftAction, selected: string) {
  const destinationId = selected.trim()
  if (!destinationId) return
  const destinationIds = parseGroupDestinationIds(action.config.destinationIds ?? action.config.destinationId)
  destinationIds.push(destinationId)
  action.config.destinationIds = Array.from(new Set(destinationIds))
  action.config.destinationId = action.config.destinationIds[0] || ''
  action.config.destinationPickerId = ''
}

function removeGroupDestination(action: DraftAction, destinationId: string) {
  action.config.destinationIds = parseGroupDestinationIds(action.config.destinationIds ?? action.config.destinationId)
    .filter((id) => id !== destinationId)
  action.config.destinationId = action.config.destinationIds[0] || ''
}

function dingTalkGroupSummary(action: DraftAction) {
  const selected = selectedGroupDestinations(action)
  if (!selected.length) return automationLabel('dingtalk.noGroupsSelected', isZh.value)
  return selected.map((item) => item.label).join(', ')
}

function groupDestinationFieldPathWarnings(value: unknown) {
  return listDingTalkGroupDestinationFieldPathWarnings(value, props.fields, isZh.value)
}

function groupDestinationFieldPathSummary(value: unknown) {
  const labels = parseRecipientFieldPathsText(value)
    .map((path) => recipientFieldSummaryLabel(path))
    .filter(Boolean)
  if (!labels.length) return automationLabel('dingtalk.noDynamicGroupField', isZh.value)
  return labels.join(', ')
}

function appendGroupDestinationFieldPath(action: DraftAction, selected: string) {
  const fieldId = selected.trim()
  if (!fieldId) return
  const paths = parseRecipientFieldPathsText(action.config.destinationFieldPath)
  paths.push(fieldId)
  action.config.destinationFieldPath = Array.from(new Set(paths))
    .map((path) => `record.${path}`)
    .join(', ')
}

function removeGroupDestinationFieldPath(action: DraftAction, path: string) {
  action.config.destinationFieldPath = parseRecipientFieldPathsText(action.config.destinationFieldPath)
    .filter((entry) => entry !== path)
    .map((entry) => `record.${entry}`)
    .join(', ')
}

function removePersonRecipientGroup(action: DraftAction, groupId: string) {
  action.config.memberGroupIdsText = parseMemberGroupIdsText(action.config.memberGroupIdsText)
    .filter((id) => id !== groupId)
    .join(', ')
}

function viewSummaryName(viewId: unknown, fallback: string) {
  const id = typeof viewId === 'string' ? viewId.trim() : ''
  if (!id) return fallback
  return (props.views ?? []).find((view) => view.id === id)?.name ?? id
}

function templatePreviewText(value: unknown, fallback: string) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function renderedTemplateExample(value: unknown, fallback: string) {
  if (typeof value !== 'string' || !value.trim()) return fallback
  const rendered = renderDingTalkTemplateExample(value, isZh.value).trim()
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

function publicFormAccessState(value: unknown) {
  return getDingTalkPublicFormLinkAccessState(value, formViews.value, { isZh: isZh.value })
}

function isDingTalkActionType(value: unknown): boolean {
  return value === 'send_dingtalk_group_message' || value === 'send_dingtalk_person_message'
}

function ruleHasDingTalkActions(rule: AutomationRule | undefined): boolean {
  if (!rule) return false
  return isDingTalkActionType(rule.actionType)
    || (rule.actions ?? []).some((action) => isDingTalkActionType(action.type))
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

function personRecipientSummary(action: DraftAction) {
  const selectedUsers = selectedPersonRecipients(action).map((item) => item.label)
  const selectedGroups = selectedPersonRecipientGroups(action).map((item) => item.label)
  const parts = [
    selectedUsers.length ? `${isZh.value ? '用户' : 'Users'}: ${selectedUsers.join(', ')}` : '',
    selectedGroups.length ? `${isZh.value ? '成员组' : 'Groups'}: ${selectedGroups.join(', ')}` : '',
  ].filter(Boolean)
  if (!parts.length) return automationLabel('dingtalk.noRecipientsSelected', isZh.value)
  return parts.join(' | ')
}

function parseRecipientFieldPathsText(value: unknown): string[] {
  if (typeof value !== 'string') return []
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

function selectedRecipientFields(action: DraftAction) {
  return parseRecipientFieldPathsText(action.config.recipientFieldPath)
    .map((path) => ({
      id: path,
      label: recipientFieldSummaryLabel(path),
    }))
    .filter((item) => item.label)
}

function selectedMemberGroupRecipientFields(action: DraftAction) {
  return parseRecipientFieldPathsText(action.config.memberGroupRecipientFieldPath)
    .map((path) => ({
      id: path,
      label: recipientFieldSummaryLabel(path),
    }))
    .filter((item) => item.label)
}

function recipientFieldPathWarnings(value: unknown) {
  return listDingTalkPersonRecipientFieldPathWarnings(value, props.fields, isZh.value)
}

function memberGroupRecipientFieldPathWarnings(value: unknown) {
  return listDingTalkPersonMemberGroupRecipientFieldPathWarnings(value, props.fields, isZh.value)
}

function recipientFieldPathSummary(value: unknown) {
  const labels = parseRecipientFieldPathsText(value)
    .map((path) => recipientFieldSummaryLabel(path))
    .filter(Boolean)
  if (!labels.length) return automationLabel('dingtalk.noDynamicRecipientField', isZh.value)
  return labels.join(', ')
}

function memberGroupRecipientFieldPathSummary(value: unknown) {
  const labels = parseRecipientFieldPathsText(value)
    .map((path) => recipientFieldSummaryLabel(path))
    .filter(Boolean)
  if (!labels.length) return automationLabel('dingtalk.noDynamicMemberGroupField', isZh.value)
  return labels.join(', ')
}

function appendRecipientFieldPath(action: DraftAction, selected: string) {
  const fieldId = selected.trim()
  if (!fieldId) return
  const paths = parseRecipientFieldPathsText(action.config.recipientFieldPath)
  paths.push(fieldId)
  action.config.recipientFieldPath = Array.from(new Set(paths))
    .map((path) => `record.${path}`)
    .join(', ')
}

function removeRecipientFieldPath(action: DraftAction, path: string) {
  action.config.recipientFieldPath = parseRecipientFieldPathsText(action.config.recipientFieldPath)
    .filter((entry) => entry !== path)
    .map((entry) => `record.${entry}`)
    .join(', ')
}

function appendMemberGroupRecipientFieldPath(action: DraftAction, selected: string) {
  const fieldId = selected.trim()
  if (!fieldId) return
  const paths = parseRecipientFieldPathsText(action.config.memberGroupRecipientFieldPath)
  paths.push(fieldId)
  action.config.memberGroupRecipientFieldPath = Array.from(new Set(paths))
    .map((path) => `record.${path}`)
    .join(', ')
}

function removeMemberGroupRecipientFieldPath(action: DraftAction, path: string) {
  action.config.memberGroupRecipientFieldPath = parseRecipientFieldPathsText(action.config.memberGroupRecipientFieldPath)
    .filter((entry) => entry !== path)
    .map((entry) => `record.${entry}`)
    .join(', ')
}

function templateSyntaxWarnings(value: unknown) {
  return typeof value === 'string' ? listDingTalkTemplateSyntaxWarnings(value, isZh.value) : []
}

onBeforeUnmount(() => {
  if (copiedPreviewResetTimer) window.clearTimeout(copiedPreviewResetTimer)
})

function applyGroupPreset(action: DraftAction, preset: DingTalkNotificationPreset) {
  action.config = {
    ...action.config,
    ...applyDingTalkNotificationPreset(
      {
        titleTemplate: typeof action.config.titleTemplate === 'string' ? action.config.titleTemplate : '',
        bodyTemplate: typeof action.config.bodyTemplate === 'string' ? action.config.bodyTemplate : '',
        publicFormViewId: typeof action.config.publicFormViewId === 'string' ? action.config.publicFormViewId : '',
        internalViewId: typeof action.config.internalViewId === 'string' ? action.config.internalViewId : '',
      },
      preset,
      props.views ?? [],
      isZh.value,
    ),
  }
}

function applyPersonPreset(action: DraftAction, preset: DingTalkNotificationPreset) {
  action.config = {
    ...action.config,
    ...applyDingTalkNotificationPreset(
      {
        titleTemplate: typeof action.config.titleTemplate === 'string' ? action.config.titleTemplate : '',
        bodyTemplate: typeof action.config.bodyTemplate === 'string' ? action.config.bodyTemplate : '',
        publicFormViewId: typeof action.config.publicFormViewId === 'string' ? action.config.publicFormViewId : '',
        internalViewId: typeof action.config.internalViewId === 'string' ? action.config.internalViewId : '',
      },
      preset,
      props.views ?? [],
      isZh.value,
    ),
  }
}

function appendGroupTemplateToken(
  action: DraftAction,
  field: 'titleTemplate' | 'bodyTemplate',
  token: string,
  multiline = false,
) {
  const current = typeof action.config[field] === 'string' ? action.config[field] : ''
  action.config[field] = appendTemplateToken(current, token, multiline)
}

function appendPersonTemplateToken(
  action: DraftAction,
  field: 'titleTemplate' | 'bodyTemplate',
  token: string,
  multiline = false,
) {
  const current = typeof action.config[field] === 'string' ? action.config[field] : ''
  action.config[field] = appendTemplateToken(current, token, multiline)
}

function defaultConfigForActionType(type: AutomationActionType): DraftActionConfig {
  switch (type) {
    case 'condition_branch':
      return { branches: [createEmptyBranchDraft(1)], defaultBranch: null, branchUnsupportedReason: null, branchOriginal: null }
    case 'parallel_branch':
      return { parallelBranches: [createEmptyParallelBranchDraft(1)], parallelBranchUnsupportedReason: null, parallelBranchOriginal: null }
    case 'update_record':
      return { fieldUpdates: [] }
    case 'create_record':
      return { fieldValues: [] }
    case 'send_webhook':
      return { method: 'POST' }
    case 'send_notification':
      return { userId: '', message: '' }
    case 'send_email':
      return { recipientsText: '', subjectTemplate: '', bodyTemplate: '' }
    case 'send_dingtalk_group_message':
      return {
        destinationId: '',
        destinationIds: [],
        destinationPickerId: '',
        destinationFieldPath: '',
        titleTemplate: '',
        bodyTemplate: '',
        publicFormViewId: '',
        internalViewId: '',
      }
    case 'send_dingtalk_person_message':
      return {
        userIdsText: '',
        memberGroupIdsText: '',
        userIdsSearch: '',
        recipientFieldPath: '',
        memberGroupRecipientFieldPath: '',
        titleTemplate: '',
        bodyTemplate: '',
        publicFormViewId: '',
        internalViewId: '',
      }
    case 'delete_record':
      return {}
    case 'lock_record':
      return { locked: true }
    case 'wait_for_callback':
      return {} // A6-2: zero-param suspend point (no webhook-URL/timer/manual-task fields)
    case 'write_approval_form_values':
      return {
        ...emptyFwbDraftConfig(),
        // Bind the currently known active version if the trigger template already loaded.
        sourceTemplateVersionId: fwbActiveVersionId.value,
      }
    case 'run_integration_job':
      return { ...defaultRunIntegrationJobDraft() }
    case 'call_connection':
      return { ...defaultCallConnectionDraft() }
    case 'transform_records':
      return { ...defaultTransformRecordsDraft() }
    default:
      return {}
  }
}

function onDraftActionTypeChange(action: DraftAction) {
  advanceFwbConfirmationGeneration(action.draftId)
  action.config = defaultConfigForActionType(action.type)
  action.mergeRows = undefined
  action.mergeApproval = undefined
  action.persisted = false
  // #5739 泛化: the raw-config snapshot belongs to the type it was LOADED as. Switching the type must drop
  // it, or buildPayload's preserve-unmodelled-keys spread would carry the old type's keys (an update_record
  // cross-base triple, a webhook secret, …) into a config of a completely different action type.
  action.originalConfig = null
  // G-B2-25: a type change clears any manual collapse override so isActionExpanded() falls back
  // to its persisted-based default — which just went false, so the card re-expands to show the
  // (now empty) config for the newly-picked type instead of staying collapsed on stale text.
  clearActionExpandOverride(action.draftId)
  if (action.type === 'delete_record') {
    setDeleteRecordAcknowledged(action, false)
  } else if (deleteRecordAcknowledgements.value[action.draftId] !== undefined) {
    const next = { ...deleteRecordAcknowledgements.value }
    delete next[action.draftId]
    deleteRecordAcknowledgements.value = next
  }
  if (JOB_MODE_REQUIRING_ACTION_TYPES.includes(action.type)) draft.value.executionMode = 'workflow_job_v1'
}

function removeAction(idx: number) {
  const [removed] = draft.value.actions.splice(idx, 1)
  if (removed?.draftId) advanceFwbConfirmationGeneration(removed.draftId)
  if (removed?.draftId) clearActionExpandOverride(removed.draftId)
  if (removed?.draftId && deleteRecordAcknowledgements.value[removed.draftId] !== undefined) {
    const next = { ...deleteRecordAcknowledgements.value }
    delete next[removed.draftId]
    deleteRecordAcknowledgements.value = next
  }
}

function moveAction(idx: number, dir: number) {
  const target = idx + dir
  if (target < 0 || target >= draft.value.actions.length) return
  const arr = draft.value.actions
  ;[arr[idx], arr[target]] = [arr[target], arr[idx]]
}

function addFieldUpdate(action: DraftAction) {
  if (!Array.isArray(action.config.fieldUpdates)) action.config.fieldUpdates = []
  ;(action.config.fieldUpdates as FieldPair[]).push({ fieldId: '', value: '' })
}

function removeFieldUpdate(action: DraftAction, idx: number) {
  ;(action.config.fieldUpdates as FieldPair[]).splice(idx, 1)
}

// #5739 泛化 (was cloneStartApprovalOriginal, start_approval only): deep-clone an action config as LOADED so
// the save-time rebuild can spread it back without aliasing — later draft edits must not mutate the snapshot,
// and two saves in a row must produce two independent objects. No key filtering happens here: the UI-only
// draft keys a legacy rule may carry are removed at SAVE time by that type's ACTION_OWNED_CONFIG_KEYS entry,
// which is the single place the owned/unowned split is declared.
// (A function DECLARATION, not a const: it runs from the `rule` watcher's immediate pass, which fires before
// later top-level consts in <script setup> are initialized.)
function cloneRawActionConfig(config: unknown): Record<string, unknown> {
  if (!isPlainRecord(config)) return {}
  const clone: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    clone[key] = value === null || typeof value !== 'object' ? value : JSON.parse(JSON.stringify(value))
  }
  return clone
}

// #5742: read the persisted `resultWriteback.outcomeValues` into the editable draft object. Only the four
// known outcomes with non-empty string values are taken — an unknown key would be rejected by the backend
// validator anyway, so carrying it into the picker model would build an unsaveable draft. (A function
// DECLARATION, like cloneStartApprovalOriginal above: this runs from the `rule` watcher's immediate pass,
// before later top-level consts in <script setup> are initialized.)
function readResultWritebackOutcomeValues(raw: unknown): Record<string, string> {
  const source = isPlainRecord(raw) ? raw : {}
  const values: Record<string, string> = {}
  for (const outcome of AUTOMATION_RESULT_WRITEBACK_OUTCOMES) {
    const value = source[outcome]
    // TRIMMED on the way in, exactly as the save trims on the way out and as the backend resolver trims
    // before writing/validating — one canonical form for the draft, the picker options, the blocker and the
    // payload, so a stored ' 已通过 ' does not render an unmatched el-select modelValue.
    if (typeof value === 'string' && value.trim()) values[outcome] = value.trim()
  }
  return values
}

// start_approval: formDataMapping rows reuse the FieldPair shape (fieldId = the approval-form field key,
// value = the source record field id). buildActionPayload assembles them into the {key: value} object the
// backend's validateStartApprovalConfig requires.
function addApprovalMapping(action: DraftAction) {
  if (!Array.isArray(action.config.formDataMappingPairs)) action.config.formDataMappingPairs = []
  ;(action.config.formDataMappingPairs as FieldPair[]).push({ fieldId: '', value: '' })
}

function removeApprovalMapping(action: DraftAction, idx: number) {
  ;(action.config.formDataMappingPairs as FieldPair[]).splice(idx, 1)
}

// W7 result-writeback picker options. Type compatibility is a HINT, never a GATE: the option set is the
// type-compatible source fields PLUS the currently-configured field id, which is ALWAYS present (and thus
// selectable + selected) even when it has been deleted, retyped, or is otherwise absent from `fields`.
// Preserving the current value is what makes the omit-when-empty save rule safe — an empty picker then means
// "the author cleared it," never "a configured value couldn't be displayed" (design-lock §3 P2 / §4). The
// backend's assertResultWritebackFields remains the authority; the marker is a visible hint, not a rejection.
type ResultWritebackFieldKind = 'status' | 'approver' | 'completedAt'
const RESULT_WRITEBACK_COMPAT: Record<ResultWritebackFieldKind, readonly string[]> = {
  status: ['string', 'longText', 'select'],
  approver: ['string', 'longText'],
  completedAt: ['string', 'longText', 'dateTime'],
}

function resultWritebackFieldOptions(
  kind: ResultWritebackFieldKind,
  currentValue: unknown,
): Array<{ id: string; label: string; marked: boolean }> {
  const compat = RESULT_WRITEBACK_COMPAT[kind]
  const options = props.fields
    .filter((field) => compat.includes(field.type))
    .map((field) => ({ id: field.id, label: field.name, marked: false }))
  const current = typeof currentValue === 'string' ? currentValue.trim() : ''
  if (current && !options.some((option) => option.id === current)) {
    // P2 must-fix: the stale/incompatible/missing configured value is appended as a marked option so the
    // <select> never silently renders empty and an unedited save carries it back verbatim for the backend.
    const existing = props.fields.find((field) => field.id === current)
    const marker = existing
      ? automationLabel('resultWriteback.markIncompatible', isZh.value)
      : automationLabel('resultWriteback.markUnknown', isZh.value)
    const baseName = existing ? existing.name : current
    const label = isZh.value ? `${baseName}（${marker}）` : `${baseName} (${marker})`
    options.push({ id: current, label, marked: true })
  }
  return options
}

// ── #5742 审批结果 → 写入值 ────────────────────────────────────────────────────────────────────────
// The optional declared outcome → written-value mapping (`resultWriteback.outcomeValues`). Same posture as
// the pickers above: the editor AUTHORS it, the backend validator is the authority. An empty row means the
// RAW outcome literal is written, which is exactly what every rule saved before #5742 already does.
type ResultWritebackOutcomeOption = { value: string; label: string; marked: boolean }

function resultWritebackStatusFieldId(action: DraftAction): string {
  return typeof action.config.resultWritebackStatusField === 'string'
    ? action.config.resultWritebackStatusField.trim()
    : ''
}

function resultWritebackStatusFieldSelected(action: DraftAction): boolean {
  return resultWritebackStatusFieldId(action).length > 0
}

// Is ANY of the three writeback pickers filled? (Same condition as the save-time `hasMappedWritebackField`:
// with none of them set the whole resultWriteback object is dropped, so nothing below it applies either.)
function resultWritebackAnyFieldSelected(action: DraftAction): boolean {
  return (['resultWritebackStatusField', 'resultWritebackApproverField', 'resultWritebackCompletedAtField'] as const)
    .some((key) => typeof action.config[key] === 'string' && (action.config[key] as string).trim().length > 0)
}

// T3-5 cross-base target. The editor does not MODEL the triple, so it is read off the preserved original
// config (#5724) — the same place an unedited load→save carries it from.
const RESULT_WRITEBACK_TARGET_KEYS = ['targetBaseId', 'targetSheetId', 'targetRecordId'] as const

function resultWritebackIsCrossBase(action: DraftAction): boolean {
  const original = isPlainRecord(action.originalConfig) ? action.originalConfig : {}
  const writeback = isPlainRecord(original.resultWriteback) ? original.resultWriteback : {}
  return RESULT_WRITEBACK_TARGET_KEYS.some((key) => {
    const value = writeback[key]
    return typeof value === 'string' && value.trim().length > 0
  })
}

function resultWritebackStatusField(action: DraftAction): AutomationRuleEditorField | undefined {
  const id = resultWritebackStatusFieldId(action)
  return id ? props.fields.find((field) => field.id === id) : undefined
}

function resultWritebackStatusIsSelect(action: DraftAction): boolean {
  return resultWritebackStatusField(action)?.type === 'select'
}

// The declared option set of the chosen select status field. Read from `options` (the shape this editor's
// `fields` prop uses) with a `property.options` fallback (the raw field-property shape). An UNKNOWN option
// set (neither present) returns [] — callers treat that as "cannot judge", never as "no options".
function resultWritebackStatusOptions(action: DraftAction): ResultWritebackOutcomeOption[] {
  const field = resultWritebackStatusField(action)
  if (!field || field.type !== 'select') return []
  const property = field.property as { options?: unknown } | undefined
  const raw = Array.isArray(field.options)
    ? (field.options as unknown[])
    : Array.isArray(property?.options)
      ? (property?.options as unknown[])
      : []
  const options: ResultWritebackOutcomeOption[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) continue
    const value = item.value
    if (typeof value !== 'string' && typeof value !== 'number') continue
    const text = String(value)
    if (!text) continue
    const label = typeof item.label === 'string' && item.label ? item.label : text
    options.push({ value: text, label, marked: false })
  }
  return options
}

function resultWritebackOutcomeOptions(action: DraftAction, outcome: string): ResultWritebackOutcomeOption[] {
  const options = resultWritebackStatusOptions(action)
  const current = resultWritebackOutcomeValue(action, outcome).trim()
  if (current && !options.some((option) => option.value === current)) {
    // Same P2 rule as resultWritebackFieldOptions: a configured value that is not (or no longer) an option
    // is appended as a MARKED option so the picker never renders empty and an unedited save carries it back.
    // NOTE the marker key: this entry is a written VALUE, so it uses 'markUnknownOption' ("not an option"),
    // NOT the field pickers' 'markUnknown' ("unknown field") — that one would mislabel a value as a field.
    const marker = automationLabel('resultWriteback.markUnknownOption', isZh.value)
    options.push({
      value: current,
      label: isZh.value ? `${current}（${marker}）` : `${current} (${marker})`,
      marked: true,
    })
  }
  return options
}

function resultWritebackOutcomeRows(action: DraftAction): AutomationResultWritebackOutcome[] {
  return action.config.resultWritebackOnNonApproved === true
    ? [...AUTOMATION_RESULT_WRITEBACK_OUTCOMES]
    : ['approved']
}

function resultWritebackRawOutcomeLabel(outcome: string): string {
  return `${automationLabel('resultWriteback.rawValuePrefix', isZh.value)} ${outcome}`
}

function resultWritebackOutcomeValue(action: DraftAction, outcome: string): string {
  const values = action.config.resultWritebackOutcomeValues
  const value = isPlainRecord(values) ? values[outcome] : undefined
  return typeof value === 'string' ? value : ''
}

function setResultWritebackOutcomeValue(action: DraftAction, outcome: string, raw: unknown): void {
  const next: Record<string, string> = { ...(action.config.resultWritebackOutcomeValues ?? {}) }
  const value = typeof raw === 'string' ? raw : ''
  // Empty ⇒ REMOVE the entry (the row then means "write the raw outcome"), never persist an empty string —
  // the backend rejects one and the resolver would fall back to the raw outcome anyway.
  if (value.trim()) next[outcome] = value
  else delete next[outcome]
  action.config.resultWritebackOutcomeValues = next
}

function setResultWritebackOnNonApproved(action: DraftAction, value: boolean): void {
  action.config.resultWritebackOnNonApproved = value
}

/**
 * Client mirror of the backend select-option check (resultWritebackFieldTypeError): if the status field is a
 * select and the value that WOULD be written for an outcome is not one of its options, the save is blocked
 * with an actionable message instead of a server 400.
 *
 * Scope, stated plainly: only 'approved' (always) and 'rejected' (when 非通过结果也写回 is on) — the pair the
 * backend checks at SAVE time (on createRule; updateRule does not run that gate at all, so on the edit path
 * this blocker is a HINT that is strictly stronger than the server). 'revoked'/'cancelled' are authored here
 * but only enforced at fire time. Two more cases are deliberately NOT blocked, because the server accepts
 * them and a blocker the server disagrees with is an unfixable dead end:
 *   - a select whose option set this editor does not know (no `options` on the field);
 *   - a T3-5 CROSS-BASE writeback — its status field lives in the TARGET sheet, not in `props.fields`, and
 *     the backend gate skips it for exactly that reason (assertResultWritebackFieldsAtSave →
 *     `if (isCrossBaseWriteback(writeback)) continue`), deferring to the runtime cross-base check.
 */
const resultWritebackOutcomeBlocks = computed<StartApprovalOutcomeValueBlock[]>(() => {
  const blocks: StartApprovalOutcomeValueBlock[] = []
  for (const [index, action] of draft.value.actions.entries()) {
    if (action.type !== 'start_approval' || action.mergeApproval) continue
    if (resultWritebackIsCrossBase(action)) continue
    const field = resultWritebackStatusField(action)
    if (!field || field.type !== 'select') continue
    const optionValues = resultWritebackStatusOptions(action).map((option) => option.value)
    if (optionValues.length === 0) continue
    const outcomes: AutomationResultWritebackOutcome[] = action.config.resultWritebackOnNonApproved === true
      ? ['approved', 'rejected']
      : ['approved']
    for (const outcome of outcomes) {
      const value = resultWritebackOutcomeValue(action, outcome).trim() || outcome
      if (optionValues.includes(value)) continue
      blocks.push({
        actionIndex: index,
        outcome,
        message: automationResultWritebackOptionMissingMessage(
          { fieldName: field.name, value, outcome },
          isZh.value,
        ),
      })
    }
  }
  return blocks
})

function addCreateFieldValue(action: DraftAction) {
  if (!Array.isArray(action.config.fieldValues)) action.config.fieldValues = []
  ;(action.config.fieldValues as FieldPair[]).push({ fieldId: '', value: '' })
}

function removeCreateFieldValue(action: DraftAction, idx: number) {
  ;(action.config.fieldValues as FieldPair[]).splice(idx, 1)
}

// #5739 泛化 — the ONE place that declares, per action type, which config keys this editor OWNS.
//
// "Owns" = buildPayload re-derives the key from the draft below. Everything else in the loaded config is
// the backend's/another client's business and must pass through untouched: the cross-base triples
// (targetBaseId/targetSheetId/targetRecordId on update_record/delete_record/lock_record, targetBaseId on
// create_record), send_webhook headers/body/secret, wait_for_callback `reason`, customer extension keys,
// and every key a newer backend adds before this editor learns to model it.
//
// Save-time semantics (buildActionConfigFromOriginal):
//   1. start from a deep clone of the RAW loaded config (DraftAction.originalConfig);
//   2. DELETE every owned key — so a key the UI cleared can never be resurrected from the original;
//   3. overlay the values the UI produced, skipping `undefined` (= "the author cleared this" → stays absent).
// An untouched load → save therefore round-trips byte-identically (the #4196 action fingerprint hashes the
// RAW config, so an unrelated edit must not drift it), while clearing a modelled field still drops its key.
//
// Each list also contains that type's UI-ONLY draft mirrors (fieldUpdates / targetSheetId / userId /
// userIdsText / recipientsText / …): a legacy or hand-authored rule may have them PERSISTED, and they must
// not ride back out alongside the canonical key they were parsed into (that was the pre-#5739 behaviour and
// several specs pin it).
//
// Types with NO entry are the passthrough types (send_webhook, lock_record, wait_for_callback,
// send_dingtalk_approval_card, record_click): buildPayload has no rebuild branch for them, it emits the
// draft config — which IS the loaded config plus the few keys the template writes in place — so they are
// already lossless. write_approval_form_values runs the same pattern inside
// fwbRuleAuthoring.ts::buildFwbActionConfigForSave (its own fwbPersistedRawConfig snapshot + explicit
// delete of the keys create-mode must not resurrect).
const ACTION_OWNED_CONFIG_KEYS: Partial<Record<AutomationActionType, readonly string[]>> = {
  // `fieldId`/`value` are the v0 `update_field` pair that normalizeLegacyEditorAction FOLDS into `fields`
  // (F9). The fold consumes them, so they are owned and dropped on save — re-emitting them would leave a
  // stale duplicate of the same instruction the moment the author edits the row it was folded into.
  update_record: ['fields', 'fieldUpdates', 'fieldId', 'value'],
  create_record: ['sheetId', 'data', 'targetSheetId', 'fieldValues'],
  // The destructive-acknowledgement checkbox is component state, never a config key → the UI owns NOTHING
  // here and the save is a pure passthrough of whatever was loaded.
  delete_record: [],
  send_notification: ['userIds', 'message', 'userId'],
  send_email: ['recipients', 'subjectTemplate', 'bodyTemplate', 'recipientsText'],
  send_dingtalk_group_message: [
    // `title` / `content` are the LEGACY aliases of titleTemplate / bodyTemplate: the backend promotes
    // them into the modelled keys whenever those are blank (dingtalk-automation-link-validation.ts), so
    // leaving them unowned would let a cleared title be re-published from the alias. The editor owns the
    // message text → the aliases are consumed by the same rebuild (this is also the pre-#5739 behaviour).
    'title',
    'content',
    'destinationId',
    'destinationIds',
    'destinationIdFieldPath',
    'destinationIdFieldPaths',
    'titleTemplate',
    'bodyTemplate',
    'publicFormViewId',
    'internalViewId',
    'destinationFieldPath',
    'destinationPickerId',
  ],
  send_dingtalk_person_message: [
    // See the group entry: legacy titleTemplate / bodyTemplate aliases, owned by the message-text UI.
    'title',
    'content',
    'userIds',
    'memberGroupIds',
    'userIdFieldPath',
    'userIdFieldPaths',
    'memberGroupIdFieldPath',
    'memberGroupIdFieldPaths',
    'titleTemplate',
    'bodyTemplate',
    'publicFormViewId',
    'internalViewId',
    'userIdsText',
    'memberGroupIdsText',
    'recipientFieldPath',
    'memberGroupRecipientFieldPath',
    'userIdsSearch',
  ],
  // `requester` is deliberately NOT owned (no UI in this slice → it must pass through); the writeback
  // sub-object's own owned/unowned split is handled inside the start_approval branch.
  start_approval: [
    'mergeRows',
    'batchApprovalPin',
    'templateId',
    'formDataMapping',
    'resultWriteback',
    'formDataMappingPairs',
    'resultWritebackStatusField',
    'resultWritebackApproverField',
    'resultWritebackCompletedAtField',
    'resultWritebackOnNonApproved',
    'resultWritebackOutcomeValues',
    'startApprovalOriginal',
  ],
  condition_branch: ['branches', 'defaultBranch', 'branchUnsupportedReason', 'branchOriginal'],
  parallel_branch: [
    'joinMode',
    'branches',
    'parallelBranches',
    'parallelBranchUnsupportedReason',
    'parallelBranchOriginal',
  ],
}

/**
 * #5739 泛化 round-2: "did the LOADED config carry this key?" — the question every no-key-may-be-ADDED
 * rule below asks. A newly authored action has no snapshot and therefore no loaded shape to preserve, so
 * it answers YES for every key: such an action keeps emitting the editor's canonical shape unchanged.
 */
function originalConfigHasKey(action: DraftAction, key: string): boolean {
  if (!isPlainRecord(action.originalConfig)) return true
  return Object.prototype.hasOwnProperty.call(action.originalConfig, key)
}

/**
 * #5739 泛化 round-2 — singular/plural TWIN keys (destinationId/destinationIds,
 * userIdFieldPath/userIdFieldPaths, memberGroupIdFieldPath/memberGroupIdFieldPaths). BOTH members are
 * optional server-side (automation-actions.ts SendDingTalk*MessageConfig), so an API / quick-form / older
 * rule may legitimately carry only one of them. This editor parses either into ONE list; writing both
 * back would ADD a key on a save nobody meant as an edit — and the #4196 action fingerprint hashes the RAW
 * config, so an untouched load → save would drift exactly the way this slice exists to prevent.
 *
 * Rule: emit the twin(s) the loaded config had, and add the missing twin only once the list is no longer
 * the plain mirror of what was loaded (i.e. the author actually changed that control). An empty list emits
 * NEITHER key — both are owned, so both stay deleted, which is the pre-existing "cleared → dropped" shape.
 */
function twinListKeys(
  action: DraftAction,
  singularKey: string,
  pluralKey: string,
  values: string[],
): Record<string, unknown> {
  if (!values.length) return {}
  const original = isPlainRecord(action.originalConfig) ? action.originalConfig : null
  const hadSingular = originalConfigHasKey(action, singularKey)
  const hadPlural = originalConfigHasKey(action, pluralKey)
  const mirrorsLoadedSingular = hadSingular
    && !hadPlural
    && values.length === 1
    && values[0] === original?.[singularKey]
  const out: Record<string, unknown> = {}
  if (hadSingular || !hadPlural) out[singularKey] = values[0]
  if (!mirrorsLoadedSingular) out[pluralKey] = values
  return out
}

/**
 * #5739 泛化: rebuild one action's saved config = raw loaded config − owned keys + what the UI produced.
 * `undefined` in `modelled` means the author cleared that key: it stays DELETED (never restored from the
 * original). Every unowned key of the original passes through untouched.
 */
function buildActionConfigFromOriginal(
  action: DraftAction,
  modelled: Record<string, unknown>,
): Record<string, unknown> {
  const config = cloneRawActionConfig(action.originalConfig)
  for (const key of ACTION_OWNED_CONFIG_KEYS[action.type] ?? []) delete config[key]
  for (const [key, value] of Object.entries(modelled)) {
    if (value === undefined) continue
    config[key] = value
  }
  return config
}

function buildMessageActionConfig(action: DraftAction, modelled: Record<string, unknown>): Record<string, unknown> {
  const original = action.originalConfig
  // Rebuilding untouched controls would add empty text fields, trim stored text and normalize
  // recipient paths. Keep migrating the quick form's userId mirror and ordinary group aliases (#5739).
  const legacyRecipient = action.type === 'send_notification' && original && Object.hasOwn(original, 'userId')
    && (!original.mergeRows || !Array.isArray(original.userIds))
  const group = action.type === 'send_dingtalk_group_message'
  const legacyGroupText = group && !action.mergeRows && original && (
    ('title' in original && 'titleTemplate' in original) || ('content' in original && 'bodyTemplate' in original)
  )
  if (original && !legacyRecipient && !legacyGroupText) {
    const loaded = draftConfigFromAction(action.type, original)
    const recipients = group
      ? ['destinationIds', 'destinationFieldPath']
      : ['userIdsText', 'memberGroupIdsText', 'recipientFieldPath', 'memberGroupRecipientFieldPath']
    const controls = action.type === 'send_notification'
      ? ['userId', 'message']
      : [...recipients, 'titleTemplate', 'bodyTemplate', 'publicFormViewId', 'internalViewId']
    const unchanged = controls.every(key => key === 'destinationIds'
      ? JSON.stringify(action.config[key]) === JSON.stringify(loaded[key])
      : action.config[key] === loaded[key])
    if (unchanged && (!original.mergeRows || action.mergeRows)) {
      return applyMergeRows(action.type, cloneRawActionConfig(original), action.mergeRows)
    }
  }
  const config = buildActionConfigFromOriginal(action, modelled)
  if (action.mergeRows) {
    // Hidden controls may have normalized or synthesized text while editing recipients.
    for (const key of ['titleTemplate', 'title', 'message', 'body', 'bodyTemplate', 'content', 'internalViewId', 'publicFormViewId']) {
      if (original && Object.hasOwn(original, key)) config[key] = original[key]
      else delete config[key]
    }
  }
  return applyMergeRows(action.type, config, action.mergeRows)
}

function buildPayload(): Partial<AutomationRule> {
  const d = draft.value
  const triggerConfig = { ...d.triggerConfig }
  if (d.triggerType === 'schedule.cron' && cronPreset.value !== 'custom') {
    triggerConfig.cron = cronPreset.value
  }
  // schedule.interval: the minutes input is the only period the editor edits — never send the stored
  // intervalMs beside it (the backend converts intervalMinutes to intervalMs at save).
  if (d.triggerType === 'schedule.interval') delete triggerConfig.intervalMs
  if (d.triggerType === 'schedule.date_field') {
    // Normalize the date-reminder config so an unset/garbage direction or offset can't persist a no-op rule.
    triggerConfig.direction = triggerConfig.direction === 'after' ? 'after' : 'before'
    triggerConfig.offsetDays = Number(triggerConfig.offsetDays) || 0
  }
  if (isTimezoneAwareTriggerType(d.triggerType)) {
    // A7a: new schedule config is saved on the business timezone. `undefined` = a legacy UTC rule (saved
    // with this schedule type and no timezone) — write nothing, so an edit never shifts its fire time.
    const timezone = triggerTimezoneForSave({
      triggerType: d.triggerType,
      draftTimezone: triggerConfig.timezone,
      storedRule: props.rule ?? null,
    })
    if (timezone) triggerConfig.timezone = timezone
  }
  if (d.triggerType === INTEGRATION_RUN_FINISHED_TRIGGER_TYPE) {
    // R-69 1c: the closed job + statuses only; the server stamps the binding (a client one is dropped anyway).
    const normalized = normalizeIntegrationRunFinishedTriggerConfig({ ...triggerConfig, job: triggerConfig.job ?? { kind: 'stock_prep_pull' } })
    for (const key of Object.keys(triggerConfig)) delete triggerConfig[key]
    Object.assign(triggerConfig, normalized)
  }
  if (d.triggerType === 'approval.task_created') {
    // A-2a: trimmed templateId is the only config key.
    triggerConfig.templateId = typeof triggerConfig.templateId === 'string' ? triggerConfig.templateId.trim() : ''
  }
  if (d.triggerType === 'approval.completed') {
    // T1-3: trimmed templateId; outcomes only when a valid non-empty selection exists (omitted =
    // backend default approved-only).
    triggerConfig.templateId = typeof triggerConfig.templateId === 'string' ? triggerConfig.templateId.trim() : ''
    const outcomes = Array.isArray(triggerConfig.outcomes)
      ? (triggerConfig.outcomes as unknown[]).filter(
          (entry): entry is string => typeof entry === 'string' && (APPROVAL_COMPLETED_OUTCOME_OPTIONS as readonly string[]).includes(entry),
        )
      : []
    if (outcomes.length) triggerConfig.outcomes = outcomes
    else delete triggerConfig.outcomes
  }
  if (d.triggerType === 'webhook.received') {
    triggerConfig.secret = typeof triggerConfig.secret === 'string' ? triggerConfig.secret.trim() : ''
  }
  const actions = d.actions.map((action) => {
    if (action.type === 'condition_branch') {
      // A6-3-2a point #3: read-only (unsupported loaded shape) re-emits the preserved original
      // verbatim — never flattened. (canSave blocks save here anyway; this is the defensive floor.)
      if (action.config.branchUnsupportedReason && action.config.branchOriginal) {
        return { type: action.type, config: action.config.branchOriginal }
      }
      // #5739 泛化: the editable path owns `branches` + `defaultBranch` only — a top-level key the v1 UI
      // does not model (conditionBranchUnsupportedReason does NOT reject unknown top-level keys, so such a
      // config opens EDITABLE) rides through instead of being dropped. Removing a defaultBranch still
      // deletes the key, because buildConditionBranchConfig simply omits it.
      return {
        type: action.type,
        config: buildActionConfigFromOriginal(
          action,
          buildConditionBranchConfig(
            {
              branches: action.config.branches ?? [],
              defaultBranch: action.config.defaultBranch ?? null,
            },
            // #4b: branch condition values are saved in their field type's shape, like the rule-level rows.
            { fields: props.fields },
          ),
        ),
      }
    }
    if (action.type === 'update_record') {
      // #5739 泛化: `fields` is the only key the UI owns; the T3-5 cross-base triple
      // (targetBaseId/targetSheetId/targetRecordId — automation-actions.ts UpdateRecordConfig, gated by
      // validateCrossBaseWriteConfig) and any other stored key survive an untouched save.
      return {
        type: action.type,
        config: buildActionConfigFromOriginal(action, {
          fields: fieldPairsToRecord(action.config.fieldUpdates),
        }),
      }
    }
    if (action.type === 'delete_record') {
      // #5739 泛化: was a literal `{}` — which discarded EVERY key, cross-base triple included. The UI owns
      // nothing here (the ack checkbox is component state), so the loaded config passes straight through.
      return { type: action.type, config: buildActionConfigFromOriginal(action, {}) }
    }
    if (action.type === 'start_approval') {
      if (action.mergeApproval) {
        const original = props.rule?.id ? cloneRawActionConfig(action.originalConfig) : {}
        return { type: action.type, config: buildMergeApproval(action.mergeApproval, original) }
      }
      // Assemble the {key: value} formDataMapping the backend requires from the editable rows. templateId +
      // mapping non-emptiness are enforced server-side (validateStartApprovalConfig) — the UI is authoring,
      // not the validation gate.
      //
      // W7: this branch rebuilds config from scratch (NOT a `...action.config` spread — that would leak the
      // UI-only formDataMappingPairs draft rows). So result-writeback must be carried EXPLICITLY or an unedited
      // load→save silently drops it (the lossy round-trip the W7 lock exists to fix). Assemble resultWriteback
      // from the three pickers, emit only non-empty trimmed fields, and OMIT the key entirely when all three are
      // empty — the backend rejects an empty `{}` mapping, so "nothing configured" must round-trip to ABSENCE.
      // #5724 第一期: the rebuild now starts from the PRESERVED ORIGINAL config, so every key the backend
      // accepts but this editor does not model (resultWriteback.onNonApproved, the T3-5 cross-base triple
      // targetBaseId/targetSheetId/targetRecordId, and anything a newer backend adds) survives a
      // load → edit-something-else → save round-trip byte-equal. Modelled fields are overlaid AFTER the
      // spread, so the UI still wins for what it does edit.
      const original = cloneRawActionConfig(action.originalConfig)
      const originalWriteback = isPlainRecord(original.resultWriteback) ? original.resultWriteback : {}
      const resultWriteback: Record<string, unknown> = {}
      const statusField = typeof action.config.resultWritebackStatusField === 'string' ? action.config.resultWritebackStatusField.trim() : ''
      const approverField = typeof action.config.resultWritebackApproverField === 'string' ? action.config.resultWritebackApproverField.trim() : ''
      const completedAtField = typeof action.config.resultWritebackCompletedAtField === 'string' ? action.config.resultWritebackCompletedAtField.trim() : ''
      if (statusField) resultWriteback.statusField = statusField
      if (approverField) resultWriteback.approverField = approverField
      if (completedAtField) resultWriteback.completedAtField = completedAtField
      // A writeback with no mapped FIELD is invalid server-side, so the field pickers alone decide whether the
      // object is emitted at all — onNonApproved / outcomeValues can never resurrect it on their own.
      const hasMappedWritebackField = Object.keys(resultWriteback).length > 0
      // #5742: onNonApproved + outcomeValues are MODELLED now, so they are emitted from the DRAFT and never
      // from the preserved original — unchecking 非通过结果也写回 must DELETE resultWriteback.onNonApproved,
      // and an emptied mapping must drop resultWriteback.outcomeValues entirely (absence = write the raw
      // outcome, which is the pre-#5742 behaviour).
      // The mapping applies to the STATUS field only (the backend validator rejects one without a
      // statusField), so a cleared status picker drops it. onNonApproved is NOT dropped with it — it gates
      // the WHOLE backwrite, approver/completedAt included — and its checkbox stays visible for exactly that
      // reason, so an approver-only rule keeps its opt-in instead of silently losing it here.
      const outcomeValues: Record<string, string> = {}
      if (statusField) {
        for (const outcome of AUTOMATION_RESULT_WRITEBACK_OUTCOMES) {
          const value = resultWritebackOutcomeValue(action, outcome).trim()
          if (value) outcomeValues[outcome] = value
        }
      }
      if (action.config.resultWritebackOnNonApproved === true) resultWriteback.onNonApproved = true
      // An EXPLICIT stored `false` is re-emitted verbatim: it is inert server-side (`onNonApproved === true`
      // is what runtime reads), but the #4196 action fingerprint hashes the RAW config, so silently dropping
      // it on an unrelated edit would change the persisted JSON of a rule nobody touched.
      else if (originalWriteback.onNonApproved === false) resultWriteback.onNonApproved = false
      if (Object.keys(outcomeValues).length > 0) resultWriteback.outcomeValues = outcomeValues
      // #5739 泛化: the spread-the-original rebuild this branch pioneered is now the shared
      // buildActionConfigFromOriginal + ACTION_OWNED_CONFIG_KEYS path (same snapshot, one declaration of the
      // owned keys). "nothing configured" must round-trip to ABSENCE — the backend rejects an empty `{}`
      // mapping — so when all three pickers are empty `resultWriteback` is simply left out of `modelled`,
      // and the owned-key delete drops the loaded one, its unmodelled siblings included.
      const modelled: Record<string, unknown> = {
        templateId: typeof action.config.templateId === 'string' ? action.config.templateId.trim() : '',
        formDataMapping: fieldPairsToRecord(action.config.formDataMappingPairs),
      }
      if (hasMappedWritebackField) {
        const preservedWriteback: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(originalWriteback)) {
          // Modelled keys are rebuilt above; preserving the ORIGINAL here would make clearing them impossible.
          if (key === 'statusField' || key === 'approverField' || key === 'completedAtField') continue
          if (key === 'onNonApproved' || key === 'outcomeValues') continue
          preservedWriteback[key] = value
        }
        modelled.resultWriteback = { ...preservedWriteback, ...resultWriteback }
      }
      const config = buildActionConfigFromOriginal(action, modelled)
      // W7 §6: no `requester` UI in this slice — a hand-authored `requester` rides through on the spread above;
      // an explicit draft value (if a later slice adds the UI) still wins.
      if (action.config.requester !== undefined) config.requester = action.config.requester
      return { type: action.type, config }
    }
    if (action.type === 'parallel_branch') {
      if (action.config.parallelBranchUnsupportedReason && action.config.parallelBranchOriginal) {
        return { type: action.type, config: action.config.parallelBranchOriginal }
      }
      return {
        type: action.type,
        config: buildActionConfigFromOriginal(
          action,
          buildParallelBranchConfig({
            branches: action.config.parallelBranches ?? [],
          }),
        ),
      }
    }
    if (action.type === 'create_record') {
      // #5739 泛化: `targetBaseId` (cross-base create; the executor re-verifies base-WRITE on it) is not
      // modelled here and must survive. #5756 follow-up: it stays OUT of ACTION_OWNED_CONFIG_KEYS above
      // deliberately — this screen has no control that clears it (the banner only REPORTS it), so there is
      // no "cleared to empty" state to translate into a delete; making the editor own a key it cannot
      // author would turn every save of a legacy cross-base create into a silent downgrade to same-base.
      // A cleared sheet picker still DELETES `sheetId` (undefined is skipped
      // by the overlay), instead of falling back to the loaded one.
      return {
        type: action.type,
        config: buildActionConfigFromOriginal(action, {
          sheetId: typeof action.config.targetSheetId === 'string' && action.config.targetSheetId.trim()
            ? action.config.targetSheetId.trim()
            : undefined,
          data: fieldPairsToRecord(action.config.fieldValues),
        }),
      }
    }
    if (action.type === 'send_notification') {
      return {
        type: action.type,
        config: buildMessageActionConfig(action, {
          userIds: parseUserIdsText(action.config.userId),
          message: typeof action.config.message === 'string' ? action.config.message.trim() : '',
        }),
      }
    }
    if (action.type === 'send_dingtalk_group_message') {
      const destinationIds = parseGroupDestinationIds(action.config.destinationIds ?? action.config.destinationId)
      const destinationIdFieldPaths = parseRecipientFieldPathsText(action.config.destinationFieldPath)
        .map((path) => `record.${path}`)
      return {
        type: action.type,
        config: buildMessageActionConfig(action, {
          // #5739 泛化 round-2: singular + plural are TWINS — emit the shape that was loaded, never grow it
          // on an untouched save (see twinListKeys).
          ...twinListKeys(action, 'destinationId', 'destinationIds', destinationIds),
          ...twinListKeys(action, 'destinationIdFieldPath', 'destinationIdFieldPaths', destinationIdFieldPaths),
          titleTemplate: typeof action.config.titleTemplate === 'string' ? action.config.titleTemplate.trim() : '',
          bodyTemplate: typeof action.config.bodyTemplate === 'string' ? action.config.bodyTemplate.trim() : '',
          publicFormViewId: typeof action.config.publicFormViewId === 'string' && action.config.publicFormViewId.trim()
            ? action.config.publicFormViewId.trim()
            : undefined,
          internalViewId: typeof action.config.internalViewId === 'string' && action.config.internalViewId.trim()
            ? action.config.internalViewId.trim()
            : undefined,
        }),
      }
    }
    if (action.type === 'send_dingtalk_person_message') {
      const userIds = typeof action.config.userIdsText === 'string'
        ? action.config.userIdsText
          .split(/[\n,]+/)
          .map((entry) => entry.trim())
          .filter(Boolean)
        : []
      const memberGroupIds = typeof action.config.memberGroupIdsText === 'string'
        ? action.config.memberGroupIdsText
          .split(/[\n,]+/)
          .map((entry) => entry.trim())
          .filter(Boolean)
        : []
      const userIdFieldPaths = parseRecipientFieldPathsText(action.config.recipientFieldPath)
        .map((path) => `record.${path}`)
      const memberGroupIdFieldPaths = parseRecipientFieldPathsText(action.config.memberGroupRecipientFieldPath)
        .map((path) => `record.${path}`)
      return {
        type: action.type,
        config: buildMessageActionConfig(action, {
          // `userIds` is required in SendDingTalkPersonMessageConfig, so a newly authored action still
          // emits it even when empty; a PERSISTED config that legitimately never carried it (recipients
          // come from a record field path) must not GROW the key on an untouched save.
          userIds: userIds.length || originalConfigHasKey(action, 'userIds') ? userIds : undefined,
          memberGroupIds: memberGroupIds.length ? memberGroupIds : undefined,
          ...twinListKeys(action, 'userIdFieldPath', 'userIdFieldPaths', userIdFieldPaths),
          ...twinListKeys(action, 'memberGroupIdFieldPath', 'memberGroupIdFieldPaths', memberGroupIdFieldPaths),
          titleTemplate: typeof action.config.titleTemplate === 'string' ? action.config.titleTemplate.trim() : '',
          bodyTemplate: typeof action.config.bodyTemplate === 'string' ? action.config.bodyTemplate.trim() : '',
          publicFormViewId: typeof action.config.publicFormViewId === 'string' && action.config.publicFormViewId.trim()
            ? action.config.publicFormViewId.trim()
            : undefined,
          internalViewId: typeof action.config.internalViewId === 'string' && action.config.internalViewId.trim()
            ? action.config.internalViewId.trim()
            : undefined,
        }),
      }
    }
    if (action.type === 'send_email') {
      return {
        type: action.type,
        config: buildActionConfigFromOriginal(action, {
          recipients: parseEmailRecipientsText(action.config.recipientsText),
          subjectTemplate: typeof action.config.subjectTemplate === 'string' ? action.config.subjectTemplate.trim() : '',
          bodyTemplate: typeof action.config.bodyTemplate === 'string' ? action.config.bodyTemplate.trim() : '',
        }),
      }
    }
    if (action.type === 'write_approval_form_values') {
      const draftConfig = {
        fwbWriteMode: fwbWriteModeFor(action),
        recordLinkFieldId: typeof action.config.recordLinkFieldId === 'string'
          ? action.config.recordLinkFieldId
          : '',
        fwbMappings: (action.config.fwbMappings as FwbMappingDraft[] | undefined) ?? [],
        sourceTemplateVersionId: typeof action.config.sourceTemplateVersionId === 'string'
          ? action.config.sourceTemplateVersionId
          : '',
        confirmationHash: typeof action.config.confirmationHash === 'string'
          ? action.config.confirmationHash
          : '',
        fwbConfirmationState: fwbConfirmationStateFor(action),
        fwbPersistedMappings: action.config.fwbPersistedMappings ?? null,
        fwbPersistedRawConfig: action.config.fwbPersistedRawConfig ?? null,
        fwbWasPersisted: action.config.fwbWasPersisted === true,
      }
      const built = buildFwbActionConfigForSave(draftConfig, fwbTargetFieldsFor(action), {
        flagEnabled: fwbWritebackEnabled.value,
        readOnly: fwbActionReadOnly(action),
      })
      if (!built.ok) {
        throw new Error(
          isZh.value
            ? '审批数据回写需先完成服务端确认，且映射配置必须有效。'
            : 'Approval-data writeback requires a server confirmation and a valid mapping config.',
        )
      }
      return {
        type: action.type,
        config: built.config,
      }
    }
    if (action.type === RUN_INTEGRATION_JOB_ACTION_TYPE) {
      // R-69 1b-iii: rebuilt from the modelled keys only — { job: { kind, projectNos, applyMode: dry_run_only,
      // actionId? }, timeoutMs }. No binding (server-stamped from the rule's creator), no retry (reserved).
      return { type: action.type, config: buildRunIntegrationJobConfig(action.config) }
    }
    if (action.type === CALL_CONNECTION_ACTION_TYPE) {
      // Client half only. contentKey / rowSource / connection / output / binding are server-stamped.
      return { type: action.type, config: buildCallConnectionConfig(action.config) }
    }
    if (action.type === TRANSFORM_RECORDS_ACTION_TYPE) {
      // Client half only. output is server-stamped and is never sent back.
      return { type: action.type, config: buildTransformRecordsConfig(action.config) }
    }
    // Passthrough types (send_webhook, lock_record, wait_for_callback, send_dingtalk_approval_card,
    // record_click): there is NO rebuild, so nothing can be dropped — `draftConfigFromAction` returns
    // `{ ...loadedConfig }` for them and the template edits the few modelled keys (url/method/locked) in
    // place. Copied rather than emitted by reference so the saved payload can never alias (and be mutated
    // by) live draft state. #5739 泛化 note: the raw-config snapshot deliberately lives on DraftAction, not
    // in `config` — a snapshot stored in `config` would be persisted as a config key by THIS line.
    return { type: action.type, config: { ...action.config } }
  })
  const payload: Partial<AutomationRule> = {
    name: d.name.trim(),
    triggerType: d.triggerType,
    triggerConfig,
    trigger: { type: d.triggerType, config: triggerConfig },
    conditions: d.conditions.conditions.length > 0
      ? {
        conjunction: d.conditions.conjunction,
        conditions: d.conditions.conditions.map(buildConditionNodePayload),
      }
      : undefined,
    actions,
    actionType: actions[0]?.type ?? 'update_record',
    actionConfig: actions[0]?.config ?? {},
    // A6-2b/A6-3-2a: required-job-mode actions force workflow_job_v1 (backend fail-closes
    // legacy waits/branches) — enforced here so the payload is correct regardless of toggle state.
    executionMode: requiresJobMode.value ? 'workflow_job_v1' : d.executionMode,
  }
  // T1-2 keep-stored-secret semantics: editing an existing webhook rule with a blank secret input
  // means "keep the stored secret" — OMIT the trigger config entirely so the backend preserves it
  // (sending the config would either blank the secret or, worse, persist the '<redacted>' placeholder
  // as the literal secret and silently break signature verification).
  if (
    d.triggerType === 'webhook.received'
    && props.rule?.id
    && savedWebhookSecretConfigured.value
    && !(typeof triggerConfig.secret === 'string' && triggerConfig.secret)
  ) {
    delete payload.triggerConfig
    delete payload.trigger
  }
  // R-69 1b-ii (owner-approved 2026-11-11): a job rule cannot carry conditions, and the server judges the NEXT stored
  // conditions (incoming ?? stored). An omitted key keeps the stored ones, so a job rule whose conditions the author
  // removed sends an explicit `null` — the clearing the server allows. Other rules keep the omit-when-empty payload.
  if (
    payload.conditions === undefined
    && (draftCarriesCallConnection.value || actions.some((action) => action.type === RUN_INTEGRATION_JOB_ACTION_TYPE))
  ) {
    (payload as Record<string, unknown>).conditions = null
  }
  // The server switches a new rule on unless told otherwise, and refuses to enable one that can only be previewed.
  if (!props.rule?.id && draftCarriesCallConnection.value && (
    !scheduledReadsEnabled.value || actions.some(({ type, config }) => type === CALL_CONNECTION_ACTION_TYPE && isPlainRecord(config.rowInput))
  )) payload.enabled = false
  return payload
}

async function onSave() {
  if (!canSave.value || props.savePending) return
  saving.value = true
  error.value = ''
  try {
    const payload = buildPayload()
    // Review round 2: the DingTalk recipient notice travels WITH the save; the host shows it only after the
    // save really succeeded (a refused save must never read 「已保存」).
    const notice = personRecipientSaveNotice()
    emit('save', payload, notice ? { dingtalkRecipientNotice: notice } : undefined)
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : automationLabel('error.saveFailed', isZh.value)
  } finally {
    saving.value = false
  }
}

// UF-8: ElMessageBox.confirm replaces window.confirm (design-lock §3.6).
async function confirmDingTalkTestRun(): Promise<boolean> {
  try {
    await ElMessageBox.confirm(
      dingTalkTestRunConfirmMessage(),
      automationLabel('testRun.confirmTitle', isZh.value),
      { type: 'warning', confirmButtonText: automationLabel('testRun.button', isZh.value), cancelButtonText: automationLabel('editor.cancel', isZh.value) },
    )
    return true
  } catch {
    return false
  }
}

async function onTestRun(): Promise<void> {
  if (saving.value || props.testRunState?.status === 'running' || !props.rule?.id) return
  if (testRunBlockedBySavedRuleDirty.value) return
  if (savedRuleHasDingTalkActions.value && !(await confirmDingTalkTestRun())) return
  emit('test', props.rule.id)
}
</script>

<style scoped>
/* UF-4: the hand-rolled fixed overlay + panel + header/close chrome is now provided by el-drawer. */
.meta-rule-editor__title { margin: 0; font-size: 16px; font-weight: 700; color: var(--ms-text-1); }

.meta-rule-editor__body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.meta-rule-editor__error { padding: 10px 12px; border-radius: 10px; font-size: 13px; background: var(--el-color-danger-light-9); color: var(--el-color-danger-dark-2); }

.meta-rule-editor__section {
  border: 1px solid var(--ms-border-light);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.meta-rule-editor__section-title { font-size: 14px; font-weight: 600; color: var(--ms-text-1); }
/* 1b: Form / Flow segmented toggle in the actions header. */
.meta-rule-editor__mode-toggle { float: right; display: inline-flex; border: 1px solid var(--ms-border); border-radius: 6px; overflow: hidden; }
.meta-rule-editor__mode-btn { font: inherit; font-size: 12px; font-weight: 400; padding: 2px 10px; border: 0; background: transparent; color: var(--ms-text-2); cursor: pointer; }
.meta-rule-editor__mode-btn + .meta-rule-editor__mode-btn { border-left: 1px solid var(--ms-border); }
.meta-rule-editor__mode-btn--active { background: var(--ms-color-primary); color: var(--ms-bg-card); }
.meta-rule-editor__hint { font-weight: 400; color: var(--ms-text-3); font-size: 12px; }
.meta-rule-editor__merge-note { font-size: 14px; color: var(--ms-text-2); }

.meta-rule-editor__access-summary {
  border-radius: 8px;
  padding: 6px 8px;
}

.meta-rule-editor__access-audience {
  border-radius: 8px;
  background: var(--ms-bg-page);
  color: var(--ms-text-2);
  padding: 6px 8px;
}

.meta-rule-editor__access-summary--public {
  background: var(--ms-bg-card)beb;
  color: var(--el-color-warning-dark-2);
}

.meta-rule-editor__access-summary--dingtalk {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary-dark-2);
}

.meta-rule-editor__access-summary--dingtalk_granted {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.meta-rule-editor__access-summary--unavailable {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger-dark-2);
}

.meta-rule-editor__label { font-size: 12px; font-weight: 600; color: var(--ms-text-2); margin-top: 4px; }

.meta-rule-editor__hint--error { color: var(--el-color-danger-dark-2); }

.meta-rule-editor__hint--warning { color: var(--el-color-warning-dark-2); }
.meta-rule-editor__hint--danger { color: var(--ms-color-danger); }

.meta-rule-editor__test-run-feedback {
  flex: 1 1 280px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.meta-rule-editor__test-run-status {
  font-size: 14px;
  font-weight: 600;
}

.meta-rule-editor__test-run-status--success { color: var(--el-color-success-dark-2); }
.meta-rule-editor__test-run-status--failed { color: var(--el-color-danger-dark-2); }
.meta-rule-editor__test-run-status--skipped { color: var(--el-color-warning-dark-2); }
.meta-rule-editor__test-run-status--warning { color: var(--el-color-warning-dark-2); }
.meta-rule-editor__hint--warning { color: var(--el-color-warning-dark-2); }
.meta-rule-editor__inline-actions { display: flex; gap: 8px; margin-top: 6px; flex-wrap: wrap; }
.meta-rule-editor__test-run-status--running { color: var(--el-color-primary-dark-2); }

.meta-rule-editor__input--sm,
.meta-rule-editor__select--sm {
  flex: 1;
  min-width: 80px;
}

.meta-rule-editor__condition-row,
.meta-rule-editor__field-pair {
  display: flex;
  gap: 6px;
  align-items: center;
}

.meta-rule-editor__condition-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.meta-rule-editor__condition-row,
.meta-rule-editor__condition-group {
  margin-left: calc(var(--condition-depth, 0) * 18px);
}

/* #4b: the field type next to each field name in a condition row's field dropdown. */
.meta-rule-editor__field-type-hint {
  margin-left: 8px;
  color: var(--ms-text-3);
  font-size: 12px;
}

.meta-rule-editor__condition-group {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 8px;
  border: 1px dashed var(--ms-border);
  border-radius: 8px;
  background: var(--ms-bg-page);
}

.meta-rule-editor__group-label {
  color: var(--ms-text-2);
  font-size: 12px;
  font-weight: 600;
}

.meta-rule-editor__condition-actions {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}

.meta-rule-editor__conjunction { display: flex; gap: 4px; }

.meta-rule-editor__action-row {
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.meta-rule-editor__action-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.meta-rule-editor__action-num { font-weight: 700; font-size: 14px; color: var(--ms-color-primary); }

.meta-rule-editor__action-btns { display: flex; gap: 4px; margin-left: auto; }

.meta-rule-editor__action-config {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-left: 20px;
}

/* G-B2-25: progressive disclosure wrapper around one action's config. No border/background
   overrides — this reuses el-collapse's own default chrome (same as .meta-rule-editor__advanced
   above), it just needs its title text styled as a muted one-line summary, not a section title. */
.meta-rule-editor__action-summary {
  color: var(--ms-text-2);
  font-size: 14px;
}

.meta-rule-editor__preset-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.meta-rule-editor__token-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 8px 0 12px;
}

.meta-rule-editor__preset-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ms-text-2);
}

.meta-rule-editor__preview {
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

.meta-rule-editor__preview-title {
  font-weight: 700;
  color: var(--el-color-primary-dark-2);
}

.meta-rule-editor__preview-line {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.meta-rule-editor__preview-body {
  white-space: pre-wrap;
}

.meta-rule-editor__copy-btn {
  flex-shrink: 0;
}

.meta-rule-editor__recipient-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.meta-rule-editor__recipient-list--selected {
  margin-bottom: 4px;
}

.meta-rule-editor__recipient-option,
.meta-rule-editor__recipient-chip {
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

.meta-rule-editor__recipient-option span,
.meta-rule-editor__recipient-chip span,
.meta-rule-editor__recipient-chip em {
  font-size: 12px;
  color: var(--ms-text-3);
  font-style: normal;
}

.meta-rule-editor__recipient-chip--unresolved {
  border-color: var(--el-color-danger);
}

.meta-rule-editor__recipient-chip .meta-rule-editor__recipient-badge {
  color: var(--el-color-danger-dark-2);
}

.meta-rule-editor__toggle-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--ms-text-2);
}

.meta-rule-editor__footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

/* G-B2-22: reuses the same danger-alert coloring as .meta-rule-editor__error above. */
.meta-rule-editor__save-block-alert {
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger-dark-2);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.meta-rule-editor__save-block-title {
  font-size: 13px;
  font-weight: 600;
}

.meta-rule-editor__save-block-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.meta-rule-editor__save-block-reason {
  text-align: left;
  background: none;
  border: none;
  padding: 2px 0;
  font-size: 14px;
  color: inherit;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.meta-rule-editor__save-block-reason:disabled {
  cursor: default;
  text-decoration: none;
  opacity: 0.85;
}
</style>
